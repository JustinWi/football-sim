import { analysisToDisplay, calibrateCamera, calibrationFits, defaults, estimateSpeed, frameAspectMismatch, homography, hue, inches, project, scoreDistance, validQuad } from './vision.js';
import { applyFill, drawRings, drawMarkers, renderSpeed, projectionState, paintProjection, paintProjectionCanvas, diagnoseCorrections, fitCorrections, applyCorrection } from './projection.js';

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
  throwDistance: ['Thrower to wall (ft)', .1, 1000, 'any'], foamDiameter: ['Foam ball diameter (in)', .1, 100, 'any'],
  threshold: ['Motion threshold', 1, 255, 1], backgroundRate: ['Background blend', 0.001, 1, 'any'],
  minArea: ['Min. area (%)', 0.001, 100, 'any'], maxArea: ['Max. area (%)', 0.001, 100, 'any'],
  minElongation: ['Min. elongation', 1, 100, 'any'], maxElongation: ['Max. elongation', 1, 100, 'any'],
  hueTolerance: ['Hue tolerance (°)', 1, 180, 1], cooldown: ['Hit cooldown (s)', 0, 60, 'any']
};
const native = window.FieldlineCamera;
if (native?.version) {
  $('app-version').textContent = 'Fieldline Android v'+native.version();
  $('app-version').hidden = false;
}
const previewCanvas = $('native-preview');
let nativeInfo = null, nativeStats = null, nativeTracking = false, nativeTrack = [];
let cameraProfiles = [], sourceExplicit = false;
const cameraReadings = new Map();
let nativeStart = null, pollingPreview = false;
let windowPreview = false, lastPreviewRect = '', previewLayoutFrame = 0, latestNativeThrow = null;
const tracking = () => native ? nativeTracking : !!worker;
if (native) fields.exposureUs = ['Exposure (µs)',50,33333,1];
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
const settings = { ...defaults, ...(native && {exposureUs:1000}) };
const stored = read('settings', {});
if (native) {
  settings.manualExposure = stored.manualExposure === true;
  $('native-camera-settings').hidden = false;
}
const exposureRequest = () => settings.manualExposure ? settings.exposureUs : 0;
const fieldGroups = {exposureUs:'exposure-settings',width:'dimensions',height:'dimensions',throwDistance:'speed-settings',foamDiameter:'speed-settings'};
if ([...$('ball-type').options].some(option => option.value === stored.ballType)) settings.ballType = stored.ballType;
for (const [key, [label, min, max, step]] of Object.entries(fields)) {
  const value = stored[key];
  if (Number.isFinite(value) && value*areaScale(key) >= min && value*areaScale(key) <= max) settings[key] = value;
  const wrap = document.createElement('label'), input = document.createElement('input');
  wrap.textContent = label;
  Object.assign(input, { name:key, id:'setting-'+key, type:'number', min, max, step, required:true });
  wrap.append(input);
  $(fieldGroups[key] ?? 'thresholds').append(wrap);
}
let view = 'camera', stream = null, cameraId = '', requestId = 0, busy = false;
let corners = [], matrix = null, savedAspect = 0, sessionCalibration = null, sampling = false, dragging = null;
let color = read('color', null);
let sampleRGB = read('sampleRGB',null);
if (!Array.isArray(sampleRGB) || sampleRGB.length !== 3 || !sampleRGB.every(v => Number.isFinite(v) && v >= 0 && v <= 255)) sampleRGB = null;
let fill = read('projectorFill','screen');
if (!['screen','16:9','4:3'].includes(fill)) fill = 'screen';
if (!Number.isFinite(color) || color < 0 || color >= 360) color = null;
let hits = [], hitCount = 0, totalScore = 0, totalDistance = 0, lastImpact = null, impactTrack = null, result = null;
let removed = 0, editingHit = null, movingHit = null;
let calibrating = false, pending = null, promptTimer = null, fit = null;
let markerDrag = null, suppressDragClick = false;
let rewindFrames = null, rewindTapped = false;
const edits = new Map();
let presentation = '', displayChangedAt = null, frameTimeout = null;
let castReady = !!native?.castAvailable?.(), castState = 'off', castName = '', castAspect = null, castSent = null, castRoutes = [];
let castTimer, castTimedOut = false, castDenied = false;
let castPicture = false, castCanvas = null;
let worker = null, generation = 0, frameId = null, lastVideoTime = -1, fallbackDelivery, lastCaptureTime = null;
let useVideoCallback = false;
let lock = null, lockEpoch = 0;
const sampleCanvas = document.createElement('canvas');
const sampleContext = sampleCanvas.getContext('2d',{willReadFrequently:true});
const fallbackCanvas = document.createElement('canvas');
const fallbackContext = fallbackCanvas.getContext('2d',{willReadFrequently:true});
const feedWidth = () => native ? nativeInfo?.width : video.videoWidth;
const feedHeight = () => native ? nativeInfo?.height : video.videoHeight;
const aspect = () => feedWidth()/feedHeight();
const screenAspect = () => castAspect ?? Math.max(screen.width,screen.height)/Math.min(screen.width,screen.height);
const isLive = () => native ? !!nativeInfo : !!stream && video.videoWidth > 0;
const calibrationKey = () => 'calibration.' + cameraId;
const sameAspect = ratio => Math.abs(aspect()/ratio - 1) < 0.015;

function reportPreviewRect() {
  previewLayoutFrame = 0;
  const rect = stage.getBoundingClientRect(), viewport = window.visualViewport;
  const scale = devicePixelRatio*(viewport?.scale ?? 1);
  const px = x => Math.round((x-(viewport?.offsetLeft ?? 0))*scale);
  const py = y => Math.round((y-(viewport?.offsetTop ?? 0))*scale);
  const left = px(rect.left), top = py(rect.top);
  const visible = nativeInfo && presentation !== 'projector' && !document.hidden;
  const bounds = visible ? [left,top,px(rect.right)-left,py(rect.bottom)-top] : [0,0,0,0];
  const key = bounds.join() + presentation;
  if (key !== lastPreviewRect) {
    lastPreviewRect = key;
    native.previewRect(...bounds,presentation === 'corners');
  }
}
function schedulePreviewRect() {
  if (!previewLayoutFrame) previewLayoutFrame = requestAnimationFrame(reportPreviewRect);
}
if (native) {
  const layout = new ResizeObserver(schedulePreviewRect);
  layout.observe(stage);
  layout.observe($('play-target')); // Its hit readout can move the feed in the stacked layout.
  window.addEventListener('scroll',schedulePreviewRect,{capture:true,passive:true});
  window.addEventListener('resize',schedulePreviewRect);
  window.visualViewport?.addEventListener('resize',schedulePreviewRect);
  window.visualViewport?.addEventListener('scroll',schedulePreviewRect);
  document.addEventListener('visibilitychange',schedulePreviewRect);
  document.addEventListener('visibilitychange',refreshPreview);
}
function showNativePreview() {
  const shown = nativeInfo && windowPreview && presentation !== 'projector';
  document.documentElement.classList.toggle('native-window',!!shown);
  previewCanvas.hidden = !nativeInfo || shown || presentation === 'projector';
  $('resolution').textContent = nativeInfo ? (previewCanvas.hidden ? nativeInfo.captureWidth+' × '+nativeInfo.captureHeight :
    nativeInfo.width+' × '+nativeInfo.height)+' PX' : '— × — PX';
  refreshPreview();
}

function render() {
  applyFill(document.documentElement,fill);
  $('fill').value = fill;
  document.body.dataset.view = view;
  [$('title').textContent, $('intro').textContent] = pages[view];
  for (const button of document.querySelectorAll('nav button')) {
    if (button.dataset.view === view) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  }
  const live = isLive(), play = view === 'play', cal = view === 'calibrate';
  $('open-projector').hidden = !play;
  $('cast-projector').hidden = !castReady;
  $('cast-projector').textContent = castState === 'connected' ? 'Casting' : 'Cast';
  $('cast-projector').setAttribute('aria-pressed',String(castState === 'connected'));
  $('setup-projection').hidden = !live || !!matrix || busy;
  $('project-corners').textContent = presentation === 'corners' ? 'Hide corner markers' : 'Project corner markers';
  $('cal-state').textContent = !live ? 'Camera required' : matrix ? 'Target configured' : 'Set target corners';
  $('camera-controls').hidden = view !== 'camera';
  $('target-info').hidden = play;
  $('next').hidden = view !== 'camera';
  $('cal-controls').hidden = !cal;
  for (const id of ['play-controls','play-target','history']) $(id).hidden = !play;
  video.hidden = !live || !!native;
  $('standby').hidden = live;
  $('live-state').innerHTML = '<i></i>' + (live ? 'Live' : 'Offline');
  $('live-state').classList.toggle('live',live);
  $('signal').classList.toggle('live',live);
  $('feed-label').textContent = live ? 'Camera connected' : busy ? 'Connecting camera' : 'Waiting for camera';
  $('resolution').textContent = live ? feedWidth()+' × '+feedHeight()+' PX' : '— × — PX';
  stage.style.aspectRatio = live ? String(aspect()) : '';
  stage.style.setProperty('--camera-aspect', live ? aspect() : 1.55);
  if (native) { showNativePreview(); schedulePreviewRect(); }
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
  $('play-guide').textContent = !live ? 'Connect a camera to start tracking.' : !matrix ? 'Set the target corners to start tracking.' : tracking() ? 'Tracking is active. Aim for the bullseye.' : 'Tracking is paused.';
  $('play-action').textContent = !live ? 'Camera setup' : !matrix ? 'Calibrate target' : tracking() ? 'Pause tracking' : 'Resume tracking';
  $('lighting').hidden = !(cal || (play && $('debug').checked));
  $('debug-tools').hidden = !$('debug').checked;
  native?.lighting(JSON.stringify(validQuad(corners) ? homography(corners) : null),JSON.stringify(sampleRGB));
  updateLighting();
  drawOverlay();
  syncCast();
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
  if (tracking()) stopTracking(); else startTracking();
  render();
};

function markDisplayChange() {
  if (presentation === 'projector') { displayChangedAt = performance.now(); native?.displayChange(displayChangedAt); }
}
function setFrameStatus(active) {
  const dot = $('tracking-dot');
  if (dot.classList.contains('tracking') === active) return;
  dot.classList.toggle('tracking',active);
  dot.setAttribute('aria-label',active ? 'Tracking' : 'No tracking frames');
  markDisplayChange();
}
function setPresentation(mode) {
  if (mode !== 'projector' && calibrating) setCalibrating(false);
  cancelMove();
  $('move-hint').hidden = true;
  presentation = mode;
  updateCalibrationControls();
  native?.fullscreen(!!mode);
  document.body.dataset.presentation = mode;
  $('projector').hidden = mode !== 'projector';
  $('corner-lights').hidden = mode !== 'corners';
  for (const element of document.querySelectorAll('main,.rail')) element.inert = mode === 'projector';
  $('expand-projector').hidden = !!document.fullscreenElement || !document.fullscreenEnabled;
  markDisplayChange();
  syncCast();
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
  try { if (!native) await screen.orientation?.lock?.('landscape'); } catch { /* Rotate manually if needed. */ }
}
function enterProjector(expand = true) {
  stopTracking();
  setPresentation('projector');
  loadCalibration();
  if (expand) expandPresentation();
  view = 'play';
  render(); drawRings($('projected-rings'),settings); renderProjection();
  $('exit-projector').focus({preventScroll:true});
  if (isLive()) startTracking();
  else if (!busy) connect();
  if (!tracking()) wake();
}
function exitPresentation() {
  const wasProjector = presentation === 'projector';
  setPresentation('');
  if (wasProjector) stopTracking();
  try { if (!native) screen.orientation?.unlock?.(); } catch { /* Optional platform API. */ }
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (wasProjector) { loadCalibration(); startTracking(); }
  render();
  $(wasProjector ? 'open-projector' : 'project-corners').focus({preventScroll:true});
}
$('open-projector').onclick = () => enterProjector();
$('projector').onclick = event => {
  if (suppressDragClick) return;
  const marker = event.target.closest('.marker[data-id]');
  if (marker) return openHitEditor(marker);
  if (event.target.closest('#setup-projection')) {
    setPresentation('corners'); expandPresentation(); goto('calibrate');
  } else if (event.target.closest('#expand-projector')) expandPresentation();
  else if (event.target.closest('#cast-projector')) openCastPicker();
  else exitPresentation();
};
$('markers').onclick = event => {
  const marker = event.target.closest('.marker[data-id]');
  if (marker) openHitEditor(marker);
};
function openCastPicker() {
  castRoutes = [];
  castDenied = false;
  castTimedOut = false;
  renderCastPicker();
  $('cast-picker').showModal();
  castTimer = setTimeout(() => {
    castTimedOut = true;
    if (!castRoutes.length) renderCastPicker();
  },8000);
  native.castDevices(true);
}
function renderCastPicker() {
  $('cast-list').replaceChildren(...castRoutes.map(route => {
    const button = document.createElement('button');
    button.className = 'secondary';
    if (route.ready === false) {
      button.textContent = route.name + ' · picture only';
      button.onclick = () => { native.castPicture(route.id); $('cast-picker').close(); };
      return button;
    }
    button.textContent = route.name;
    if (route.selected) button.setAttribute('aria-current','true');
    button.onclick = () => { native.castSelect(route.id); $('cast-picker').close(); };
    return button;
  }));
  const empty = $('cast-empty');
  empty.hidden = !castDenied && castRoutes.some(route => route.ready !== false);
  if (castDenied) empty.textContent = 'Allow Nearby devices to find TVs.';
  else if (castRoutes.length) empty.textContent = 'Picture only until Fieldline is enabled on the TV.';
  else empty.textContent = castTimedOut ? 'No TVs found. Use Mirror screen.' : 'Looking for TVs on this Wi-Fi.';
  $('cast-mirror').hidden = !native?.castMirror;
  $('cast-stop').hidden = castState !== 'connected';
}
$('cast-picker').onclose = () => {
  clearTimeout(castTimer);
  native.castDevices(false);
};
$('cast-mirror').onclick = () => { native.castMirror(); $('cast-picker').close(); };
$('cast-close').onclick = () => $('cast-picker').close();
$('cast-stop').onclick = () => { native.castStop(); $('cast-picker').close(); };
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
  if (event.key !== 'Escape' || $('rewind').open || $('hit-edit').open || $('cast-picker').open) return;
  if (movingHit) { event.preventDefault(); cancelMove(); }
  else if (presentation) exitPresentation();
});
window.addEventListener('resize',markDisplayChange);

function renderCameraDiagnostics() {
  const panel = $('camera-diagnostics');
  if (!native || !panel.open || !$('settings').open) return;
  const rate = fps => Number.isFinite(fps) ? fps.toFixed(1) : '—';
  const rows = cameraProfiles.map(c => {
    const reading = cameraReadings.get(c.id);
    const row = document.createElement('pre');
    row.textContent = [
      `${c.label} · ID ${c.id} · ${c.facing} · ${c.type} · ${c.focal ? c.focal+' mm' : '—'}`,
      'High-speed  '+(c.highSpeed || '—'),
      'AE ranges   '+(c.ae || '—'),
      'Preferred   '+(c.preferred ?? '—'),
      ...(reading?.probes ? ['Probed      '+reading.probes] : []),
      'Chosen      '+(reading?.chosen ?? '—'),
      `${c.id === nativeInfo?.id ? 'Live' : 'Last'}        Sensor ${rate(reading?.sensorFps)} fps · Pipeline ${rate(reading?.measured)} fps`
    ].join('\n');
    return row;
  });
  $('camera-rows').replaceChildren(...rows);
}
$('camera-diagnostics').ontoggle = renderCameraDiagnostics;

async function listCameras(selected = native ? nativeInfo?.id ?? source.value : cameraId) {
  if (native) {
    cameraProfiles = JSON.parse(native.cameras());
    source.replaceChildren(...cameraProfiles.map(c => new Option(c.label,c.id)));
    source.value = cameraProfiles.some(c => c.id === selected) ? selected :
      cameraProfiles.find(c => c.best)?.id ?? cameraProfiles[0]?.id ?? '';
    renderCameraDiagnostics();
    return;
  }
  const devices = await navigator.mediaDevices?.enumerateDevices();
  if (!devices) return;
  const options = [new Option('Default rear camera','')];
  for (const item of devices.filter(item => item.kind === 'videoinput' && item.deviceId)) {
    options.push(new Option(item.label || 'Camera '+options.length,item.deviceId));
  }
  source.replaceChildren(...options);
  source.value = options.some(option => option.value === selected) ? selected : '';
}
function refreshCalibration(record) {
  const imageWidth = feedWidth(), imageHeight = feedHeight();
  if (record.imageWidth === imageWidth && record.imageHeight === imageHeight &&
      record.wallWidth === settings.width && record.wallHeight === settings.height && 'intrinsics' in record) return record;
  const updated = {...record,imageWidth,imageHeight,wallWidth:settings.width,wallHeight:settings.height,
    intrinsics:calibrateCamera(record.corners,settings,imageWidth,imageHeight)};
  if (cameraId) write(calibrationKey(),updated);
  return updated;
}
function loadCalibration() {
  const record = isLive() ? sessionCalibration ?? (cameraId ? read(calibrationKey(),null) : null) : null;
  if (record && calibrationFits(record,{fill,screenAspect:screenAspect(),projector:presentation === 'projector'}) &&
      sameAspect(record.aspect) && Array.isArray(record.corners) && validQuad(record.corners)) {
    corners = record.corners.map(p => ({...p}));
    matrix = homography(corners);
    savedAspect = record.aspect;
    sessionCalibration = refreshCalibration(record);
  } else { corners = []; matrix = null; savedAspect = 0; }
  refit();
}
function clearHits() {
  if ($('rewind').open) { $('rewind').close(); finishRewind(); }
  confirmPending('next');
  cancelMove();
  $('move-hint').hidden = true;
  if ($('hit-edit').open) $('hit-edit').close();
  editingHit = null; removed = 0; edits.clear();
  hits = []; hitCount = 0; totalScore = 0; totalDistance = 0; lastImpact = null; impactTrack = null; renderHits();
}
function disconnect(keepHistory = false) {
  stopTracking();
  if (native) {
    nativeStart?.reject(new Error('Camera request replaced.'));
    nativeStart = null; nativeInfo = nativeStats = latestNativeThrow = null; windowPreview = false; native.stop();
    renderCameraDiagnostics();
  }
  for (const track of stream?.getTracks() || []) track.stop();
  stream = null; video.srcObject = null; cameraId = ''; matrix = null;
  corners = []; savedAspect = 0; sessionCalibration = null; sampling = false; dragging = null;
  if (!keepHistory) clearHits();
}
async function connect(device = native && !sourceExplicit ? '' : source.value, resumeSession = false) {
  const token = ++requestId;
  const oldCamera = cameraId, wasTracking = tracking();
  disconnect(resumeSession); busy = true; render(); announce();
  try {
    if (native) {
      const info = await new Promise((resolve,reject) => {
        nativeStart = {resolve,reject};
        native.start(token,device,exposureRequest(),performance.now());
      });
      if (token !== requestId) return false;
      nativeInfo = info;
      cameraId = 'camera2.'+info.id+'.'+info.rotation;
      if (resumeSession && oldCamera !== cameraId) clearHits();
      loadCalibration(); await listCameras(info.id);
      if (view === 'play' && (!resumeSession || wasTracking)) startTracking();
      return true;
    }
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Open the app on HTTPS or localhost to enable a camera.');
    const camera = device ? {deviceId:{exact:device}} : {facingMode:'environment'};
    const media = await navigator.mediaDevices.getUserMedia({ audio:false,video:{...camera,width:{ideal:1280,max:1280},height:{ideal:720,max:720},frameRate:{ideal:60}} });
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
async function readAnalysisImage(token) {
  const {width,height} = nativeInfo;
  try {
    const response = await fetch('./preview',{cache:'no-store'});
    if (!response.ok) return false;
    const pixels = new Uint8ClampedArray(await response.arrayBuffer());
    if (token !== requestId || pixels.length !== width*height*4) return false;
    if (previewCanvas.width !== width || previewCanvas.height !== height) {
      previewCanvas.width = width; previewCanvas.height = height;
    }
    previewCanvas.getContext('2d',{willReadFrequently:true}).putImageData(new ImageData(pixels,width,height),0,0);
    return true;
  } catch { /* A camera switch can invalidate a pending preview. */ }
  return false;
}
async function refreshPreview() {
  if (pollingPreview) return;
  pollingPreview = true;
  try {
    while (nativeInfo && !previewCanvas.hidden && !document.hidden) {
      await readAnalysisImage(requestId);
      await new Promise(resolve => setTimeout(resolve,60));
    }
  } finally { pollingPreview = false; }
}
if (native) window.fieldlineEvent = (name,data) => {
  if (name === 'back' && $('rewind').open) return $('rewind').close();
  if (name === 'key' && calibrating) {
    if (data === 'missed') return missedThrow();
    if (data === 'reject') {
      const hit = hits.at(-1);
      if (pending || (hit && !hit.off && Date.now()-hit.at < 10000)) rejectPending('volume',hit);
    }
    return;
  }
  if (name === 'back' && $('cast-picker').open) return $('cast-picker').close();
  if (name === 'back' && $('hit-edit').open) return $('hit-edit').close();
  if (name === 'back' && movingHit) return cancelMove();
  if (name === 'back' && presentation) return exitPresentation();
  if (name === 'notice') return announce(data);
  if (name === 'reconnect') return connect(source.value,true);
  if (name === 'frames') {
    if (!nativeTracking || data.generation !== generation) return;
    for (const f of data.items) {
      if (!f.length) nativeTrack = [];
      else if (f.append) {
        nativeTrack = [...nativeTrack,f.append].slice(-f.length);
        if (f.first) nativeTrack[0] = f.first;
      }
      f.track = nativeTrack;
      f.width = nativeInfo.width; f.height = nativeInfo.height;
      lastCaptureTime = f.time;
      captureFrame(f);
      if (f.displayChangedAt !== displayChangedAt) continue;
      result = f;
      if (f.hit) { impactTrack = {hit:f.hit,points:f.hitTrack}; recordHit(f.hit); }
      else if (impactTrack && f.track.some(p => p.time === impactTrack.points[0]?.time)) impactTrack.points = f.track;
    }
    if (presentation === 'projector') {
      setFrameStatus(true); clearTimeout(frameTimeout);
      frameTimeout = setTimeout(() => setFrameStatus(false),1000);
    } else if ($('debug').checked) drawOverlay();
    return;
  }
  if (name === 'castReady') { castReady = true; return render(); }
  if (name === 'castDevices') { castRoutes = data; return renderCastPicker(); }
  if (name === 'castDenied') { castDenied = true; return renderCastPicker(); }
  if (name === 'castMirror' && data === false) return announce('Open Smart View from quick settings.');
  if (name === 'cast') {
    const previous = castState;
    castState = data.state;
    castPicture = castState === 'connected' && !!data.picture;
    if (castState === 'connected') {
      castName = data.name || 'TV';
      castSent = null;
      if (castPicture) setCastAspect(16/9);
      if (previous !== 'connected') announce('Casting to '+castName+'.');
      syncCast();
    } else if (castState === 'failed' || castState === 'off') {
      if (castState === 'failed') announce('Could not cast. Check the TV and try again.');
      else if (previous === 'connected') announce('Casting stopped.');
      castState = 'off';
      setCastAspect(null);
    }
    renderCastPicker();
    return render();
  }
  if (name === 'castMessage') {
    if (castState === 'connected' && data.type === 'shown') {
      if (Number.isFinite(data.aspect) && data.aspect > 0) setCastAspect(Math.max(data.aspect,1/data.aspect));
      markDisplayChange();
    }
    return;
  }
  if (data.token !== requestId) return;
  if (name === 'preview') { windowPreview = data.shown; showNativePreview(); }
  if (name === 'throwTrack') {
    const record = records.find(r => r.id === data.id) ?? archived.find(r => r.id === data.id);
    if (!record || !(data.fps >= 200) || data.track.length < 2) return;
    record.track = data.track;
    record.camera.throwFps = data.fps;
    record.speed = estimateSpeed(record.track,record.anchor,record.calibration.intrinsics,record.settings.throwDistance,data.firstSeen);
    record.speed.throwFps = data.fps;
    const hit = hits.find(h => h.throwId === data.id);
    if (hit) hit.speed = record.speed;
    if (hit && hit === hits.at(-1)) {
      renderSpeed($('latest-speed'),hit.speed);
      if (presentation === 'projector') renderProjection();
    }
    if (latestNativeThrow?.id === data.id) { latestNativeThrow.fps = data.fps; updateLighting(); }
    if (reviewing === record && $('review').open) drawReview();
  }
  if (name === 'stats') {
    nativeStats = data;
    if (nativeInfo) cameraReadings.set(nativeInfo.id,{...data,chosen:nativeInfo.chosen,probes:nativeInfo.probes});
    renderCameraDiagnostics(); updateLighting();
  }
  if (name === 'ready') {
    cameraReadings.set(data.id,{chosen:data.chosen,probes:data.probes});
    latestNativeThrow = null;
    if (nativeStart) { nativeStart.resolve(data); nativeStart = null; }
    else {
      stopTracking(); nativeInfo = data; nativeStats = null; loadCalibration(); startTracking(); render();
    }
  }
  if (name === 'error') {
    if (nativeStart) { nativeStart.reject(new Error(data.message)); nativeStart = null; }
    else { disconnect(); render(); announce(data.message); }
  }
};
$('enable').onclick = () => connect();
source.onchange = () => { sourceExplicit = true; connect(source.value); };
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
$('clear-color').onclick = () => { color = null; sampleRGB = null; sampling = false; write('color',null); write('sampleRGB',null); render(); };
function position(event) {
  const rect = overlay.getBoundingClientRect(), clamp = n => Math.max(0,Math.min(1,n));
  return { x:clamp((event.clientX-rect.left)/rect.width), y:clamp((event.clientY-rect.top)/rect.height) };
}
async function pickColor(p) {
  if (native && windowPreview && (!await readAnalysisImage(requestId) || !sampling)) return;
  const x = Math.min(feedWidth()-1,Math.floor(p.x*feedWidth()));
  const y = Math.min(feedHeight()-1,Math.floor(p.y*feedHeight()));
  sampleCanvas.width = sampleCanvas.height = 1;
  sampleContext.drawImage(native ? previewCanvas : video,x,y,1,1,0,0,1,1);
  const rgb = Array.from(sampleContext.getImageData(0,0,1,1).data.slice(0,3));
  const picked = hue(...rgb);
  if (picked === null) { announce('Tap a brighter, more saturated part of the ball.'); return; }
  color = picked; sampleRGB = rgb; write('color',color); write('sampleRGB',rgb); sampling = false; announce('Ball color saved.'); render();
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
$('fill').onchange = () => {
  fill = $('fill').value; write('projectorFill',fill); loadCalibration(); render();
  announce('Tap the four outer corners of the white projector frame.');
};
$('save-cal').onclick = () => {
  if (!isLive() || !validQuad(corners)) return;
  matrix = homography(corners); savedAspect = aspect();
  sessionCalibration = refreshCalibration({corners:corners.map(p => ({...p})),matrix,aspect:savedAspect,fill,screenAspect:screenAspect()});
  refit();
  clearHits();
  view = 'play';
  const boxAspect = fill === 'screen' ? sessionCalibration.screenAspect : fill === '4:3' ? 4/3 : 16/9;
  if (frameAspectMismatch(settings,boxAspect)) announce('Measure the projected frame, then update Width and Height in Settings.');
  else announce(cameraId ? 'Calibration saved.' : 'Calibration applies to this camera session.');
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
  const display = p => analysisToDisplay(p,w,h);
  const points = path => path.map(display).map(({x,y}) => x+','+y).join(' ');
  function circle(p,r,attrs) {
    const {x,y} = display(p);
    shape('circle',{cx:x,cy:y,r,...attrs});
  }
  if (view !== 'camera' && corners.length) {
    shape(corners.length === 4?'polygon':'polyline',{points:points(corners),fill:corners.length===4?'#bdff7812':'none',stroke:'#c2f879','stroke-width':2});
    if (view === 'calibrate') corners.forEach((p,i) => {
      const {x,y} = display(p);
      const cx = Math.max(10,Math.min(w-10,x)), cy = Math.max(10,Math.min(h-10,y));
      shape('circle',{cx,cy,r:10,fill:'#c2f879',stroke:'#182116'});
      shape('text',{x:cx,y:cy+4,'text-anchor':'middle','font-size':12,fill:'#152015'}).textContent = i+1;
    });
  }
  if (view === 'play' && $('debug').checked) {
    if (result?.track.length) shape('polyline',{points:points(result.track),fill:'none',stroke:'#ffba7b','stroke-width':2});
    if (result?.ball) {
      const [x,y,bw,bh] = result.ball.box;
      const size = display({x:bw,y:bh});
      shape('rect',{...display({x,y}),width:size.x,height:size.y,fill:'none',stroke:'#81deff','stroke-width':2});
    }
    if (impactTrack) {
      shape('polyline',{points:points(impactTrack.points),fill:'none',stroke:'#ffe27a','stroke-width':1.5,'stroke-dasharray':'4 3'});
      for (const p of impactTrack.points) circle(p,2.5,{fill:'#ffe27a'});
      circle(impactTrack.hit,11,{fill:'none',stroke:'#ff5fa2','stroke-width':3});
    }
    if (lastImpact) circle(lastImpact,7,{fill:'#ff9d63',stroke:'white'});
  }
  overlay.replaceChildren(...nodes);
}
new ResizeObserver(drawOverlay).observe(stage);
$('debug').onchange = render;

function currentProjectionState() {
  return projectionState({mode:presentation,fill,settings,hits,totalScore,hitCount:hitCount-removed,totalDistance,prompt:pending?.hit});
}
function renderProjection() {
  const state = currentProjectionState();
  paintProjection(document,state);
  markDisplayChange();
  syncCast(state);
}
function syncCast(state) {
  if (castState !== 'connected') return;
  state = state ?? currentProjectionState();
  const message = JSON.stringify(state);
  if (message === castSent) return;
  castSent = message;
  if (castPicture) {
    if (!castCanvas) {
      castCanvas = document.createElement('canvas'); castCanvas.width = 1920; castCanvas.height = 1080;
    }
    paintProjectionCanvas(castCanvas.getContext('2d'),state,castCanvas.width,castCanvas.height);
    native.castImage(castCanvas.toDataURL('image/png').slice(22));
  } else native.castSend(message);
}
function setCastAspect(next) {
  if (next === castAspect || (next && castAspect && Math.abs(next/castAspect - 1) < 0.005)) return;
  castAspect = next;
  if (presentation === 'projector') {
    stopTracking(); loadCalibration(); startTracking(); render();
    if (!matrix && isLive()) announce('Set corners for this screen.');
  }
}
const signed = n => (n > 0 ? '+' : '')+n.toFixed(1);
function hitMeasurement(hit) {
  return 'X '+signed(hit.x)+' in · Y '+signed(hit.y)+' in · '+hit.distance.toFixed(1)+' in from center';
}
function correctionDiagnosis() {
  return diagnoseCorrections([...edits.values()].filter(edit => edit.kind === 'moved'),settings);
}
function updateCalibrationControls() {
  $('calibrate').hidden = !native?.calibrationEvent || presentation !== 'projector';
  $('calibrate').setAttribute('aria-pressed',String(calibrating));
  const count = sessionCalibration?.corrections?.length ?? 0;
  $('fit-reset').hidden = !calibrating || !count;
  $('fit-reset').textContent = 'Reset fit · '+count;
}
function refit() {
  fit = fitCorrections(sessionCalibration?.corrections ?? [],settings);
  updateCalibrationControls();
}
function saveCorrections(pairs) {
  sessionCalibration.corrections = pairs.slice(-12);
  if (cameraId) write(calibrationKey(),sessionCalibration);
  refit();
}
function otherCorrections(hit) {
  return (sessionCalibration.corrections ?? []).filter(p => p.raw.x !== hit.raw.x || p.raw.y !== hit.raw.y);
}
function addCorrection(hit, actual) {
  if (!hit.raw || !sessionCalibration) return;
  const before = fit;
  saveCorrections([...otherCorrections(hit),{raw:hit.raw,actual,at:Date.now()}]);
  logCalibration('moved',{hit,actual,before,after:fit});
  const message = 'Fit · '+fit.count+' · '+fit.rms.after.toFixed(1)+' in';
  announce(message);
  if (presentation === 'projector') {
    $('move-hint').textContent = message; $('move-hint').hidden = false;
    markDisplayChange();
  }
}
function logCalibration(kind, {hit,...data} = {}, clip = null) {
  if (!calibrating || !native?.calibrationEvent) return;
  const event = {kind,at:Date.now(),version:native.version?.(),fit,...(hit && {
    hitId:hit.id,throwId:hit.throwId,camera:hit.camera,raw:hit.raw,point:hit.point,
    inches:{x:hit.x,y:hit.y,distance:hit.distance},score:hit.score,speed:hit.speed}),...data};
  native.calibrationEvent(JSON.stringify(event),clip?.from ?? 0,clip?.to ?? 0,clip?.source ?? 'none');
}
function setCalibrating(on) {
  if (!on) {
    if ($('rewind').open) $('rewind').close();
    finishRewind(); confirmPending('tap');
  }
  calibrating = on; native.calibrating(on);
  updateCalibrationControls();
  if (on) logCalibration('session',{settings,fill,presentation,nativeInfo,castAspect,sessionCalibration});
  markDisplayChange();
}
function clearPrompt() {
  clearTimeout(promptTimer); promptTimer = null; pending = null;
}
function confirmPending(action) {
  if (!pending) return;
  logCalibration('confirmed',{hit:pending.hit,action});
  clearPrompt(); renderProjection();
}
function rejectPending(action, recent) {
  const hit = pending?.hit ?? recent;
  if (!hit) return;
  clearPrompt();
  applyHitEdit(hit,'false');
  logCalibration('rejected',{hit,action});
  native.speak('Removed');
}
function promptFor(hit) {
  confirmPending('next');
  pending = {hit,at:Date.now()};
  renderProjection();
  native.speak('Throw '+hit.id+'. '+hit.distance.toFixed(0)+' inches');
  logCalibration('detected',{hit},{from:hit.camera.time-600,to:hit.camera.time+300,source:'live'});
  promptTimer = setTimeout(() => confirmPending('timeout'),6000);
}
$('calibrate').onclick = event => { event.stopPropagation(); setCalibrating(!calibrating); };
$('calib-prompt').onclick = event => event.stopPropagation();
$('calib-ok').onclick = event => { event.stopPropagation(); confirmPending('tap'); };
$('calib-reject').onclick = event => { event.stopPropagation(); rejectPending('tap'); };
$('fit-reset').onclick = event => {
  event.stopPropagation(); saveCorrections([]); logCalibration('fit-reset'); $('move-hint').hidden = true; markDisplayChange();
};
function openHitEditor(marker) {
  const hit = hits.find(h => h.id === Number(marker.dataset.id));
  if (!hit) return;
  editingHit = hit;
  $('move-hint').hidden = true;
  $('hit-edit-heading').textContent = 'Throw '+hit.id;
  $('hit-edit-info').textContent = hit.off ? 'Not a throw' : hitMeasurement(hit) +
    (hit.moved ? ' · moved '+edits.get(hit.id).errorInches.toFixed(1)+' in' : '');
  let diagnosis = correctionDiagnosis().verdict;
  if (removed) diagnosis += ' '+removed+' of '+hitCount+' not throws.';
  if (presentation === 'projector') {
    const rect = $('projector').querySelector('.projected-area').getBoundingClientRect();
    const size = settings.width/settings.height, screen = rect.width/rect.height;
    if (Math.abs(size/screen-1) > 0.08) diagnosis += ' Size ratio '+size.toFixed(2)+', screen '+screen.toFixed(2)+'.';
  }
  $('hit-diagnosis').textContent = diagnosis;
  $('hit-off').hidden = !!hit.off;
  $('hit-undo').hidden = !hit.off && !hit.moved;
  $('hit-edit').showModal();
  markDisplayChange();
}
function applyHitEdit(hit, kind, actual = null) {
  if (!hits.includes(hit)) return;
  if (!kind && hit.moved && hit.raw && sessionCalibration) saveCorrections(otherCorrections(hit));
  const detected = hit.detected ?? hit.point;
  if (hit.off) removed--;
  else { totalScore -= hit.score; totalDistance -= hit.distance; }
  let edit = null;
  if (kind === 'false') {
    hit.off = true;
    removed++;
  } else {
    delete hit.off;
    if (kind === 'moved') {
      hit.detected ??= {...detected};
      hit.moved = true;
      hit.point = actual;
    } else {
      hit.point = detected;
      delete hit.detected;
      delete hit.moved;
    }
    Object.assign(hit,inches(hit.point,settings));
    hit.score = scoreDistance(hit.distance,settings);
    totalScore += hit.score; totalDistance += hit.distance;
  }
  if (kind) {
    const d = inches(detected,settings), a = actual && inches(actual,settings);
    const round = n => Math.round(n*10)/10;
    const xy = p => p && {x:round(p.x),y:round(p.y)};
    edit = {kind,hitId:hit.id,camera:hit.camera,detected,actual,detectedInches:xy(d),actualInches:xy(a),
      errorInches:a && round(Math.hypot(a.x-d.x,a.y-d.y))};
    edits.set(hit.id,edit);
  } else edits.delete(hit.id);
  const record = records.find(r => r.id === hit.throwId);
  if (record) record.screenLabel = edit;
  renderHits();
}
$('hit-edit-close').onclick = () => $('hit-edit').close();
$('hit-edit').onclose = markDisplayChange;
$('hit-off').onclick = () => {
  if (pending?.hit === editingHit) rejectPending('tap');
  else { applyHitEdit(editingHit,'false'); logCalibration('rejected',{hit:editingHit,action:'tap'}); }
  $('hit-edit').close();
};
$('hit-undo').onclick = () => { applyHitEdit(editingHit,null); $('hit-edit').close(); };
$('hit-move').onclick = () => {
  $('hit-edit').close();
  if (!hits.includes(editingHit)) return;
  movingHit = editingHit;
  const message = 'Tap where throw '+movingHit.id+' hit';
  if (presentation === 'projector') {
    $('move-hint').textContent = message;
    $('move-hint').hidden = false;
  } else announce(message);
};
function cancelMove() {
  if (!movingHit) return;
  movingHit = null;
  $('move-hint').hidden = true;
  markDisplayChange();
  announce();
}
const projectedMarkers = $('projected-markers');
document.addEventListener('pointerdown',() => { suppressDragClick = false; },true);
projectedMarkers.onpointerdown = event => {
  const marker = event.target.closest('.marker[data-id]');
  if (!marker || !event.isPrimary || event.button !== 0 || movingHit) return;
  event.stopPropagation();
  markerDrag = {id:event.pointerId,x:event.clientX,y:event.clientY,hit:hits.find(h => h.id === Number(marker.dataset.id)),active:false};
};
function markerPosition(event) {
  const rect = projectedMarkers.getBoundingClientRect(), clamp = n => Math.max(0,Math.min(1,n));
  return {x:clamp((event.clientX-rect.left)/rect.width),y:clamp((event.clientY-rect.top)/rect.height)};
}
document.addEventListener('pointermove',event => {
  if (markerDrag?.id !== event.pointerId) return;
  event.stopPropagation();
  if (!markerDrag.active) {
    if (Math.hypot(event.clientX-markerDrag.x,event.clientY-markerDrag.y) <= 12) return;
    markerDrag.active = true; projectedMarkers.setPointerCapture(event.pointerId);
  }
  const marker = projectedMarkers.querySelector('[data-id="'+markerDrag.hit.id+'"]');
  if (marker) {
    const p = markerPosition(event);
    marker.style.left = p.x*100+'%'; marker.style.top = p.y*100+'%';
  }
},true);
function finishMarkerDrag(event) {
  if (markerDrag?.id !== event.pointerId) return;
  event.stopPropagation();
  const {hit,active} = markerDrag; markerDrag = null;
  if (!active) return;
  suppressDragClick = true;
  if (event.type === 'pointercancel' || !hits.includes(hit)) return renderProjection();
  const actual = markerPosition(event);
  applyHitEdit(hit,'moved',actual); addCorrection(hit,actual);
}
document.addEventListener('pointerup',finishMarkerDrag,true);
document.addEventListener('pointercancel',finishMarkerDrag,true);
// Capture the placement before a tap reaches a marker, the projector exit, or a Play control.
document.addEventListener('click',event => {
  if (suppressDragClick) { suppressDragClick = false; event.stopPropagation(); event.preventDefault(); return; }
  if (event.target.closest('#calibrate,#fit-reset,#calib-prompt,#projector-missed')) return;
  if (!movingHit) return;
  event.stopPropagation();
  event.preventDefault();
  const hit = movingHit;
  const rect = $(presentation === 'projector' ? 'projected-markers' : 'markers').getBoundingClientRect();
  cancelMove();
  if (!hits.includes(hit) || !rect.width || !rect.height || event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom) return;
  const actual = {x:(event.clientX-rect.left)/rect.width,y:(event.clientY-rect.top)/rect.height};
  applyHitEdit(hit,'moved',actual); addCorrection(hit,actual);
},true);
function renderHits() {
  const newest = hits.at(-1);
  $('latest').textContent = newest ? 'Hit '+newest.id+' · '+hitMeasurement(newest) : 'Waiting for the first hit';
  renderSpeed($('latest-speed'),newest?.speed);
  drawMarkers($('markers'),hits);
  if (presentation === 'projector') renderProjection();
  $('hit-list').innerHTML = hits.length ? '<table><thead><tr><th>Hit</th><th>X (in)</th><th>Y (in)</th><th>Dist (in)</th></tr></thead><tbody>'+
    [...hits].reverse().map(h => (h.off ? '<tr class="off">' : '<tr>')+'<td>'+h.id+(h.moved ? ' *' : '')+'</td><td>'+signed(h.x)+'</td><td>'+signed(h.y)+'</td><td>'+h.distance.toFixed(1)+'</td></tr>').join('')+'</tbody></table>' : 'No hits yet';
}
function recordHit(cameraPoint, options = {}) {
  const raw = project(matrix,cameraPoint), point = applyCorrection(fit,raw,settings);
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
  if (presentation !== 'projector' && (point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1)) return;
  const measurement = inches(point,settings), score = scoreDistance(measurement.distance,settings);
  const trigger = options.trigger ?? 'hit', missed = trigger === 'missed';
  const speed = missed ? null : result.speed, track = missed ? [] : result.hitTrack;
  const record = freezeThrow(trigger,cameraPoint.time,{...cameraPoint,wall:measurement},track,speed);
  const hit = {point,raw:{x:raw.x,y:raw.y},camera:{x:cameraPoint.x,y:cameraPoint.y,time:cameraPoint.time},
    ...measurement,score,speed,id:++hitCount,at:Date.now()};
  lastImpact = cameraPoint; hits.push(hit);
  if (record) hit.throwId = record.id;
  if (native && record && !missed) {
    latestNativeThrow = {id:record.id};
    native.throwTrack(generation,record.id,record.anchor,result.firstSeen,JSON.stringify(result.hitTrack));
    updateLighting();
  }
  totalScore += score; totalDistance += measurement.distance;
  if (hits.length > 10) {
    const oldest = hits.shift();
    if (oldest === movingHit) cancelMove();
    if (oldest === editingHit && $('hit-edit').open) $('hit-edit').close();
  }
  if (!movingHit) $('move-hint').hidden = true;
  renderHits();
  if (presentation !== 'projector') {
    $('map').classList.remove('map-flash'); void $('map').offsetWidth; $('map').classList.add('map-flash');
  }
  if (!movingHit) announce($('latest').textContent+' · '+$('latest-speed').textContent);
  if (calibrating && !missed) promptFor(hit);
  return hit;
}

async function wake() {
  if ((!tracking() && presentation !== 'projector') || document.hidden || !navigator.wakeLock || lock) return;
  const epoch = ++lockEpoch;
  try {
    const handle = await navigator.wakeLock.request('screen');
    if (epoch !== lockEpoch) { await handle.release(); return; }
    lock = handle;
    handle.addEventListener('release',() => { if (lock === handle) lock = null; });
  } catch { /* Power saving and browser policy may deny the lock. */ }
}
function stopTracking() {
  generation++;
  if (nativeTracking) { nativeTracking = false; nativeTrack = []; native.tracking(generation,''); }
  for (const record of records) {
    if (record.collecting) { record.collecting = false; record.captureEnded = 'tracking stopped'; }
  }
  archiveOlderThrows();
  if ($('review').open) updateReviewList();
  ring = []; ringBytes = 0; fpsStart = null; measuredFps = null; lastCaptureTime = null;
  $('missed').disabled = $('projector-missed').disabled = true;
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
  if (video.readyState >= 2 && !stream.getVideoTracks()[0]?.muted && frameKey !== lastVideoTime) {
    lastVideoTime = frameKey;
    if (presentation === 'projector') {
      setFrameStatus(true);
      clearTimeout(frameTimeout);
      frameTimeout = setTimeout(() => setFrameStatus(false),1000);
    }
    const time = now;
    lastCaptureTime = time;
    const scale = Math.min(320/video.videoWidth,320/video.videoHeight,1);
    const width = Math.max(1,Math.round(video.videoWidth*scale)), height = Math.max(1,Math.round(video.videoHeight*scale));
    const message = {width,height,time,generation,displayChangedAt};
    try {
      if (typeof VideoFrame !== 'undefined' && typeof OffscreenCanvas !== 'undefined' && OffscreenCanvas.prototype.convertToBlob) {
        message.frame = new VideoFrame(video,{timestamp:Math.round(time*1000)});
        worker.postMessage(message,[message.frame]);
      } else {
        if (fallbackCanvas.width !== width || fallbackCanvas.height !== height) {
          fallbackCanvas.width = width; fallbackCanvas.height = height;
        }
        fallbackContext.drawImage(video,0,0,width,height);
        message.pixels = fallbackContext.getImageData(0,0,width,height).data;
        const jpeg = new Promise(resolve => fallbackCanvas.toBlob(resolve,'image/jpeg',.68));
        fallbackDelivery = Promise.all([fallbackDelivery,jpeg]).then(([,image]) => {
          if (message.generation === generation) worker.postMessage({...message,jpeg:image},[message.pixels.buffer]);
        }).catch(error => { if (message.generation === generation) trackingError(error.message); });
      }
    } catch (error) { trackingError(error.message); return; }
  }
  schedule();
}
function startTracking() {
  if (!isLive() || !matrix || view !== 'play' || tracking()) return;
  const projector = presentation === 'projector';
  // A covered video need not present frames to the compositor. Poll decoded frames while projecting.
  useVideoCallback = !projector && !!video.requestVideoFrameCallback;
  displayChangedAt = projector ? performance.now() : null;
  if (native) {
    nativeTracking = true; nativeTrack = [];
    native.tracking(generation,JSON.stringify({settings,corners,matrix,color,projector,
      camera:sessionCalibration.intrinsics,change:displayChangedAt}));
    wake(); return;
  }
  lastVideoTime = -1;
  fallbackDelivery = Promise.resolve();
  try {
    worker = new Worker(new URL('./vision.js',import.meta.url),{type:'module'});
    worker.onerror = () => trackingError('The vision worker could not run.');
    worker.onmessage = ({data}) => {
      if (data.generation !== generation || !worker) return;
      if (data.error) return trackingError(data.error);
      captureFrame(data);
      if (data.displayChangedAt !== displayChangedAt) return;
      result = data;
      // Keep the hit's whole track (approach, bounce and fall) for the debug view.
      if (data.hit) impactTrack = {hit:data.hit,points:data.hitTrack};
      else if (impactTrack && data.track.some(p => p.time === impactTrack.points[0]?.time)) impactTrack.points = data.track;
      if (data.hit) recordHit(data.hit);
      if (!projector && $('debug').checked) drawOverlay();
    };
    worker.postMessage({config:{settings,corners,color,projector,camera:sessionCalibration.intrinsics}});
    wake(); schedule();
  } catch (error) { trackingError(error.message); }
}
document.addEventListener('visibilitychange',() => {
  if (!document.hidden && tracking()) { stopTracking(); startTracking(); render(); }
  else if (!document.hidden && presentation === 'projector') wake();
});
window.addEventListener('pagehide',() => {
  if (calibrating) setCalibrating(false);
  requestId++; busy = false; disconnect(); render();
});

function toggleFoamDiameter() {
  const input = $('setting-foamDiameter');
  input.disabled = input.parentElement.hidden = $('ball-type').value !== 'foam';
}
$('ball-type').onchange = toggleFoamDiameter;
function toggleExposure() {
  $('setting-exposureUs').disabled = $('exposure-mode').value !== 'manual';
}
$('exposure-mode').onchange = toggleExposure;
function openSettings() {
  for (const key of Object.keys(fields)) {
    const input = $('setting-'+key);
    input.value = +(settings[key]*areaScale(key)).toFixed(6); input.setCustomValidity('');
  }
  $('ball-type').value = settings.ballType;
  toggleFoamDiameter();
  if (native) {
    $('exposure-mode').value = settings.manualExposure ? 'manual' : 'auto';
    toggleExposure();
  }
  $('settings').showModal();
  renderCameraDiagnostics();
}
$('open-settings').onclick = $('edit-size').onclick = openSettings;
$('close-settings').onclick = $('cancel-settings').onclick = () => $('settings').close();
$('settings-form').oninput = () => {
  for (const key of ['maxArea','maxElongation']) $('setting-'+key).setCustomValidity('');
};
$('settings-form').onsubmit = event => {
  event.preventDefault();
  const next = {ballType:$('ball-type').value};
  for (const key of Object.keys(fields)) {
    const input = $('setting-'+key);
    next[key] = input.disabled ? settings[key] : input.valueAsNumber/areaScale(key);
  }
  for (const [min,max] of [['minArea','maxArea'],['minElongation','maxElongation']]) {
    if (next[max] < next[min]) {
      const input = $('setting-'+max); input.setCustomValidity('Enter a maximum at least as large as the minimum.');
      input.reportValidity(); return;
    }
  }
  const resume = tracking();
  stopTracking();
  if (settings.width !== next.width || settings.height !== next.height) clearHits();
  if (native) next.manualExposure = $('exposure-mode').value === 'manual';
  Object.assign(settings,next); write('settings',settings);
  native?.exposure(exposureRequest());
  if (isLive() && matrix && sessionCalibration) sessionCalibration = refreshCalibration(sessionCalibration);
  refit();
  $('settings').close(); if (resume) startTracking();
  render(); announce('Settings saved.');
};
// Camera timestamps are monotonic milliseconds. Review and export use the same original frame indices.
const records = [], archived = [];
const sessionStarted = new Date().toISOString();
let ring = [], ringBytes = 0, throwNumber = 0;
let fpsStart = null, frameCount = 0, measuredFps = null;
function captureFrame(data) {
  const {time,width,height,jpeg,candidates,ball} = data;
  const frame = native ? {time,width,height,nativeId:data.id,ball} : {time,width,height,jpeg,candidates,ball};
  frame.bytes = native ? 512 : jpeg.size + 512 + candidates.length*448;
  ring.push(frame); ringBytes += frame.bytes;
  while (ring.length && (time-ring[0].time > (native ? 2000 : 3000) || ringBytes > 30_000_000)) ringBytes -= ring.shift().bytes;
  let reviewChanged = false;
  for (const record of records) {
    if (!record.collecting) continue;
    if (time >= record.anchor-1500 && time <= record.anchor+1000) {
      record.frames.push(frame);
      if (record.pick && !record.camera.throwFps && data.track.some(p => p.time === record.track.at(-1)?.time)) {
        for (const p of data.track) if (p.time > record.track.at(-1).time) record.track.push(p);
      } else if (!record.pick && ball) record.track.push({x:ball.x,y:ball.y,time,position3D:ball.position3D});
    }
    if (time >= record.anchor+1000) {
      record.collecting = false;
      reviewChanged = true;
    }
  }
  $('missed').disabled = $('projector-missed').disabled = !ring.length;
  const received = performance.now();
  if (fpsStart === null) { fpsStart = received; frameCount = 0; }
  else {
    frameCount++;
    if (received-fpsStart >= 1000) {
      measuredFps = 1000*frameCount/(received-fpsStart); fpsStart = received; frameCount = 0;
    }
  }
  archiveOlderThrows();
  if (reviewChanged && $('review').open) updateReviewList();
}
function freezeThrow(trigger,anchor,pick = null,track = [],speed = null) {
  const frames = ring.filter(f => f.time >= anchor-1500 && f.time <= anchor+1000);
  if (!frames.length && trigger !== 'missed') return;
  const camera = stream?.getVideoTracks()[0];
  if (native) native.pin(generation,anchor);
  const record = {id:++throwNumber,trigger,anchor,pick,speed,track:track.slice(),frames,
    collecting:ring.at(-1)?.time < anchor+1000,label:trigger === 'missed' ? {kind:'missed'} : null,
    calibration:{matrix:[...matrix],corners:corners.map(p => ({...p})),aspect:savedAspect,fill,intrinsics:sessionCalibration.intrinsics},
    settings:{...settings,color,sampleRGB,projector:presentation === 'projector'},
    camera:native ? {...nativeInfo,...nativeStats,measuredFps:nativeStats?.measured} : {label:camera.label,...camera.getSettings(),measuredFps}};
  if (!pick) record.track = frames.filter(f => f.ball).map(f => ({x:f.ball.x,y:f.ball.y,time:f.time,position3D:f.ball.position3D}));
  records.push(record);
  archiveOlderThrows();
  if ($('review').open) updateReviewList();
  return record;
}
function archiveOlderThrows() {
  while (records.length > 20 && !records[0].collecting) {
    // Release the older review object graph. Browser-managed blobs retain its export data.
    const old = records.shift();
    if (native) { archived.push(old); continue; }
    const {frames,...metadata} = old;
    const images = [], offsets = [];
    let offset = 0;
    for (const frame of frames) {
      offsets.push(offset); images.push(frame.jpeg); offset += frame.jpeg.size;
    }
    archived.push({metadata:new Blob([JSON.stringify({...metadata,frames:frames.map(frameMetadata)})]),
      images:new Blob(images),offsets});
  }
}
function showRewindFrame(index) {
  const frame = rewindFrames[index], image = $('rewind-image');
  $('rewind-index').value = index;
  $('rewind-prev').disabled = !frame || index === 0;
  $('rewind-next').disabled = !frame || index === rewindFrames.length-1;
  if (!frame) {
    image.removeAttribute('src'); $('rewind-info').textContent = 'No frames since the last throw.'; return;
  }
  image.src = './rewind?id='+frame.id;
  $('rewind-info').textContent = ((frame.time-rewindFrames.at(-1).time)/1000).toFixed(1)+' s';
}
function openRewind() {
  if ($('rewind').open || !matrix) return;
  finishRewind(); cancelMove();
  confirmPending('next');
  native.rewindHold(true);
  try {
    rewindFrames = JSON.parse(native.rewindFrames(hits.at(-1)?.camera.time ?? -Infinity));
    rewindTapped = false;
    const last = Math.max(0,rewindFrames.length-1);
    $('rewind-index').max = last; $('rewind-index').disabled = !last;
    showRewindFrame(last); $('rewind').showModal();
    native.speak('Missed. Tap the ball on the phone.');
  } catch {
    rewindFrames = null; native.rewindHold(false); announce('Could not open rewind.');
  }
}
$('rewind-index').oninput = event => showRewindFrame(Number(event.target.value));
$('rewind-prev').onclick = () => showRewindFrame(Number($('rewind-index').value)-1);
$('rewind-next').onclick = () => showRewindFrame(Number($('rewind-index').value)+1);
$('rewind-image').onclick = event => {
  const image = event.currentTarget, frame = rewindFrames[Number($('rewind-index').value)];
  if (!frame || !image.complete || !image.naturalWidth || !matrix) return;
  const rect = image.getBoundingClientRect();
  const tapped = {x:(event.clientX-rect.left)/rect.width,y:(event.clientY-rect.top)/rect.height,time:frame.time};
  const hit = recordHit(tapped,{trigger:'missed'});
  logCalibration('missed',{hit,frame:{id:frame.id,time:frame.time},tapped},{from:frame.time-600,to:frame.time+300,source:'rewind'});
  rewindTapped = true; $('rewind').close();
};
$('rewind-close').onclick = () => $('rewind').close();
function finishRewind() {
  if (!rewindFrames || $('rewind').open) return;
  if (!rewindTapped) logCalibration('missed',{action:'cancel',tapped:null});
  native.rewindHold(false); rewindFrames = null;
  markDisplayChange();
}
$('rewind').onclose = finishRewind;
function missedThrow() {
  if (calibrating && native.rewindFrames) return openRewind();
  if (!tracking() || !ring.length || !matrix) return;
  freezeThrow('missed',lastCaptureTime ?? ring.at(-1).time);
  announce('Missed throw recorded. Open Review throws to mark the impact.');
}
$('missed').onclick = missedThrow;
// Handle this button before the projector's tap-to-exit handler.
$('projector-missed').onclick = event => { event.stopPropagation(); missedThrow(); };

function updateLighting() {
  $('native-status').hidden = !nativeInfo;
  if ($('lighting').hidden && !nativeInfo) return;
  const fps = stream?.getVideoTracks()[0]?.getSettings().frameRate;
  $('fps').textContent = 'Camera '+(fps ? fps.toFixed(1) : '—')+' fps · Processed '+(measuredFps?.toFixed(1) ?? '—')+' fps';
  let light = nativeStats?.light ?? null, contrast = nativeStats?.contrast ?? null;
  if (nativeInfo) {
    const s = nativeStats;
    const exposure = s?.exposureUs ? (s.exposureUs/1000).toFixed(2)+' ms' : '—';
    const live = s?.measured > 0 ? Math.round(s.measured)+' fps live' : 'Measuring live fps…';
    const speed = latestNativeThrow?.fps >= 200 ? ' · 240 fps throw ('+Math.round(latestNativeThrow.fps)+' measured)' : '';
    $('fps').textContent = live+speed+' · Exposure '+exposure+
      (s?.manual ? ' (manual)' : ' (auto)')+' · ISO '+(s?.iso ?? '—');
    $('native-status').textContent = $('fps').textContent;
  }
  const calibrated = validQuad(corners);
  if (!native && isLive() && video.readyState >= 2) {
    const w = 48, h = Math.max(1,Math.round(w/aspect()));
    sampleCanvas.width = w; sampleCanvas.height = h;
    sampleContext.drawImage(video,0,0,w,h);
    const pixels = sampleContext.getImageData(0,0,w,h).data;
    const map = calibrated ? homography(corners) : null;
    let count = 0, brightnessTotal = 0, difference = 0;
    for (let i = 0; i < w*h; i++) {
      if (map) {
        const p = project(map,{x:(i%w+.5)/w,y:(Math.floor(i/w)+.5)/h});
        if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) continue;
      }
      const r = pixels[i*4], g = pixels[i*4+1], b = pixels[i*4+2];
      brightnessTotal += .2126*r + .7152*g + .0722*b;
      if (sampleRGB) difference += Math.max(Math.abs(r-sampleRGB[0]),Math.abs(g-sampleRGB[1]),Math.abs(b-sampleRGB[2]));
      count++;
    }
    if (count) {
      light = Math.round(brightnessTotal/count/2.55);
      if (sampleRGB) contrast = Math.round(difference/count/2.55);
    }
  }
  for (const [id,value] of [['brightness',light],['contrast',contrast]]) {
    $(id).value = value ?? 0; $(id+'-value').textContent = value === null ? '—' : value+'%';
  }
  $('light-hint').textContent = light === null ? 'Enable the camera to check lighting.' :
    !calibrated ? 'Showing the whole frame. Set four corners to measure the target.' :
    contrast === null ? 'Pick the ball color in Camera to measure contrast.' :
    contrast < 20 || Math.max(...sampleRGB) < 65 ? 'More light on the ball' : 'OK';
}
setInterval(() => { if (!document.hidden && presentation !== 'projector') updateLighting(); },500);

let reviewing = null, frameIndex = 0, correcting = false, imageURL = null;
function closestFrame(record,time) {
  return record.frames.reduce((best,f,i,frames) =>
    Math.abs(f.time-time) < Math.abs(frames[best].time-time) ? i : best,0);
}
function updateReviewList() {
  $('throw-select').replaceChildren(...records.slice().reverse().map(r =>
    new Option('Throw '+r.id+' · '+(r.trigger === 'hit' ? 'Detected' : 'Missed')+(r.collecting ? ' · Recording' : ''),r.id)));
  if (!records.includes(reviewing)) selectThrow(records.at(-1));
  else { $('throw-select').value = reviewing.id; drawReview(); }
}
function selectThrow(record) {
  reviewing = record; correcting = false;
  if (record) {
    $('throw-select').value = record.id;
    frameIndex = record.label?.frameIndex ?? closestFrame(record,record.anchor);
  }
  drawReview();
}
function releaseReviewImage() {
  if (imageURL) URL.revokeObjectURL(imageURL);
  imageURL = null;
}
function drawReview() {
  const r = reviewing;
  const hasFrames = !!r?.frames.length;
  $('review-empty').hidden = hasFrames; $('review-content').hidden = !hasFrames;
  $('export-throws').disabled = (!r && !edits.size) || records.some(record => record.collecting) || exporting;
  if (!hasFrames) return;
  const f = r.frames[frameIndex], img = $('review-image'), canvas = $('review-overlay');
  releaseReviewImage();
  img.width = f.width; img.height = f.height;
  if (native) {
    const path = './frame?id='+f.nativeId;
    if (img.getAttribute('src') !== path) img.src = path;
    if (!f.candidates && !f.loading) {
      f.loading = true;
      readCandidates(f).then(() => { if (reviewing?.frames[frameIndex] === f && $('review').open) drawReview(); })
        .catch(error => { $('export-status').textContent = error.message; })
        .finally(() => { delete f.loading; });
    }
  } else img.src = imageURL = URL.createObjectURL(f.jpeg);
  // Draw at display resolution so rejection labels remain legible on a phone.
  canvas.width = Math.max(f.width,canvas.clientWidth || f.width);
  canvas.height = Math.round(canvas.width*f.height/f.width);
  const ctx = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
  ctx.lineWidth = 2; ctx.font = '12px sans-serif';
  for (const c of f.candidates ?? []) {
    const [x,y,bw,bh] = c.box;
    ctx.strokeStyle = c.accepted ? '#69ff72' : '#acacac'; ctx.strokeRect(x*w,y*h,bw*w,bh*h);
    if (c.reason) {
      const lx = Math.max(0,Math.min(x*w,w-ctx.measureText(c.reason).width-3)), ly = Math.max(13,y*h);
      ctx.fillStyle = '#161616'; ctx.fillRect(lx,ly-12,ctx.measureText(c.reason).width+3,14);
      ctx.fillStyle = '#ddd'; ctx.fillText(c.reason,lx+1,ly);
    }
  }
  ctx.strokeStyle = '#87c9ff'; ctx.beginPath();
  r.track.forEach((p,i) => {
    if (!i || p.time-r.track[i-1].time > 150) ctx.moveTo(p.x*w,p.y*h);
    else ctx.lineTo(p.x*w,p.y*h);
  });
  ctx.stroke();
  for (const p of r.track) { ctx.fillStyle = '#87c9ff'; ctx.fillRect(p.x*w-2,p.y*h-2,4,4); }
  for (const [p,color] of [[r.pick,'#ffa64d'],[r.label?.point,'#ff82d4']]) {
    if (p) { ctx.strokeStyle = color; ctx.beginPath(); ctx.arc(p.x*w,p.y*h,8,0,2*Math.PI); ctx.stroke(); }
  }
  $('frame-index').max = r.frames.length-1; $('frame-index').value = frameIndex;
  $('prev-frame').disabled = frameIndex === 0; $('next-frame').disabled = frameIndex === r.frames.length-1;
  $('frame-info').textContent = 'Frame '+(frameIndex+1)+' / '+r.frames.length+' · '+Math.round(f.time-r.anchor)+' ms from '+(r.pick ? 'pick' : 'missed tap');
  $('correct').setAttribute('aria-pressed',String(correcting));
  $('snap-option').hidden = !correcting;
  $('label-false').disabled = !r.pick; $('label-miss').disabled = !!r.pick;
  const label = r.label;
  $('label-info').textContent = correcting ? 'Tap the impact on this frame, or enable track selection and tap a blue point.' :
    label?.point ? 'Frame '+(label.frameIndex+1)+' · X '+label.wall.x.toFixed(1)+' in · Y '+label.wall.y.toFixed(1)+' in · '+
      (label.errorInches === null ? 'No app pick' : 'Error '+label.errorInches.toFixed(1)+' in') :
    label?.kind === 'false' ? 'Marked as a false hit.' : label?.kind === 'missed' ? 'Missed hit. Select Correct impact to place it.' : '';
}
$('review-open').onclick = () => {
  $('export-status').textContent = ''; $('review').showModal(); reviewing = null; updateReviewList();
};
$('review-close').onclick = () => $('review').close();
$('review').onclose = () => { releaseReviewImage(); clearExport(); };
$('throw-select').onchange = () => selectThrow(records.find(r => r.id === Number($('throw-select').value)));
$('frame-index').oninput = event => { frameIndex = event.target.valueAsNumber; drawReview(); };
$('prev-frame').onclick = () => { frameIndex--; drawReview(); };
$('next-frame').onclick = () => { frameIndex++; drawReview(); };
$('correct').onclick = () => { correcting = !correcting; drawReview(); };
$('label-false').onclick = () => { reviewing.label = {kind:'false'}; correcting = false; drawReview(); };
$('label-miss').onclick = () => { reviewing.label = {kind:'missed'}; correcting = true; drawReview(); };
$('review-overlay').onclick = event => {
  if (!correcting) return;
  const rect = event.currentTarget.getBoundingClientRect(), r = reviewing;
  let point = {x:(event.clientX-rect.left)/rect.width,y:(event.clientY-rect.top)/rect.height};
  let near = 16, snap = null;
  for (const p of $('snap-track').checked ? r.track : []) {
    const distance = Math.hypot((p.x-point.x)*rect.width,(p.y-point.y)*rect.height);
    if (distance < near && p.time >= r.frames[0].time && p.time <= r.frames.at(-1).time) { near = distance; snap = p; }
  }
  if ($('snap-track').checked && !snap) return;
  if (snap) { frameIndex = closestFrame(r,snap.time); point = {x:snap.x,y:snap.y}; }
  const f = r.frames[frameIndex], wall = inches(project(r.calibration.matrix,point),r.settings);
  r.label = {kind:r.pick ? 'corrected' : 'missed',frameIndex,time:f.time,point,image:{x:point.x*f.width,y:point.y*f.height},wall,
    errorInches:r.pick ? Math.hypot(wall.x-r.pick.wall.x,wall.y-r.pick.wall.y) : null};
  correcting = false; drawReview();
};

async function nativeResource(path,id) {
  const response = await fetch('./'+path+'?id='+id);
  if (!response.ok) throw new Error('Recorded frame '+id+' is unavailable.');
  return response;
}
async function readCandidates(frame) {
  frame.candidates = await (await nativeResource('candidates',frame.nativeId)).json();
}
function frameMetadata({jpeg,bytes,nativeId,loading,...frame}) { return frame; }

// ZIP32, method 0 (stored). All names generated below are ASCII.
const crcTable = Uint32Array.from({length:256},(_,i) => {
  let crc = i;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});
const zipCost = (name,size) => 76+2*name.length+size;
async function storeZip(entries,date) {
  const parts = [], directory = [];
  let offset = 0, centralSize = 0;
  const dosTime = (date.getHours()<<11) | (date.getMinutes()<<5) | (date.getSeconds()>>1);
  const dosDate = ((date.getFullYear()-1980)<<9) | ((date.getMonth()+1)<<5) | date.getDate();
  for (const {name,blob} of entries) {
    const filename = new TextEncoder().encode(name);
    let crc = 0xffffffff;
    for (const byte of new Uint8Array(await blob.arrayBuffer())) crc = crcTable[(crc^byte)&255] ^ (crc>>>8);
    crc = (crc^0xffffffff)>>>0;
    const local = new Uint8Array(30), central = new Uint8Array(46);
    const lh = new DataView(local.buffer), ch = new DataView(central.buffer);
    lh.setUint32(0,0x04034b50,true); ch.setUint32(0,0x02014b50,true); ch.setUint16(4,20,true);
    for (const [header,start] of [[lh,4],[ch,6]]) {
      header.setUint16(start,20,true); header.setUint16(start+6,dosTime,true);
      header.setUint16(start+8,dosDate,true); header.setUint32(start+10,crc,true);
      header.setUint32(start+14,blob.size,true); header.setUint32(start+18,blob.size,true);
      header.setUint16(start+22,filename.length,true);
    }
    ch.setUint32(42,offset,true);
    parts.push(local,filename,blob); directory.push(central,filename);
    offset += local.length+filename.length+blob.size; centralSize += central.length+filename.length;
  }
  const end = new Uint8Array(22), footer = new DataView(end.buffer);
  footer.setUint32(0,0x06054b50,true); footer.setUint16(8,entries.length,true);
  footer.setUint16(10,entries.length,true); footer.setUint32(12,centralSize,true); footer.setUint32(16,offset,true);
  return new Blob([...parts,...directory,end],{type:'application/zip'});
}
const jsonBlob = data => new Blob([JSON.stringify(data)],{type:'application/json'});
async function exportSession() {
  const date = new Date(), archive = archived.slice();
  // Snapshot labels, settings and frame membership before yielding to the live camera.
  const saved = records.map(r => ({...r,frames:r.frames.slice(),track:r.track.slice()}));
  const screenCorrections = [...edits.values()], diagnosis = correctionDiagnosis();
  for (const old of archive) {
    if (native) { saved.push(old); continue; }
    const r = JSON.parse(await old.metadata.text());
    r.frames.forEach((f,i) => { f.jpeg = old.images.slice(old.offsets[i],old.offsets[i+1] ?? old.images.size,'image/jpeg'); });
    saved.push(r);
  }
  saved.sort((a,b) => a.id-b.id);
  const manifest = {version:'0.4',sessionStarted,exportedAt:date.toISOString(),timeOrigin:performance.timeOrigin,
    device:{userAgent:navigator.userAgent,platform:navigator.platform,screen:{width:screen.width,height:screen.height}},
    screenCorrections, diagnosis,
    coordinates:'Camera points and boxes are normalized from top left. Label image coordinates use frame pixels. Wall inches are relative to center, Y up. position3D is in inches from the camera, X right, Y down, Z forward. Frame and track times are milliseconds. Screen corrections use normalized target points from top left.',
    throws:saved.map(r => 'throw-'+r.id+'/record.json')};
  const entries = [{name:'session.json',blob:jsonBlob(manifest)}], descriptions = [], images = [];
  let total = 22+zipCost(entries[0].name,entries[0].blob.size);
  for (const {frames,collecting,...record} of saved) {
    const corrected = record.label?.time ?? record.anchor;
    const nearest = closestFrame({frames},record.anchor);
    const description = {...record,frames:[]}, dir = 'throw-'+record.id+'/';
    if (record.pick && frames[nearest]) {
      description.pick = {...record.pick,frameIndex:nearest,image:{x:record.pick.x*frames[nearest].width,y:record.pick.y*frames[nearest].height}};
    }
    for (const [i,frame] of frames.entries()) {
      if (native && !frame.candidates) await readCandidates(frame);
      const blob = native ? await (await nativeResource('frame',frame.nativeId)).blob() : frame.jpeg;
      const image = dir+'frame-'+i+'.jpg', meta = {...frameMetadata(frame),frameIndex:i,image};
      description.frames.push(meta);
      images.push({name:image,blob,meta,protected:i === nearest || i === record.label?.frameIndex,
        distance:Math.min(Math.abs(frame.time-record.anchor),Math.abs(frame.time-corrected))});
      total += zipCost(image,blob.size);
    }
    const name = dir+'record.json', size = jsonBlob(description).size;
    descriptions.push({name,description}); total += zipCost(name,size);
  }
  const limit = 50_000_000;
  // Drop JPEGs farthest from either impact first. Preserve all candidate metadata whenever it fits.
  images.sort((a,b) => Number(a.protected)-Number(b.protected) || b.distance-a.distance);
  let count = images.length+descriptions.length+1;
  for (const image of images) {
    if (total <= limit && count <= 65535) break;
    if (image.protected) break;
    image.meta.image = null;
    total -= zipCost(image.name,image.blob.size)+image.name.length-2;
    count--;
  }
  if (total > limit) {
    for (const image of images) {
      if (image.protected || total <= limit) break;
      if (!image.meta.candidates.length) continue;
      const bytes = jsonBlob(image.meta.candidates).size;
      image.meta.candidates = null;
      total -= bytes-4;
    }
  }
  for (const {name,description} of descriptions) entries.push({name,blob:jsonBlob(description)});
  for (const {name,blob,meta} of images) if (meta.image) entries.push({name,blob});
  if (entries.length > 65535 || entries.reduce((n,e) => n+zipCost(e.name,e.blob.size),22) > limit)
    throw new Error('The session’s impact frames and timing data exceed the ZIP limit.');
  const zip = await storeZip(entries,date);
  const two = n => String(n).padStart(2,'0');
  const stamp = date.getFullYear()+two(date.getMonth()+1)+two(date.getDate())+'-'+two(date.getHours())+two(date.getMinutes());
  return new File([zip],'football-sim-throws-'+stamp+'.zip',{type:'application/zip'});
}
let exporting = false, prepared = null;
function clearExport() {
  const link = $('save-zip');
  if (prepared) URL.revokeObjectURL(link.href);
  prepared = null; link.removeAttribute('href'); link.hidden = $('share-ready').hidden = true;
}
async function shareExport() {
  if (!prepared) return;
  try { await navigator.share({files:[prepared],title:'Football simulator throws'}); }
  catch (error) { if (error.name !== 'AbortError') $('save-zip').click(); }
}
$('share-ready').onclick = shareExport;
$('export-throws').onclick = async () => {
  clearExport(); exporting = true; $('export-throws').disabled = true;
  $('export-status').textContent = 'Preparing session ZIP…';
  try {
    const file = await exportSession();
    if (!$('review').open) return;
    if (native) {
      if (!native.beginZip(file.name)) throw new Error('Could not open Downloads.');
      try {
        for (let offset = 0; offset < file.size; offset += 32768) {
          const chunk = new Uint8Array(await file.slice(offset,offset+32768).arrayBuffer());
          if (!native.writeZip(btoa(String.fromCharCode(...chunk)))) throw new Error('Could not write ZIP.');
        }
        if (!native.endZip(true)) throw new Error('Could not finish ZIP.');
      } catch (error) { native.endZip(false); throw error; }
      $('export-status').textContent = 'Saved to Downloads · '+file.name;
      return;
    }
    prepared = file;
    const link = $('save-zip');
    link.href = URL.createObjectURL(file); link.download = file.name; link.hidden = false;
    $('export-status').textContent = file.name+' · '+(file.size/1e6).toFixed(1)+' MB';
    if (navigator.share && navigator.canShare?.({files:[file]})) {
      $('share-ready').hidden = false;
      if (navigator.userActivation?.isActive !== false) await shareExport();
    } else link.click();
  } catch (error) { $('export-status').textContent = 'Export failed. '+error.message; }
  finally { exporting = false; if ($('review').open) drawReview(); }
};
renderHits(); render();
if (new URLSearchParams(location.search).get('mode') === 'projector') enterProjector(false);
