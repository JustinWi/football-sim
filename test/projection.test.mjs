import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CAST_NAMESPACE, projectionState, renderSpeed } from '../projection.js';
// The directory test command runs the entry point in test/package.json.
import './vision.test.mjs';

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
