import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { flickerThrow, roundThrow, visionVectors } from './native-vectors.mjs';
import { defaults, homography, project, validQuad, inches, components, createDetector, createTracker, createFrameAnalyzer, scoreDistance, hue,
  analysisToDisplay, calibrateCamera, calibrationFits, estimateSpeed, frameAspectMismatch } from '../vision.js';

const square = [{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}];
const close = (a,b) => assert.ok(Math.abs(a-b) < 1e-8, 'Expected '+a+' ≈ '+b);

test('saved calibration fits the selected fill and full-screen aspect', () => {
  const cover = {fill:'screen',screenAspect:2.34,projector:true};
  assert.equal(calibrationFits({},{...cover,projector:false}),true);
  assert.equal(calibrationFits({},cover),false);
  assert.equal(calibrationFits({fill:'16:9'},cover),false);
  const saved = {fill:'screen',screenAspect:2.333};
  assert.equal(calibrationFits(saved,cover),true);
  assert.equal(calibrationFits(saved,{...cover,screenAspect:1.11}),false);
  assert.equal(calibrationFits({fill:'screen'},cover),false);
  assert.equal(calibrationFits({fill:'4:3'},{...cover,fill:'4:3'}),true);
});

test('measured frame dimensions match the projected box within five percent', () => {
  const wide = {width:80,height:45};
  assert.equal(frameAspectMismatch(wide,16/9),false);
  assert.equal(frameAspectMismatch(wide,2.333),true);
  assert.equal(frameAspectMismatch(defaults,4/3),true);
});

test('normalized analysis points follow the displayed feed across aspect and orientation changes', () => {
  // (168, 31.5) in the 224 × 126 analysis frame, already normalized by the tracker.
  const point = {x:168/224,y:31.5/126};
  for (const [width,height,x,y] of [
    [640,360,480,90], [360,640,270,160],
    [800,600,600,150], [600,800,450,200]
  ]) {
    assert.deepEqual(analysisToDisplay(point,width,height),{x,y});
    assert.deepEqual(analysisToDisplay({x:1,y:1},width,height),{x:width,y:height});
  }
});

test('one tilted metric rectangle recovers focal length and the wall plane', () => {
  const f = 890, width = 1280, height = 720;
  for (const [yaw,pitch] of [[.4,.25],[.4,0],[0,-.3],[0,0]]) {
    // Independently rotate a physical wall about X, then Y, and translate it in front of the lens.
    const wall = square.map(p => {
      const x = (p.x-.5)*defaults.width, y = (p.y-.5)*defaults.height;
      return {x:x*Math.cos(yaw)+y*Math.sin(pitch)*Math.sin(yaw)+6,y:y*Math.cos(pitch)-3,
        z:150-x*Math.sin(yaw)+y*Math.sin(pitch)*Math.cos(yaw)};
    });
    const corners = wall.map(p => ({x:.5+f*p.x/(p.z*width),y:.5+f*p.y/(p.z*height)}));
    const camera = calibrateCamera(corners,defaults,width,height);
    if (!yaw && !pitch) { assert.equal(camera,null); continue; }
    assert.ok(Math.abs(camera.focalPx/f-1) < .03);
    const {normal,offset} = camera.wallPlane;
    assert.ok(offset > 0);
    for (const p of wall) close(normal.x*p.x+normal.y*p.y+normal.z*p.z,offset);
  }
});

test('synthetic round and streaked balls recover XYZ at the downsampled frame scale', () => {
  const w = 240, h = 180, camera = {focalPx:800,imageWidth:w*4,imageHeight:h*4};
  for (const [ballType,diameter] of [['football',6.7],['baseball',2.9],['softball',3.8],['foam',4.3]]) {
    const detect = createDetector(w,h,square,{...defaults,ballType,foamDiameter:4.3},null,false,camera);
    const frame = new Uint8ClampedArray(w*h*4);
    detect(frame);
    const streak = ballType === 'football', depth = 80;
    const minor = (camera.focalPx/4)*diameter/depth, major = minor*(streak ? 3 : 1);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const a = (x-150+y-65)/Math.SQRT2, b = (y-65-x+150)/Math.SQRT2;
      if ((2*a/major)**2+(2*b/minor)**2 <= 1) frame.fill(240,4*(y*w+x),4*(y*w+x+1));
    }
    const candidates = [], ball = detect(frame,{x:.4,y:.2},false,candidates);
    if (streak) assert.notEqual(ball.x,ball.centroid.x);
    assert.deepEqual(candidates[0].position3D,ball.position3D);
    const p = ball.position3D;
    assert.ok(Math.abs(p.z/depth-1) < .06);
    close(p.x/p.z,(150.5-w/2)/200); close(p.y/p.z,(65.5-h/2)/200);
  }
});

test('3D fit recovers a known mph from irregular incoming frames and excludes impact and bounce', () => {
  const camera = {wallPlane:{normal:{x:0,y:0,z:1},offset:150}};
  const mph = 45, step = mph*63360/3600000;
  const impactTime = 102/(.8*step);
  const track = [0,15,49,78,impactTime,impactTime+30].map(time => ({time,position3D:{x:.36*step*time,y:.48*step*time,z:48+.8*step*time}}));
  for (const p of track.slice(4)) p.position3D.z = -200;
  const speed = estimateSpeed(track,impactTime,camera,8.5);
  assert.equal(speed.incomingFrames,4);
  assert.equal(speed.method,'3D track');
  assert.equal(speed.confidence,'good');
  assert.ok(Math.abs(speed.mph/mph-1) < .05);
  close(speed.relativeResidual,0);
  close(speed.flightLowerBoundMph,.8*mph);
});

test('flight lower bound requires the start of the lane and takes precedence over a noisy fit', () => {
  const camera = {wallPlane:{normal:{x:.6,y:0,z:.8},offset:150}};
  const track = [60,90,65,110].map((z,i) => ({time:i*25,position3D:{x:0,y:0,z}}));
  for (const points of [track,track.slice(0,2)]) {
    const speed = estimateSpeed(points,125,camera,8.5);
    assert.equal(speed.method,'time of flight');
    assert.equal(speed.confidence,'rough');
    close(speed.mph,8.5*12/125*3600000/63360);
    assert.equal(speed.trackMph === null,points.length === 2);
  }
  assert.equal(estimateSpeed(track.slice(1,3),125,camera,8.5).mph,null);
  assert.equal(estimateSpeed(track,125,camera,8.5,-25).flightLowerBoundMph,null);
});

test('fewer than two frames strictly before impact need more fps even with a long bounce track', () => {
  for (const impact of [0,20]) {
    const track = [0,20,40,60].map(time => ({time,position3D:{x:time,y:0,z:100}}));
    const speed = estimateSpeed(track,impact,null,8.5);
    assert.equal(speed.mph,null);
    assert.equal(speed.confidence,'none');
    assert.equal(speed.reason,'need more fps');
  }
});

test('frame analyzer attaches the fitted speed and timestamped 3D track to the detected hit', () => {
  const {w,h,config,frames} = roundThrow();
  const analyze = createFrameAnalyzer(w,h,config);
  const hits = frames.map(({rgba,time}) => analyze(rgba,time)).filter(result => result.hit);
  assert.equal(hits.length,1);
  const [hit] = hits;
  close(hit.hit.x,80.5/w);
  assert.equal(hit.hit.time,120);
  assert.equal(hit.hitTrack.length,6);
  assert.equal(hit.speed.incomingFrames,3);
  assert.equal(hit.speed.confidence,'good');
  const [first,second] = hit.hitTrack;
  close(hit.speed.mph,(second.position3D.x-first.position3D.x)/(second.time-first.time)*3600000/63360);
});

test('the projected TV home screen produces no hits', () => {
  // Dec 15 screen recording: TV home screen projected, nobody throwing. Distinct frames only,
  // in 5-bit colour, minus the stretches where the recorder's pen was being drawn.
  checkHitlessReplay('false-hits-1215.bin',[[78,11],[175,23],[179,71],[78,74]]);
});

test('the 7:10 PM projector flicker recording produces no hits', () => {
  // Dec 15 7:10 PM recording, 240 fps camera on a projected TV home screen, nobody throwing. Distinct frames only
  // (the screen recording holds about 33 per second), 4-bit colour, 1.5-4 s and 17.5-25 s.
  checkHitlessReplay('flicker-1216.bin',[[54,1],[165,4],[169,73],[54,74]]);
});

function checkHitlessReplay(file, pixelCorners) {
  const data = inflateRawSync(readFileSync(new URL('./fixtures/'+file,import.meta.url)));
  const newline = data.indexOf(10);
  const {width,height,segments} = JSON.parse(data.toString('utf8',0,newline));
  const corners = pixelCorners.map(([x,y]) => ({x:(x+.5)/width,y:(y+.5)/height}));
  let offset = newline+1, hits = 0;
  for (const {times} of segments) {
    const analyze = createFrameAnalyzer(width,height,{settings:defaults,corners,color:null,projector:false,camera:null});
    const rgba = new Uint8Array(width*height*4);
    for (const time of times) {
      for (let i = 0; i < rgba.length; i += 4) {
        // Uint8Array addition reconstructs each channel modulo 256.
        rgba[i] += data[offset++];
        rgba[i+1] += data[offset++];
        rgba[i+2] += data[offset++];
        rgba[i+3] = 255;
      }
      if (analyze(rgba,time).hit) hits++;
    }
  }
  assert.equal(offset,data.length);
  assert.equal(hits,0);
}

// A 240 fps camera on a projector: saturated tiles whose red/green and blue swing in opposite directions
// as colour fields roll down the frame, plus sensor noise. Optionally one straight throw that bounces back.
function projectorFlicker(seconds, throwIt = false) {
  const W = 224, H = 126, P = 4.02, R = 40, A = 0.25;
  const corners = [[54,1],[165,4],[169,73],[54,74]].map(([x,y]) => ({x:(x+.5)/W,y:(y+.5)/H}));
  const base = new Uint8ClampedArray(W*H*4), lit = new Uint8Array(W*H);
  for (let i = 0; i < W*H; i++) base.set([205,200,190,255],4*i);
  for (const [x0,y0,w,h,c] of [[70,20,16,12,[40,90,230]],[110,40,16,12,[240,200,30]],[140,24,12,10,[30,180,220]]]) {
    for (let y = y0; y < y0+h; y++) for (let x = x0; x < x0+w; x++) { base.set(c,4*(y*W+x)); lit[y*W+x] = 1; }
  }
  const analyze = createFrameAnalyzer(W,H,{settings:defaults,corners,color:null,projector:false,camera:null});
  let seed = 7; const noise = () => { seed = (seed*1103515245+12345) & 0x7fffffff; return (seed/0x7fffffff-.5)*6; };
  const hits = [];
  for (let f = 0; f < Math.round(seconds*240); f++) {
    const rgba = new Uint8ClampedArray(base);
    for (let y = 0; y < H; y++) {
      const swing = A*Math.cos(2*Math.PI*(f/P + y/R));
      for (let x = 0; x < W; x++) {
        const i = y*W+x, s = 4*i;
        if (lit[i]) { rgba[s] = base[s]*(1+swing); rgba[s+1] = base[s+1]*(1+swing); rgba[s+2] = base[s+2]*(1-swing); }
        for (let c = 0; c < 3; c++) rgba[s+c] += noise();
      }
    }
    const k = f-480;
    if (throwIt && k >= 0 && k < 36) {
      // 28 frames in a straight line from the bottom-left to (120,45), shrinking, then 8 frames back down-right.
      const u = Math.min(k,27)/27, back = Math.max(0,k-27);
      const cx = 20+u*100+back*1.5, cy = 120-u*75+back*2, rad = 7-4*u+back*.1;
      for (let y = Math.floor(cy-rad); y <= cy+rad; y++) for (let x = Math.floor(cx-rad); x <= cx+rad; x++) {
        if (x < 0 || y < 0 || x >= W || y >= H || (x-cx)**2+(y-cy)**2 > rad*rad) continue;
        rgba.set([255,255,255],4*(y*W+x));
      }
    }
    const result = analyze(rgba,f*1000/240);
    if (result.hit) hits.push(result);
  }
  return hits;
}

test('projector colour flicker at 240 fps produces no hits', () => {
  assert.equal(projectorFlicker(6).length,0);
});

test('a straight throw through projector flicker hits once', () => {
  const hits = projectorFlicker(3,true);
  assert.equal(hits.length,1);
  const [{hit,hitTrack}] = hits;
  assert.ok(Math.abs(hit.x-.538) < .01);
  assert.ok(Math.abs(hit.y-.361) < .01);
  assert.ok(hitTrack.length >= 6);
});

test('the parity scene ignores the flickering tile and pop-up, then scores the reversal', () => {
  const {w,h,config,frames} = flickerThrow();
  const analyze = createFrameAnalyzer(w,h,config);
  const results = frames.map(({rgba,time}) => analyze(rgba,time));
  const seesTile = result => result.ball && result.ball.x > .7;
  assert.ok(results.slice(1,6).some(seesTile));
  assert.equal(results.slice(6).some(seesTile),false);
  assert.ok(results.slice(0,12).every(result => !result.hit));
  const hits = results.filter(result => result.hit);
  assert.equal(hits.length,1);
  assert.ok(Math.abs(hits[0].hit.x-56.5/200) < .005);
  close(hits[0].hit.time,87.5);
});

test('the trajectory gate accepts a steady approach and rejects a pop-up, growth and zigzag', () => {
  const {tracks} = visionVectors();
  const steps = name => tracks.find(scenario => scenario.name === name).steps;
  const hits = (tracker,steps) => steps.map(({point,time}) => tracker.update(point,time)).filter(Boolean);
  const gated = () => createTracker(1.5,homography(square),true);
  assert.equal(hits(gated(),steps('gate passes a steady approach').slice(0,8)).length,1);
  for (const name of ['gate rejects a pop-up reversal','gate rejects a growing approach','gate rejects a zigzag']) {
    assert.equal(hits(gated(),steps(name)).length,0,name);
  }
  const ungated = hits(createTracker(1.5,homography(square)),steps('gate rejects a pop-up reversal'));
  assert.equal(ungated.length,1);
  close(ungated[0].x,.52);
});

function motionFrame(...rectangles) {
  const rgba = new Uint8ClampedArray(100*60*4);
  for (const [left,top,width = 4,height = 4] of rectangles) {
    for (let y = top; y < top+height; y++) rgba.fill(255,4*(100*y+left),4*(100*y+left+width));
  }
  return rgba;
}

test('a scene change clears a throw and learns the new target background immediately', () => {
  const corners = square.map(({x,y}) => ({x:.2+.6*x,y:(1+4*y)/6}));
  const analyze = createFrameAnalyzer(100,60,{settings:defaults,corners});
  analyze(motionFrame(),0);
  analyze(motionFrame([0,0,18,60],[70,28]),30); // Motion outside the target does not count.
  assert.equal(analyze(motionFrame([64,28]),60).track.length,2);
  const panel = [20,10,18,40]; // 30% of the target, 12% of the frame.
  const changed = analyze(motionFrame(panel,[58,28]),240);
  assert.equal(changed.ball,null);
  assert.equal(changed.hit,null);
  assert.equal(changed.track.length,0);
  assert.ok(changed.candidates.some(c => c.reason === 'too large'));
  assert.ok(changed.candidates.some(c => !c.accepted && c.reason === 'scene change'));
  const next = analyze(motionFrame(panel,[52,28]),270);
  close(next.ball.x,54/100);
  assert.equal(next.track.length,1);
  assert.ok(next.candidates.every(c => c.reason !== 'too large'));
});

test('three ball-sized blobs can be tracked and four interrupt the throw', () => {
  const analyze = createFrameAnalyzer(100,60,{settings:defaults,corners:square});
  analyze(motionFrame(),0);
  analyze(motionFrame([20,28]),30);
  const three = [[26,28],[55,10],[70,45]];
  const tracked = analyze(motionFrame(...three,[5,5,1,1]),60);
  assert.equal(tracked.candidates.filter(c => c.accepted).length,3);
  assert.equal(tracked.track.length,2);
  const busy = analyze(motionFrame(...three,[80,28],[5,5,1,1]),240);
  assert.equal(busy.ball,null);
  assert.equal(busy.hit,null);
  assert.equal(busy.track.length,0);
  assert.equal(busy.candidates.filter(c => !c.accepted && c.reason === 'scene change').length,4);
  assert.ok(busy.candidates.some(c => c.reason === 'too small'));
});

test('perspective calibration maps corners and the intersection of diagonals', () => {
  const corners = [{x:10,y:10},{x:110,y:10},{x:90,y:70},{x:30,y:70}];
  const matrix = homography(corners);
  for (const [i,corner] of corners.entries()) {
    const p = project(matrix,corner); close(p.x,square[i].x); close(p.y,square[i].y);
  }
  const center = project(matrix,{x:60,y:47.5}); close(center.x,.5); close(center.y,.5);
  assert.deepEqual(inches(square[1],{width:160,height:60}),{x:80,y:30,distance:Math.hypot(80,30)});
  assert.equal(validQuad(square),true);
  assert.equal(validQuad([square[0],square[2],square[1],square[3]]),false);
});

test('connected components find a rotated ellipse and centroid amid scattered pixels', () => {
  const width = 100, height = 70, mask = new Uint8Array(width*height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const dx = x-47, dy = y-32;
    const a = (dx+dy)/Math.SQRT2, b = (dy-dx)/Math.SQRT2;
    mask[y*width+x] = (a*a/100+b*b/16 <= 1) || (x%25 === 0 && y%21 === 0);
  }
  const blobs = components(mask,width,height).filter(b => b.area > 10);
  assert.equal(blobs.length,1);
  close(blobs[0].x,47); close(blobs[0].y,32);
  assert.ok(blobs[0].elongation > 2 && blobs[0].elongation < 3);
});

test('motion, calibrated area and sampled hue select the orange ball', () => {
  const width = 120, height = 90;
  const frame = new Uint8ClampedArray(width*height*4);
  for (let p = 0; p < width*height; p++) frame.fill(50+p%13,p*4,p*4+3);
  const quad = square.map(p => ({x:.25+p.x*.7,y:.1+p.y*.8}));
  const detect = createDetector(width,height,quad,defaults,hue(245,90,20));
  assert.equal(detect(frame),null);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y*width+x)*4;
    if ((x-16)**2/100+(y-55)**2/36 <= 1) frame.set([255,95,20],i);
    if ((x-73)**2/100+(y-55)**2/36 <= 1) frame.set([85,250,10],i);
    if ((x-50)**2/64+(y-25)**2/16 <= 1) frame.set([250,95,18],i);
  }
  const ball = detect(frame);
  close(ball.x,50.5/width); close(ball.y,25.5/height);
});

function throwAt(tracker, start) {
  return [.21,.25,.30,.36,.32,.28].map((x,i) => tracker.update({x,y:.5},start+i*30)).filter(Boolean);
}

test('projector suppresses 400 ms after the latest display change and learns the settled background', () => {
  const width = 100, height = 60;
  const analyze = createFrameAnalyzer(width,height,{settings:defaults,corners:square,projector:true});
  const frame = (...positions) => {
    const pixels = new Uint8ClampedArray(width*height*4);
    for (const x of positions) for (let y = 28; y < 32; y++) {
      pixels.fill(250,4*(width*y+x),4*(width*y+x+4));
    }
    return pixels;
  };
  analyze(frame(),0);
  analyze(frame(10),30);
  assert.ok(analyze(frame(16),60).ball); // A qualified track is in flight.
  const empty = {ball:null,hit:null,track:[],candidates:[]};
  for (const [x,time,change] of [[40,100,100],[50,499,100],[55,500,480],[68,879,480]]) {
    const {candidates,...result} = analyze(frame(x),time,change);
    assert.deepEqual(result,{ball:null,hit:null,track:[]});
    assert.ok(candidates.some(c => c.reason === 'projector settling'));
    assert.ok(candidates.every(c => !c.accepted));
  }
  assert.deepEqual(analyze(frame(55),880,480),empty);
  assert.deepEqual(analyze(frame(55),901,480),empty);
  // The reversal at 990 ms is confirmed two frames later, once the area window is complete.
  for (const [i,x] of [20,26,32,28,24].entries()) {
    const result = analyze(frame(55,x),930+i*30,480);
    assert.ok(result.ball);
    if (i === 4) assert.equal(result.hit.time,990);
    else assert.equal(result.hit,null);
  }
});

test('five ring boundaries score in wall inches and misses score zero', () => {
  const settings = {width:80,height:50};
  for (const [distance,score] of [[0,10],[5,10],[5.01,7],[10,7],[15,5],[20,3],[25,1],[25.01,0],[41,0]]) {
    assert.equal(scoreDistance(distance,settings),score);
  }
});

test('projector tracks a visible miss beyond the calibrated image', () => {
  const corners = square.map(({x,y}) => ({x:.25+x*.5,y:.25+y*.5}));
  const width = 100, height = 60;
  const analyze = createFrameAnalyzer(width,height,{settings:defaults,corners,projector:true,color:hue(255,95,20)});
  analyze(new Uint8ClampedArray(width*height*4),0);
  const matrix = homography(corners);
  let hit;
  for (const [i,x] of [5,9,13,8,4].entries()) {
    const frame = new Uint8ClampedArray(width*height*4);
    for (let y = 28; y < 32; y++) for (let dx = 0; dx < 4; dx++) {
      frame.set([255,95,20,255],4*(y*width+x+dx));
    }
    hit = analyze(frame,30+i*30).hit ?? hit;
  }
  assert.ok(hit);
  const point = project(matrix,hit);
  assert.ok(point.x < 0);
  assert.equal(scoreDistance(inches(point,defaults).distance,defaults),0);
});
test('impact uses the reversal frame, then latches through the bounce', () => {
  const tracker = createTracker();
  assert.deepEqual(throwAt(tracker,0),[{x:.36,y:.5,time:90}]);
  assert.equal(tracker.update(null,400),null);
});
test('1.5 second cooldown suppresses a second throw and allows a later one', () => {
  const tracker = createTracker(1.5);
  assert.equal(throwAt(tracker,0).length,1);
  tracker.update(null,400);
  assert.equal(throwAt(tracker,600).length,0);
  tracker.update(null,1100);
  assert.equal(throwAt(tracker,1600).length,1);
});
test('sharp slowdown picks the velocity change and disappearance excludes the final point', () => {
  for (const ending of ['slow','missing']) {
    const tracker = createTracker();
    [.1,.15,.2].forEach((x,i) => assert.equal(tracker.update({x,y:.4},i*30),null));
    const hit = ending === 'slow' ? (tracker.update({x:.201,y:.4},90) ?? tracker.update({x:.202,y:.4},120)) : tracker.update(null,240);
    assert.deepEqual(hit,ending === 'slow' ? {x:.2,y:.4,time:60} : {x:.15,y:.4,time:30});
  }
  const stationary = createTracker();
  for (const t of [0,30,60,90]) stationary.update({x:.5,y:.5},t);
  assert.equal(stationary.update(null,300),null);
  const brief = createTracker();
  brief.update({x:.2,y:.4},0);
  brief.update({x:.23,y:.4},30);
  assert.deepEqual(brief.update(null,200),{x:.2,y:.4,time:0});
});

const feed = (tracker, frames, start = 0, step = 33) =>
  frames.map(([x,y,area],i) => tracker.update({x,y,area},start+i*step)).filter(Boolean);

test('approach, reversal and gravity fall pick the reversal frame, never the fall end', () => {
  const tracker = createTracker(0);
  const hits = feed(tracker,[
    [.20,.50,.0040],[.26,.49,.0036],[.32,.485,.0032],[.38,.483,.0028], // approach to the wall
    [.35,.49,.0030],[.33,.51,.0032],[.315,.55,.0034],[.305,.61,.0036],[.30,.69,.0038],[.30,.79,.0040] // bounce and fall
  ]);
  assert.deepEqual(hits,[{x:.38,y:.483,time:99}]);
  assert.equal(tracker.update(null,500),null);
  // The fall reappears as a new downward track and bounces off the floor: still not a throw.
  assert.deepEqual(feed(tracker,[[.30,.80,.004],[.30,.86,.0042],[.30,.92,.0044],[.30,.88,.0043],[.30,.85,.0042]],600),[]);
  assert.equal(tracker.update(null,1000),null);
});

test('shrinking-then-growing area picks the smallest blob', () => {
  // A sharp slowdown at .38, but the ball is smallest (at the wall) one frame later.
  const near = createTracker();
  const hits = feed(near,[[.20,.5,.005],[.26,.5,.004],[.32,.5,.003],[.38,.5,.0025],[.39,.5,.002],[.395,.5,.0024],[.40,.5,.003]],0,30);
  assert.deepEqual(hits,[{x:.39,y:.5,time:120}]);
  // No abrupt change at all: the fallback is the minimum-area frame, not the last point.
  const steady = createTracker();
  assert.deepEqual(feed(steady,[.1,.15,.2,.25,.3,.35,.4].map((x,i) => [x,.5,[.005,.004,.003,.002,.0025,.003,.004][i]]),0,30),[]);
  assert.deepEqual(steady.update(null,400),{x:.25,y:.5,time:90});
});
test('a repeated video frame is not read as a sudden stop', () => {
  // Polling at 60 Hz on a 30 fps camera delivers each frame twice.
  const frames = [[.20,.50,.0040],[.26,.49,.0036],[.32,.485,.0032],[.38,.483,.0028],[.35,.49,.0030],[.33,.51,.0032],[.315,.55,.0034]];
  const hits = feed(createTracker(0),frames.flatMap(f => [f,f]),0,16.5);
  assert.deepEqual(hits,[{x:.38,y:.483,time:99}]);
});

test('bounce-only growth picks the first detection extrapolated one frame back', () => {
  const tracker = createTracker();
  const hits = feed(tracker,[[.52,.48,.002],[.56,.50,.0025],[.60,.53,.003],[.63,.60,.004]],100,20);
  assert.equal(hits.length,1);
  close(hits[0].x,.48); close(hits[0].y,.46); close(hits[0].time,80);
  assert.equal(tracker.update(null,400),null);
  assert.equal(tracker.hitTrack[0].time,100);
});

test('outbound motion through a calibrated wall edge can identify a bounce with constant area', () => {
  const wall = square.map(p => ({x:.3+.4*p.x,y:.3+.4*p.y}));
  const tracker = createTracker(0,homography(wall));
  const [hit] = feed(tracker,[[.65,.5,.002],[.69,.5,.002],[.75,.5,.002]],100,20);
  close(hit.x,.61); close(hit.time,80);
});

test('gradual growth extrapolates a single camera interval across a missed detection', () => {
  const tracker = createTracker();
  tracker.update(null,80);
  tracker.update({x:.52,y:.5,area:.002},100);
  tracker.update(null,120);
  const hits = feed(tracker,[[.56,.5,.00205],[.59,.5,.00212],[.62,.5,.0023]],140,20);
  assert.equal(hits.length,1);
  close(hits[0].x,.5); close(hits[0].time,80);
});

test('a shrinking approach cannot choose its final smallest blob', () => {
  const tracker = createTracker();
  feed(tracker,[[.25,.5,.009],[.3,.5,.007],[.35,.5,.004],[.40,.5,.002]]);
  assert.deepEqual(tracker.update(null,400),{x:.35,y:.5,time:66});
});

test('four-to-one streak tracks its leading end and retains rejected color candidates', () => {
  const w = 100, h = 60, detect = createDetector(w,h,square,defaults,hue(255,100,5));
  const frame = new Uint8ClampedArray(w*h*4);
  detect(frame);
  for (let y = 20; y < 24; y++) for (let x = 40; x < 56; x++) {
    frame.set([255,100,5],4*(y*w+x)); frame.set([0,255,0],4*((y+12)*w+x));
  }
  const candidates = [], ball = detect(frame,{x:.3,y:.36},false,candidates);
  close(ball.x,.555); close(ball.centroid.x,.48);
  assert.equal(candidates.length,2);
  assert.deepEqual(candidates.map(c => [c.accepted,c.reason]),[[true,null],[false,'hue']]);
  assert.equal(candidates[0].hueScore,1);
  assert.ok(candidates[1].hueScore < .5);
  assert.deepEqual(candidates[0].box,[.4,20/h,.16,4/h]);
  assert.equal(candidates[0].areaPixels,64);
});
