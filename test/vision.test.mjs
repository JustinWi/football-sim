import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaults, homography, project, validQuad, inches, components, createDetector, createTracker, hue } from '../vision.js';

const square = [{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}];
const close = (a,b) => assert.ok(Math.abs(a-b) < 1e-8, 'Expected '+a+' ≈ '+b);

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
test('sharp slowdown and disappearance use the last approach position', () => {
  for (const ending of ['slow','missing']) {
    const tracker = createTracker();
    [.1,.15,.2].forEach((x,i) => assert.equal(tracker.update({x,y:.4},i*30),null));
    const hit = ending === 'slow' ? tracker.update({x:.201,y:.4},90) : tracker.update(null,240);
    assert.deepEqual(hit,{x:.2,y:.4,time:60});
  }
  const stationary = createTracker();
  for (const t of [0,30,60,90]) stationary.update({x:.5,y:.5},t);
  assert.equal(stationary.update(null,300),null);
  const brief = createTracker();
  brief.update({x:.2,y:.4},0);
  brief.update({x:.23,y:.4},30);
  assert.deepEqual(brief.update(null,200),{x:.23,y:.4,time:30});
});
