import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CAST_NAMESPACE, diagnoseCorrections, drawMarkers, projectionState, renderSpeed } from '../projection.js';
// The directory test command runs the entry point in test/package.json.
import './vision.test.mjs';
import './calibration.test.mjs';

const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
const camera = 'android/app/src/main/java/com/fieldline/camera/';
const empty = {mode:'projector',fill:'screen',settings:{width:80,height:45},hits:[],totalScore:0,hitCount:0,totalDistance:0};

test('projection state contains only the target, marker positions and displayed results', () => {
  const base = {type:'state',mode:'projector',fill:'screen',width:80,height:45};
  assert.deepEqual(projectionState(empty),{...base,hits:[],newest:null,score:0,throws:0,average:null});
  const speed = {mph:37,reason:null,method:'time of flight',confidence:'low',throwFps:240};
  const point = {x:0.4,y:0.6};
  const hit = {id:12,point:{...point,time:360},distance:5,score:7,x:-8,y:-4.5,throwId:42,
    speed:{...speed,track:[point]}};
  const state = projectionState({...empty,hits:[{...hit,id:11,score:1},hit],totalScore:13,hitCount:12,totalDistance:90});
  assert.deepEqual(state,{...base,hits:[{id:11,point},{id:12,point}],newest:{distance:5,score:7,speed},
    score:13,throws:12,average:7.5});
  assert.deepEqual(JSON.parse(JSON.stringify(state)),state);
});

test('missing speed fields survive JSON and the picked fields preserve the speed readout', () => {
  function readout(speed) {
    const parts = [];
    renderSpeed({
      replaceChildren() {}, ownerDocument:{createElement:() => ({setAttribute() {}})},
      append(...nodes) { parts.push(...nodes.map(node => node.textContent ?? node)); }
    },speed);
    return parts.join('');
  }
  for (const speed of [null,{mph:null,reason:'Need more frames',confidence:'low'},
    {mph:32.25,method:'time of flight',confidence:'low',throwFps:240,track:[]}]) {
    const hit = {id:1,point:{x:0,y:0},distance:12,score:0,speed};
    const state = projectionState({...empty,hits:[hit],hitCount:1,totalDistance:12});
    assert.deepEqual(JSON.parse(JSON.stringify(state)),state);
    assert.equal(readout(state.newest.speed),readout(speed));
    if (speed?.reason) assert.deepEqual(state.newest.speed,{...speed,method:null,throwFps:null});
  }
});

const settings = {width:80,height:45};
const points = [{x:0.25,y:0.2},{x:0.75,y:0.2},{x:0.25,y:0.8},{x:0.75,y:0.8}];
const pairsFor = transform => points.map(detected => ({detected,actual:transform(detected)}));

test('diagnosis needs three moved throws and reports null statistics for an empty session', () => {
  const verdict = 'Move 3+ throws to diagnose.';
  assert.deepEqual(diagnoseCorrections([],settings),{count:0,offset:{x:null,y:null},scale:{x:null,y:null},
    rms:{raw:null,afterShift:null,afterScale:null},verdict});
  assert.equal(diagnoseCorrections(pairsFor(p => p).slice(0,2),settings).verdict,verdict);
});

test('diagnosis recognizes small errors and a constant shift in inches', () => {
  const shift = dx => diagnoseCorrections(pairsFor(p => ({x:p.x+dx,y:p.y})),settings);
  assert.equal(shift(0.001).verdict,'Detections are within 2 in.');
  assert.deepEqual(shift(0.05),{count:4,offset:{x:4,y:0},scale:{x:1,y:1},rms:{raw:4,afterShift:0,afterScale:0},
    verdict:'Shift: detections 4.0 in left. Set corners again.'});
});

test('diagnosis fits a proportion on X and defaults the narrow Y axis to unit scale', () => {
  const pairs = points.map(p => ({detected:{x:p.x,y:0.5},actual:{x:0.5+1.3*(p.x-0.5),y:0.5}}));
  assert.deepEqual(diagnoseCorrections(pairs,settings),{count:4,offset:{x:0,y:0},scale:{x:1.3,y:null},
    rms:{raw:6,afterShift:6,afterScale:0},verdict:'Proportion: X ×1.3, Y ×1.0. Check width, height and corners.'});
});

test('diagnosis recognizes position-dependent error from a 15 degree rotation', () => {
  const theta = Math.PI/12;
  const pairs = pairsFor(p => {
    const x = (p.x-0.5)*settings.width, y = (0.5-p.y)*settings.height;
    return {x:0.5+(x*Math.cos(theta)-y*Math.sin(theta))/settings.width,
      y:0.5-(x*Math.sin(theta)+y*Math.cos(theta))/settings.height};
  });
  assert.match(diagnoseCorrections(pairs,settings).verdict,/^Angle:/);
});

test('projection sends active edit flags and draws identifiable, styled markers', () => {
  const point = {x:0.4,y:0.6};
  const hits = [{id:1,point,off:false},{id:2,point,off:true},{id:3,point,moved:true}];
  const state = projectionState({...empty,hits});
  assert.deepEqual(state.hits,[{id:1,point},{id:2,point,off:true},{id:3,point,moved:true}]);
  let markers;
  drawMarkers({ownerDocument:{createElement:() => ({style:{},dataset:{},classList:new Set()})},
    replaceChildren(...nodes) { markers = nodes; }},state.hits);
  assert.deepEqual(markers.map(m => String(m.dataset.id)),['1','2','3']);
  assert.deepEqual(markers.map(m => [...m.classList]),[[],['off'],['moved']]);
});

test('Android and the web receiver use the shared Cast namespace', () => {
  const namespace = read(camera+'CastLink.kt').match(/const val CAST_NAMESPACE = "([^"]+)"/);
  assert.equal(namespace?.[1],CAST_NAMESPACE);
  const receiver = read('cast/receiver.html');
  assert.match(receiver,/import \{[^}]*CAST_NAMESPACE[^}]*\} from '\.\.\/projection\.js'/);
  assert.doesNotMatch(receiver,/urn:x-cast:/);
});

test('Android bundles and serves projection.js and CI watches it', () => {
  assert.match(read('android/app/build.gradle.kts'),/from\(webRoot\) \{ include\([^)]*"projection\.js"/);
  assert.match(read(camera+'MainActivity.kt'),/"\/index\.html"[^\n]*"\/projection\.js"[^\n]*-> response/);
  assert.match(read('.github/workflows/android.yml'),/^      - 'projection\.js'\r?$/m);
});

test('Cast discovery declares local network access and reports receiver readiness', () => {
  assert.match(read('android/app/src/main/AndroidManifest.xml'), /<uses-permission\s+android:name="android\.permission\.ACCESS_LOCAL_NETWORK"\s*\/>/);
  const cast = read(camera+'CastLink.kt');
  assert.match(cast, /list\.put\(obj\([^\n]*"ready" to ready/);
  assert.match(cast, /emit\("castDevices", list\)/);
});
