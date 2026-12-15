import { defaults, homography, hue, inches, project, ringScores, scoreDistance, targetRadius, validQuad } from './vision.js';

const $ = id => document.getElementById(id);
const video = $('video'), stage = $('stage'), overlay = $('overlay'), source = $('source');
const cornerNames = ['Top left', 'Top right', 'Bottom right', 'Bottom left'];
const pages = {
  camera: ['Camera setup', 'Connect your camera and frame the entire target area.'],
  calibrate: ['Calibrate target', 'For a mirrored screen, tap the four corners of the projected image in the camera feed.'],
  play: ['Play session', 'Throw at the target and see where each ball lands.']
};
const fields = {
  width: ['Width (in)', 1, 10000, 'any'], height: ['Height (in)', 1, 10000, 'any'],
  threshold: ['Motion threshold', 1, 255, 1], backgroundRate: ['Background blend', 0.001, 1, 'any'],
  minArea: ['Min. area (%)', 0.001, 100, 'any'], maxArea: ['Max. area (%)', 0.001, 100, 'any'],
  minElongation: ['Min. elongation', 1, 100, 'any'], maxElongation: ['Max. elongation', 1, 100, 'any'],
  hueTolerance: ['Hue tolerance (°)', 1, 180, 1], cooldown: ['Hit cooldown (s)', 0, 60, 'any']
};
const storageKey = 'fieldline.v0.';
function read(key, fallback) {
  try { return JSON.parse(localStorage.getItem(storageKey + key)) ?? fallback; }
  catch { return fallback; }
}
function write(key, value) {
  try { localStorage.setItem(storageKey + key, JSON.stringify(value)); }
  catch { announce('Browser storage is unavailable. Changes apply to this visit.'); }
}
function announce(message = '') { $('notice').textContent = message; }
const areaScale = key => key.endsWith('Area') ? 100 : 1;
const settings = { ...defaults };
const stored = read('settings', {});
for (const [key, [label, min, max, step]] of Object.entries(fields)) {
  const value = stored[key];
  if (Number.isFinite(value) && value*areaScale(key) >= min && value*areaScale(key) <= max) settings[key] = value;
  const wrap = document.createElement('label'), input = document.createElement('input');
  wrap.textContent = label;
  Object.assign(input, { name:key, id:'setting-'+key, type:'number', min, max, step, required:true });
  wrap.append(input);
  $(['width','height'].includes(key) ? 'dimensions' : 'thresholds').append(wrap);
}
let view = 'camera', stream = null, cameraId = '', requestId = 0, busy = false;
let corners = [], matrix = null, savedAspect = 0, sessionCalibration = null, sampling = false, dragging = null;
let color = read('color', null);
if (!Number.isFinite(color) || color < 0 || color >= 360) color = null;
let hits = [], hitCount = 0, totalScore = 0, totalDistance = 0, lastImpact = null, impactTrack = null, result = null;
let presentation = '', displayChangedAt = null, frameTimeout = null;
let worker = null, generation = 0, pending = false, frameId = null, lastVideoTime = -1;
let useVideoCallback = false;
let lock = null, lockEpoch = 0;
const sampleCanvas = document.createElement('canvas');
const sampleContext = sampleCanvas.getContext('2d',{willReadFrequently:true});
const fallbackCanvas = document.createElement('canvas');
const fallbackContext = fallbackCanvas.getContext('2d',{willReadFrequently:true});
const aspect = () => video.videoWidth/video.videoHeight;
const isLive = () => !!stream && video.videoWidth > 0;
const calibrationKey = () => 'calibration.' + cameraId;
const sameAspect = ratio => Math.abs(aspect()/ratio - 1) < 0.015;

function render() {
  document.body.dataset.view = view;
  [$('title').textContent, $('intro').textContent] = pages[view];
  for (const button of document.querySelectorAll('nav button')) {
    if (button.dataset.view === view) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  }
  const live = isLive(), play = view === 'play', cal = view === 'calibrate';
  $('open-projector').hidden = !play;
  $('setup-projection').hidden = !live || !!matrix || busy;
  $('project-corners').textContent = presentation === 'corners' ? 'Hide corner markers' : 'Project corner markers';
  $('cal-state').textContent = !live ? 'Camera required' : matrix ? 'Target configured' : 'Set target corners';
  $('camera-controls').hidden = view !== 'camera';
  $('target-info').hidden = play;
  $('next').hidden = view !== 'camera';
  $('cal-controls').hidden = !cal;
  for (const id of ['play-controls','play-target','history']) $(id).hidden = !play;
  video.hidden = !live;
  $('standby').hidden = live;
  $('live-state').innerHTML = '<i></i>' + (live ? 'Live' : 'Offline');
  $('live-state').classList.toggle('live',live);
  $('signal').classList.toggle('live',live);
  $('feed-label').textContent = live ? 'Camera connected' : busy ? 'Connecting camera' : 'Waiting for camera';
  $('resolution').textContent = live ? video.videoWidth+' × '+video.videoHeight+' PX' : '— × — PX';
  stage.style.aspectRatio = live ? String(aspect()) : '';
  stage.style.setProperty('--camera-aspect', live ? aspect() : 1.55);
  stage.classList.toggle('interactive', live && (cal || sampling));
  $('enable').disabled = busy;
  $('enable').lastChild.textContent = busy ? 'Connecting…' : 'Enable camera';
  $('sample').setAttribute('aria-pressed',String(sampling));
  $('sample').querySelector('span').textContent = sampling ? 'Cancel color pick' : color === null ? 'Pick ball color' : 'Resample ball color';
  $('sample').style.color = color === null ? '' : 'hsl('+color+' 85% 72%)';
  $('clear-color').hidden = color === null;
  $('dims').textContent = settings.width+' × '+settings.height;
  $('map-size').textContent = $('dims').textContent+' in';
  const mini = document.querySelector('.mini-target');
  mini.style.aspectRatio = settings.width+'/'+settings.height;
  mini.style.width = Math.min(71,55*settings.width/settings.height)+'px';
  $('map').style.aspectRatio = settings.width+'/'+settings.height;
  $('map').style.setProperty('--map-aspect',settings.width/settings.height);
  $('map').style.maxWidth = 'min(100%, '+(55*settings.width/settings.height)+'vh)';
  const target = presentation === 'corners' ? ' of the projected image' : '';
  const guide = corners.length < 4 ? 'Tap the '+cornerNames[corners.length].toLowerCase()+' corner'+target+'.' : 'Drag a corner to adjust its position.';
  $('cal-guide').textContent = live ? guide : 'Enable the camera to set your target corners.';
  $('stage-guide').textContent = sampling ? 'Tap the colored surface of the ball.' : guide;
  $('stage-guide').hidden = !live || (!cal && !sampling);
  $('corner-list').innerHTML = cornerNames.map((name,i) => '<li class="'+(corners[i]?'set':'')+'">'+name+(corners[i]?' ✓':'')+'</li>').join('');
  $('save-cal').disabled = !live || !validQuad(corners);
  $('reset-cal').disabled = !corners.length;
  $('play-guide').textContent = !live ? 'Connect a camera to start tracking.' : !matrix ? 'Set the target corners to start tracking.' : worker ? 'Tracking is active. Aim for the bullseye.' : 'Tracking is paused.';
  $('play-action').textContent = !live ? 'Camera setup' : !matrix ? 'Calibrate target' : worker ? 'Pause tracking' : 'Resume tracking';
  drawOverlay();
}

function goto(page) {
  stopTracking();
  sampling = false; dragging = null; view = page;
  if (page !== 'calibrate') loadCalibration();
  announce();
  if (page === 'play') startTracking();
  render();
}
for (const button of document.querySelectorAll('nav button')) button.onclick = () => goto(button.dataset.view);
$('next').onclick = () => goto('calibrate');
$('play-action').onclick = () => {
  if (!isLive()) return goto('camera');
  if (!matrix) return goto('calibrate');
  if (worker) stopTracking(); else startTracking();
  render();
};

function markDisplayChange() {
  if (presentation === 'projector') displayChangedAt = performance.now();
}
function setFrameStatus(active) {
  const dot = $('tracking-dot');
  if (dot.classList.contains('tracking') === active) return;
  dot.classList.toggle('tracking',active);
  dot.setAttribute('aria-label',active ? 'Tracking' : 'No tracking frames');
  markDisplayChange();
}
function setPresentation(mode) {
  presentation = mode;
  document.body.dataset.presentation = mode;
  $('projector').hidden = mode !== 'projector';
  $('corner-lights').hidden = mode !== 'corners';
  for (const element of document.querySelectorAll('main,.rail')) element.inert = mode === 'projector';
  $('expand-projector').hidden = !!document.fullscreenElement || !document.fullscreenEnabled;
  markDisplayChange();
}
async function expandPresentation() {
  if (!document.fullscreenElement && document.fullscreenEnabled) {
    try { await document.documentElement.requestFullscreen(); }
    catch { /* The viewport target also works when fullscreen is unavailable. */ }
  }
  if (!presentation) {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    return;
  }
  try { await screen.orientation?.lock?.('landscape'); } catch { /* Rotate manually if needed. */ }
}
function enterProjector(expand = true) {
  stopTracking();
  setPresentation('projector');
  if (expand) expandPresentation();
  view = 'play';
  render(); drawRings(); renderProjection();
  $('exit-projector').focus({preventScroll:true});
  if (isLive()) startTracking();
  else if (!busy) connect();
  if (!worker) wake();
}
function exitPresentation() {
  const wasProjector = presentation === 'projector';
  setPresentation('');
  if (wasProjector) stopTracking();
  try { screen.orientation?.unlock?.(); } catch { /* Optional platform API. */ }
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (wasProjector) startTracking();
  render();
  $(wasProjector ? 'open-projector' : 'project-corners').focus({preventScroll:true});
}
$('open-projector').onclick = () => enterProjector();
$('projector').onclick = event => {
  if (event.target.closest('#setup-projection')) {
    setPresentation('corners'); expandPresentation(); goto('calibrate');
  } else if (event.target.closest('#expand-projector')) expandPresentation();
  else exitPresentation();
};
$('project-corners').onclick = () => {
  if (presentation === 'corners') return exitPresentation();
  setPresentation('corners'); expandPresentation(); render();
};
document.addEventListener('fullscreenchange',() => {
  if (presentation && !document.fullscreenElement) exitPresentation();
  $('expand-projector').hidden = !!document.fullscreenElement || !document.fullscreenEnabled;
  markDisplayChange();
});
document.addEventListener('keydown',event => {
  if (presentation && event.key === 'Escape') exitPresentation();
});
window.addEventListener('resize',markDisplayChange);

async function listCameras(selected = cameraId) {
  const devices = await navigator.mediaDevices?.enumerateDevices();
  if (!devices) return;
  const options = [new Option('Default rear camera','')];
  for (const item of devices.filter(item => item.kind === 'videoinput' && item.deviceId)) {
    options.push(new Option(item.label || 'Camera '+options.length,item.deviceId));
  }
  source.replaceChildren(...options);
  source.value = options.some(option => option.value === selected) ? selected : '';
}
function loadCalibration() {
  const record = isLive() ? sessionCalibration ?? (cameraId ? read(calibrationKey(),null) : null) : null;
  if (record && sameAspect(record.aspect) && Array.isArray(record.corners) && validQuad(record.corners)) {
    corners = record.corners.map(p => ({...p}));
    matrix = homography(corners);
    savedAspect = record.aspect;
  } else { corners = []; matrix = null; savedAspect = 0; }
}
function clearHits() {
  hits = []; hitCount = 0; totalScore = 0; totalDistance = 0; lastImpact = null; impactTrack = null; renderHits();
}
function disconnect() {
  stopTracking();
  for (const track of stream?.getTracks() || []) track.stop();
  stream = null; video.srcObject = null; cameraId = ''; matrix = null;
  corners = []; savedAspect = 0; sessionCalibration = null; sampling = false; dragging = null; clearHits();
}
async function connect(device = source.value) {
  const token = ++requestId;
  disconnect(); busy = true; render(); announce();
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Open the app on HTTPS or localhost to enable a camera.');
    const camera = device ? {deviceId:{exact:device}} : {facingMode:'environment'};
    const media = await navigator.mediaDevices.getUserMedia({ audio:false,video:{...camera,width:{ideal:1280},height:{ideal:720}} });
    if (token !== requestId) { media.getTracks().forEach(t => t.stop()); return false; }
    stream = media; video.srcObject = media;
    video.hidden = false; // Android Chrome can hold play() for a display:none muted video.
    await video.play();
    if (token !== requestId) return false;
    const track = media.getVideoTracks()[0];
    cameraId = track.getSettings().deviceId || '';
    track.onended = () => {
      if (stream !== media) return;
      disconnect(); render(); announce('Camera disconnected. Enable it again to continue.');
    };
    loadCalibration();
    await listCameras(cameraId).catch(() => {});
    if (token !== requestId) return false;
    if (view === 'play') startTracking();
    $('camera-help').textContent = 'Enable your camera to see the live feed.';
    return true;
  } catch (error) {
    if (token !== requestId) return false;
    disconnect();
    const message = error.name === 'NotAllowedError' ? 'Allow camera access in your browser, then try again.' :
      error.name === 'NotFoundError' ? 'No camera found. Connect one and try again.' : error.message;
    $('camera-help').textContent = message; announce(message); return false;
  } finally { if (token === requestId) { busy = false; render(); } }
}
$('enable').onclick = () => connect();
source.onchange = () => connect(source.value);
navigator.mediaDevices?.addEventListener('devicechange',() => listCameras().catch(() => {}));
listCameras().catch(() => {});
video.addEventListener('resize',() => {
  if (!isLive() || busy) return;
  if ((savedAspect && !sameAspect(savedAspect)) || (corners.length && !savedAspect)) {
    stopTracking(); loadCalibration(); clearHits(); announce('Camera framing changed. Check the target corners.');
  }
  render();
});

$('sample').onclick = async () => {
  if (busy || (!isLive() && !await connect()) || view !== 'camera') return;
  sampling = !sampling; render();
};
$('clear-color').onclick = () => { color = null; sampling = false; write('color',null); render(); };
function position(event) {
  const rect = overlay.getBoundingClientRect(), clamp = n => Math.max(0,Math.min(1,n));
  return { x:clamp((event.clientX-rect.left)/rect.width), y:clamp((event.clientY-rect.top)/rect.height) };
}
function pickColor(p) {
  const x = Math.min(video.videoWidth-1,Math.floor(p.x*video.videoWidth));
  const y = Math.min(video.videoHeight-1,Math.floor(p.y*video.videoHeight));
  sampleCanvas.width = sampleCanvas.height = 1;
  sampleContext.drawImage(video,x,y,1,1,0,0,1,1);
  const picked = hue(...sampleContext.getImageData(0,0,1,1).data);
  if (picked === null) { announce('Tap a brighter, more saturated part of the ball.'); return; }
  color = picked; write('color',color); sampling = false; announce('Ball color saved.'); render();
}
overlay.onpointerdown = event => {
  if (!isLive() || dragging || !event.isPrimary) return;
  const point = position(event);
  if (sampling) return pickColor(point);
  if (view !== 'calibrate') return;
  const rect = overlay.getBoundingClientRect();
  let index = corners.findIndex(p => Math.hypot((p.x-point.x)*rect.width,(p.y-point.y)*rect.height) <= 23);
  if (index === -1) {
    if (corners.length === 4) return;
    index = corners.length;
  }
  corners[index] = point;
  dragging = {index, id:event.pointerId}; overlay.setPointerCapture(event.pointerId);
  render();
};
overlay.onpointermove = event => {
  if (dragging?.id !== event.pointerId) return;
  corners[dragging.index] = position(event); drawOverlay();
};
overlay.onlostpointercapture = () => {
  dragging = null; render();
  if (corners.length === 4 && !validQuad(corners)) announce('Place the corners clockwise, starting at the top left.');
};
$('reset-cal').onclick = () => { corners = []; announce('Tap four corners, then save the new calibration.'); render(); };
$('save-cal').onclick = () => {
  if (!isLive() || !validQuad(corners)) return;
  matrix = homography(corners); savedAspect = aspect();
  sessionCalibration = {corners:corners.map(p => ({...p})),matrix,aspect:savedAspect};
  if (cameraId) write(calibrationKey(),sessionCalibration);
  clearHits();
  view = 'play'; announce(cameraId ? 'Calibration saved.' : 'Calibration applies to this camera session.');
  if (presentation === 'corners') return enterProjector();
  startTracking(); render();
};

function drawOverlay() {
  if (presentation === 'projector') return;
  const w = overlay.clientWidth, h = overlay.clientHeight;
  if (!w || !h || !isLive()) { overlay.replaceChildren(); return; }
  overlay.setAttribute('viewBox','0 0 '+w+' '+h);
  const nodes = [];
  function shape(tag,attrs) {
    const node = document.createElementNS('http://www.w3.org/2000/svg',tag);
    for (const [k,v] of Object.entries(attrs)) node.setAttribute(k,v);
    nodes.push(node); return node;
  }
  const points = path => path.map(p => p.x*w+','+p.y*h).join(' ');
  if (view !== 'camera' && corners.length) {
    shape(corners.length === 4?'polygon':'polyline',{points:points(corners),fill:corners.length===4?'#bdff7812':'none',stroke:'#c2f879','stroke-width':2});
    if (view === 'calibrate') corners.forEach((p,i) => {
      const cx = Math.max(10,Math.min(w-10,p.x*w)), cy = Math.max(10,Math.min(h-10,p.y*h));
      shape('circle',{cx,cy,r:10,fill:'#c2f879',stroke:'#182116'});
      shape('text',{x:cx,y:cy+4,'text-anchor':'middle','font-size':12,fill:'#152015'}).textContent = i+1;
    });
  }
  if (view === 'play' && $('debug').checked) {
    if (result?.track.length) shape('polyline',{points:points(result.track),fill:'none',stroke:'#ffba7b','stroke-width':2});
    if (result?.ball) {
      const [x,y,bw,bh] = result.ball.box;
      shape('rect',{x:x*w,y:y*h,width:bw*w,height:bh*h,fill:'none',stroke:'#81deff','stroke-width':2});
    }
    if (impactTrack) {
      shape('polyline',{points:points(impactTrack.points),fill:'none',stroke:'#ffe27a','stroke-width':1.5,'stroke-dasharray':'4 3'});
      for (const p of impactTrack.points) shape('circle',{cx:p.x*w,cy:p.y*h,r:2.5,fill:'#ffe27a'});
      const {x,y} = impactTrack.hit;
      shape('circle',{cx:x*w,cy:y*h,r:11,fill:'none',stroke:'#ff5fa2','stroke-width':3});
    }
    if (lastImpact) shape('circle',{cx:lastImpact.x*w,cy:lastImpact.y*h,r:7,fill:'#ff9d63',stroke:'white'});
  }
  overlay.replaceChildren(...nodes);
}
new ResizeObserver(drawOverlay).observe(stage);
$('debug').onchange = drawOverlay;

function drawRings() {
  const svg = $('projected-rings'), radius = targetRadius(settings);
  svg.setAttribute('viewBox',[-settings.width/2,-settings.height/2,settings.width,settings.height].join(' '));
  svg.replaceChildren();
  const fills = ['#bccbff','#796ee2','#5753a7','#393c7c','#272d57'];
  for (let i = ringScores.length - 1; i >= 0; i--) {
    const circle = document.createElementNS(svg.namespaceURI,'circle');
    circle.setAttribute('r',radius*(i+1)/ringScores.length);
    circle.setAttribute('fill',fills[i]);
    svg.append(circle);
    const label = document.createElementNS(svg.namespaceURI,'text');
    label.setAttribute('x',i ? radius*(i+0.5)/ringScores.length : 0);
    label.setAttribute('font-size',radius*0.085);
    label.setAttribute('fill',i ? '#e5e7ff' : '#24264a');
    label.textContent = ringScores[i];
    svg.append(label);
  }
}
function drawMarkers(container) {
  // Pin off-screen misses to the nearest edge; retain the measured distance.
  const percent = n => Math.min(100,Math.max(0,n*100))+'%';
  container.replaceChildren(...hits.map(hit => {
    const mark = document.createElement('span');
    mark.className = 'marker'; mark.textContent = hit.id;
    mark.style.left = percent(hit.point.x); mark.style.top = percent(hit.point.y);
    return mark;
  }));
}
function renderProjection() {
  const newest = hits.at(-1);
  drawMarkers($('projected-markers'));
  $('projected-distance').textContent = newest ? newest.distance.toFixed(1) : '—';
  $('projected-points').textContent = newest ? (newest.score ? '+'+newest.score+(newest.score === 1 ? ' point' : ' points') : 'Miss · 0 points') : '';
  $('projected-score').textContent = totalScore;
  $('projected-throws').textContent = hitCount;
  $('projected-average').textContent = hitCount ? (totalDistance/hitCount).toFixed(1) : '—';
  markDisplayChange();
}
function renderHits() {
  const newest = hits.at(-1);
  const signed = n => (n > 0 ? '+' : '')+n.toFixed(1);
  $('latest').textContent = newest ? 'Hit '+newest.id+' · X '+signed(newest.x)+' in · Y '+signed(newest.y)+' in · '+newest.distance.toFixed(1)+' in from center' : 'Waiting for the first hit';
  drawMarkers($('markers'));
  if (presentation === 'projector') renderProjection();
  $('hit-list').innerHTML = hits.length ? '<table><thead><tr><th>Hit</th><th>X (in)</th><th>Y (in)</th><th>Dist (in)</th></tr></thead><tbody>'+
    [...hits].reverse().map(h => '<tr><td>'+h.id+'</td><td>'+signed(h.x)+'</td><td>'+signed(h.y)+'</td><td>'+h.distance.toFixed(1)+'</td></tr>').join('')+'</tbody></table>' : 'No hits yet';
}
function recordHit(cameraPoint) {
  const point = project(matrix,cameraPoint);
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
  if (presentation !== 'projector' && (point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1)) return;
  const measurement = inches(point,settings), score = scoreDistance(measurement.distance,settings);
  lastImpact = cameraPoint; hits.push({point,...measurement,score,id:++hitCount});
  totalScore += score; totalDistance += measurement.distance;
  if (hits.length > 10) hits.shift();
  renderHits();
  if (presentation !== 'projector') {
    $('map').classList.remove('map-flash'); void $('map').offsetWidth; $('map').classList.add('map-flash');
  }
  announce($('latest').textContent);
}

async function wake() {
  if ((!worker && presentation !== 'projector') || document.hidden || !navigator.wakeLock || lock) return;
  const epoch = ++lockEpoch;
  try {
    const handle = await navigator.wakeLock.request('screen');
    if (epoch !== lockEpoch) { await handle.release(); return; }
    lock = handle;
    handle.addEventListener('release',() => { if (lock === handle) lock = null; });
  } catch { /* Power saving and browser policy may deny the lock. */ }
}
function stopTracking() {
  generation++; pending = false;
  if (frameId !== null) {
    if (useVideoCallback) video.cancelVideoFrameCallback(frameId);
    else cancelAnimationFrame(frameId);
    frameId = null;
  }
  worker?.terminate(); worker = null; result = null;
  clearTimeout(frameTimeout); setFrameStatus(false);
  if (presentation !== 'projector') { lockEpoch++; lock?.release().catch(() => {}); lock = null; }
}
function trackingError(message) {
  stopTracking(); render(); announce('Tracking paused. '+message);
}
function schedule() {
  if (!worker || frameId !== null || document.hidden) return;
  frameId = useVideoCallback ? video.requestVideoFrameCallback(processFrame) : requestAnimationFrame(processFrame);
}
function processFrame(now, metadata) {
  frameId = null;
  if (!worker || document.hidden) return;
  // Live streams do not guarantee an advancing mediaTime, so key frames by count and time them by the clock (ms).
  // Either counter may stall for a hidden MediaStream video, so a change in either is a new frame.
  const decodedFrames = presentation === 'projector' ? video.getVideoPlaybackQuality?.().totalVideoFrames+':'+video.currentTime : null;
  const frameKey = metadata?.presentedFrames ?? decodedFrames ?? video.currentTime;
  if (!pending && video.readyState >= 2 && !stream.getVideoTracks()[0]?.muted && frameKey !== lastVideoTime) {
    lastVideoTime = frameKey;
    if (presentation === 'projector') {
      setFrameStatus(true);
      clearTimeout(frameTimeout);
      frameTimeout = setTimeout(() => setFrameStatus(false),1000);
    }
    const time = now;
    const scale = Math.min(320/video.videoWidth,320/video.videoHeight,1);
    const width = Math.max(1,Math.round(video.videoWidth*scale)), height = Math.max(1,Math.round(video.videoHeight*scale));
    const message = {width,height,time,generation,displayChangedAt};
    try {
      if (typeof VideoFrame !== 'undefined' && typeof OffscreenCanvas !== 'undefined') {
        message.frame = new VideoFrame(video,{timestamp:Math.round(time*1000)});
        worker.postMessage(message,[message.frame]);
      } else {
        if (fallbackCanvas.width !== width || fallbackCanvas.height !== height) {
          fallbackCanvas.width = width; fallbackCanvas.height = height;
        }
        fallbackContext.drawImage(video,0,0,width,height);
        message.pixels = fallbackContext.getImageData(0,0,width,height).data;
        worker.postMessage(message,[message.pixels.buffer]);
      }
      pending = true;
    } catch (error) { trackingError(error.message); return; }
  }
  schedule();
}
function startTracking() {
  if (!isLive() || !matrix || view !== 'play' || worker) return;
  const projector = presentation === 'projector';
  // A covered video need not present frames to the compositor. Poll decoded frames while projecting.
  useVideoCallback = !projector && !!video.requestVideoFrameCallback;
  displayChangedAt = projector ? performance.now() : null;
  lastVideoTime = -1;
  try {
    worker = new Worker(new URL('./vision.js',import.meta.url),{type:'module'});
    worker.onerror = () => trackingError('The vision worker could not run.');
    worker.onmessage = ({data}) => {
      if (data.generation !== generation || !worker) return;
      pending = false;
      if (data.error) return trackingError(data.error);
      if (data.displayChangedAt !== displayChangedAt) return;
      result = data;
      // Keep the hit's whole track (approach, bounce and fall) for the debug view.
      if (data.hit) impactTrack = {hit:data.hit,points:data.track};
      else if (impactTrack && data.track.some(p => p.time === impactTrack.hit.time)) impactTrack.points = data.track;
      if (data.hit) recordHit(data.hit);
      if (!projector && $('debug').checked) drawOverlay();
    };
    worker.postMessage({config:{settings,corners,color,projector}});
    wake(); schedule();
  } catch (error) { trackingError(error.message); }
}
document.addEventListener('visibilitychange',() => {
  if (!document.hidden && worker) { stopTracking(); startTracking(); render(); }
  else if (!document.hidden && presentation === 'projector') wake();
});
window.addEventListener('pagehide',() => { requestId++; busy = false; disconnect(); render(); });

function openSettings() {
  for (const key of Object.keys(fields)) {
    const input = $('setting-'+key);
    input.value = +(settings[key]*areaScale(key)).toFixed(6); input.setCustomValidity('');
  }
  $('settings').showModal();
}
$('open-settings').onclick = $('edit-size').onclick = openSettings;
$('close-settings').onclick = $('cancel-settings').onclick = () => $('settings').close();
$('settings-form').oninput = () => {
  for (const key of ['maxArea','maxElongation']) $('setting-'+key).setCustomValidity('');
};
$('settings-form').onsubmit = event => {
  event.preventDefault();
  const next = {};
  for (const key of Object.keys(fields)) next[key] = $('setting-'+key).valueAsNumber/areaScale(key);
  for (const [min,max] of [['minArea','maxArea'],['minElongation','maxElongation']]) {
    if (next[max] < next[min]) {
      const input = $('setting-'+max); input.setCustomValidity('Enter a maximum at least as large as the minimum.');
      input.reportValidity(); return;
    }
  }
  const resume = !!worker;
  stopTracking();
  if (settings.width !== next.width || settings.height !== next.height) clearHits();
  Object.assign(settings,next); write('settings',settings);
  $('settings').close(); if (resume) startTracking();
  render(); announce('Settings saved.');
};
renderHits(); render();
if (new URLSearchParams(location.search).get('mode') === 'projector') enterProjector(false);
