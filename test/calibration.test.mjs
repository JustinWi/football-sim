import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyCorrection, fitCorrections, paintProjectionCanvas, projectionState } from '../projection.js';

const settings = {width:80,height:45};
const points = [[-24,-13],[24,-13],[-24,13],[24,13],[0,4],[0,0]];
const wall = (x,y) => ({x:.5+x/settings.width,y:.5-y/settings.height});
const near = (a,b) => assert.ok(Math.abs(a-b) < 1e-6,`${a} should equal ${b}`);
function pairs([a,b,c,d,e,f], coords = points) {
  return coords.map(([x,y]) => ({raw:wall(x,y),actual:wall(a*x+b*y+c,d*x+e*y+f)}));
}
function checkFit(fit, model, params) {
  assert.equal(fit.model,model);
  fit.params.forEach((v,i) => near(v,params[i]));
  near(fit.rms.after,0);
  const copy = JSON.parse(JSON.stringify(fit));
  assert.equal(copy.model,model); assert.equal(copy.count,fit.count);
}

test('empty correction preserves exact coordinates and returns a new point', () => {
  const empty = fitCorrections([],settings);
  assert.equal(empty.model,'none'); assert.equal(empty.count,0);
  for (const fit of [null,empty]) for (const [x,y] of points) {
    const point = wall(x,y), result = applyCorrection(fit,point,settings);
    assert.notEqual(result,point); assert.equal(result.x,point.x); assert.equal(result.y,point.y);
  }
});

test('one correction shifts other hits by the measured inches', () => {
  const params = [1,0,2,0,1,-1.5];
  const fit = fitCorrections(pairs(params).slice(0,1),settings);
  checkFit(fit,'shift',params);
  const p = applyCorrection(fit,wall(6,-2),settings), expected = wall(8,-3.5);
  near(p.x,expected.x); near(p.y,expected.y);
});

test('two or three points recover a similarity in wall inches', () => {
  const rad = 4*Math.PI/180, c = 1.05*Math.cos(rad), s = 1.05*Math.sin(rad);
  const params = [c,-s,2,s,c,-1.5];
  const data = pairs(params,points.slice(0,5));
  for (const n of [2,3]) {
    const fit = fitCorrections(data.slice(0,n),settings);
    checkFit(fit,'similarity',params);
    near(fit.scale,1.05); near(fit.angle,4);
  }
});

test('affine corrections need spread and an invertible, bounded linear part', () => {
  const params = [1.1,.03,2,0,.92,-1.5];
  checkFit(fitCorrections(pairs(params),settings),'affine',params);
  const cluster = points.map(([x,y]) => [x/10,y/10]);
  assert.notEqual(fitCorrections(pairs(params,cluster),settings).model,'affine');
  const line = points.map(([x]) => [x,x/2]);
  assert.notEqual(fitCorrections(pairs(params,line),settings).model,'affine');
  assert.equal(fitCorrections(pairs([1.4,0,0,0,1,0]),settings).model,'shift');
  assert.equal(fitCorrections(pairs([1.6,0,0,0,1.6,0]),settings).model,'shift');
});

test('similarity accepts the inclusive scale and angle limits', () => {
  for (const scale of [.8,1.25]) for (const angle of [-10,10]) {
    const c = scale*Math.cos(angle*Math.PI/180), s = scale*Math.sin(angle*Math.PI/180);
    const params = [c,-s,2,s,c,-1.5];
    checkFit(fitCorrections(pairs(params,[[-12,-7],[11,12],[7,4]]),settings),'similarity',params);
  }
});

test('one ten-inch outlier is excluded from the refit and RMS', () => {
  const params = [1.1,.03,2,0,.92,-1.5], data = pairs(params);
  data[5].actual.x += 10/settings.width;
  const fit = fitCorrections(data,settings);
  checkFit(fit,'affine',params);
  assert.deepEqual(fit.dropped,[5]); assert.equal(fit.count,5);
});

test('projection only includes a supplied prompt and picture Cast paints it and both markers', () => {
  const hits = [{id:14,point:wall(3,4),distance:5,score:7,moved:true},{id:15,point:wall(0,2),distance:2,score:10}];
  const input = {mode:'projector',fill:'4:3',settings,hits,totalScore:17,hitCount:2,totalDistance:7};
  assert.equal('prompt' in projectionState(input),false);
  const state = projectionState({...input,prompt:hits[1]});
  assert.deepEqual(Object.keys(state.prompt).sort(),['distance','id']);
  assert.equal(state.prompt.id,15); near(state.prompt.distance,2);
  const labels = [], rects = [];
  const ctx = {fillRect(...args) { rects.push(args); },beginPath() {},arc() {},fill() {},stroke() {},moveTo() {},lineTo() {},
    fillText(t) { labels.push(t); },measureText:t => ({width:t.length*10}),save() {},restore() {}};
  paintProjectionCanvas(ctx,state,1920,1080);
  for (const value of ['Throw 15 · 2.0 in','14','15','From center','Score','Throws','Average distance']) assert.ok(labels.includes(value));
  near(rects[1][0],240); near(rects[1][2],1440);
  labels.length = 0;
  paintProjectionCanvas(ctx,{...state,mode:'corners'},1920,1080);
  assert.equal(labels.length,0);
});

test('Android bundles the calibration, rewind and picture Cast entry points', () => {
  const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
  const main = 'android/app/src/main/', camera = main+'java/com/fieldline/camera/';
  const activity = read(camera+'MainActivity.kt');
  for (const name of ['calibrationEvent','rewindFrames','rewindHold','speak','castPicture','castImage'])
    assert.ok(activity.includes('fun '+name+'('),name);
  assert.match(activity,/"\/rewind"/); assert.match(activity,/KEYCODE_VOLUME_UP/);
  const manifest = read(main+'AndroidManifest.xml');
  assert.match(manifest,/TTS_SERVICE/); assert.match(manifest,/android\.permission\.INTERNET/);
  const cast = read(camera+'CastLink.kt');
  assert.match(cast,/CAPABILITY_VIDEO_OUT/); assert.match(cast,/DEFAULT_MEDIA_RECEIVER_APPLICATION_ID/);
  assert.match(read(camera+'PictureServer.kt'),/404/);
  assert.match(read('android/app/build.gradle.kts'),/versionName = "2\.0\.0"/);
});
