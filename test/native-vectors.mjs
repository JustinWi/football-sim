import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { defaults, homography, hue, createFrameAnalyzer, createTracker } from '../vision.js';

const square = [{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}];
const camera = {focalPx:200,imageWidth:200,imageHeight:100,wallPlane:{normal:{x:0,y:0,z:1},offset:140}};
export function roundThrow() {
  const w = 200, h = 100;
  const frames = [null,50,60,70,80,75,70].map((cx,i) => {
    const rgba = new Uint8ClampedArray(w*h*4);
    if (cx !== null) for (let y = 45; y <= 55; y++) for (let x = cx-5; x <= cx+5; x++) {
      if ((x-cx)**2+(y-50)**2 <= 25) rgba.fill(255,4*(y*w+x),4*(y*w+x+1));
    }
    return {rgba,time:i*30};
  });
  return {w,h,config:{settings:defaults,corners:square,camera},frames};
}
function interruptedThrow() {
  const {w,h,config,frames} = roundThrow();
  const panel = frames[3].rgba.slice(), busy = frames[3].rgba.slice();
  panel.fill(255,0,4*w*30);
  for (const x of [20,40,60,80,100]) {
    for (let y = 20; y < 24; y++) busy.fill(255,4*(y*w+x),4*(y*w+x+4));
  }
  const start = frames.slice(0,3);
  // Interrupt two moving tracks, then let the full approach and reversal play out.
  const sequence = [...start,{rgba:panel},...start,{rgba:busy},...frames.slice(1)];
  return {w,h,config,frames:sequence.map(({rgba},i) => ({rgba,time:i*30}))};
}
function streaks(projector) {
  const w = 100, h = 60;
  const corners = square.map(({x,y}) => ({x:.18+.67*x,y:.1+.8*y}));
  const config = {settings:defaults,corners,color:hue(255,100,5),projector};
  const frames = [null,25,30,36,32,28,24,null,28].map((left,i) => {
    const rgba = new Uint8ClampedArray(w*h*4);
    if (left !== null) {
      for (let y = 20; y < 24; y++) for (let x = left; x < left+16; x++) {
        rgba.set([255,100,5,255],4*(w*y+x));
        rgba.set([0,255,0,255],4*(w*(y+4)+x));
      }
      rgba.fill(255,4*(w*10+5),4*(w*10+8));
    }
    return {rgba,time:i < 5 ? i*30 : 400+i*30,change:projector && i >= 4 ? 110 : null};
  });
  return {w,h,config,frames};
}
export function flickerThrow() {
  const w = 200, h = 100, fields = [[230,40,40],[40,230,40],[40,40,230]];
  const disc = (rgba,cx,cy) => {
    for (let y = cy-5; y <= cy+5; y++) for (let x = cx-5; x <= cx+5; x++) {
      if ((x-cx)**2+(y-cy)**2 <= 25) rgba.fill(255,4*(y*w+x),4*(y*w+x+1));
    }
  };
  // A tile cycling through colour fields, a three-frame pop-up that jitters and vanishes, then a straight throw that reverses.
  const popup = {7:60,8:63,9:60};
  const frames = Array.from({length:30},(_,i) => {
    const rgba = new Uint8ClampedArray(w*h*4);
    for (let y = 10; y < 26; y++) for (let x = 140; x < 170; x++) rgba.set([...fields[i%3],255],4*(y*w+x));
    if (popup[i]) disc(rgba,popup[i],80);
    if (i >= 12 && i <= 24) disc(rgba,i <= 21 ? 20+4*(i-12) : 56-4*(i-21),50);
    return {rgba,time:i*1000/240};
  });
  return {w,h,config:{settings:defaults,corners:square,camera},frames};
}
function exportScenario({w,h,config,frames}) {
  const analyze = createFrameAnalyzer(w,h,config);
  return {w,h,config:{...config,matrix:homography(config.corners)},frames:frames.map(({rgba,time,change}) => {
    const expected = analyze(rgba,time,change ?? null);
    // The JS tracker can refine its first endpoint on the next frame.
    return {time,change,rgba:deflateSync(rgba).toString('base64'),expected:structuredClone(expected)};
  })};
}
function trackVector(name, samples, cooldown = 1.5, trajectory = false) {
  const matrix = homography(square), tracker = createTracker(cooldown,matrix,trajectory);
  return {name,cooldown,trajectory,matrix,steps:samples.map(([time,x,y,area]) => {
    const point = x == null ? null : {x,y,area};
    return {time,point,hit:tracker.update(point,time),track:structuredClone(tracker.track)};
  })};
}
export function visionVectors() {
  const approach = [[0,.20,.5,.005],[30,.26,.5,.004],[60,.32,.5,.003],[90,.38,.5,.0025],
    [120,.39,.5,.002],[150,.395,.5,.0024],[180,.40,.5,.003],[350]];
  const repeat = [0,600,1800].flatMap(start => approach.map(([t,...p]) => [t+start,...p]));
  return {scenes:[roundThrow(),streaks(false),streaks(true),interruptedThrow(),flickerThrow()].map(exportScenario),tracks:[
    trackVector('minimum area around slowdown, cooldown and rearm',repeat),
    trackVector('duplicate and disappearance',[[0,.1,.5],[25,.15,.5],[30,.15,.5],[60,.2,.5],[230]]),
    trackVector('outbound growth across missing frame',[[80],[100,.52,.5,.002],[120],[140,.56,.5,.00205],
      [160,.59,.5,.00212],[180,.62,.5,.0023]]),
    trackVector('40 point cap and jump',[...Array.from({length:46},(_,i) => [i*5,.1+i*.006,.3,.005-i*.00003]),
      [230,.95,.5,.001],[410]]),
    trackVector('gate passes a steady approach',repeat,1.5,true),
    trackVector('gate rejects a pop-up reversal',[[0,.5,.5,.003],[4,.52,.5,.003],[8,.5,.5,.003],[200]],1.5,true),
    trackVector('gate rejects a growing approach',[[0,.2,.5,.002],[30,.26,.5,.0025],[60,.32,.5,.003],
      [90,.38,.5,.004],[120,.39,.5,.005],[150,.37,.5,.005],[350]],1.5,true),
    trackVector('gate rejects a zigzag',[[0,.2,.5,.003],[30,.26,.56,.003],[60,.32,.44,.003],
      [90,.38,.56,.003],[120,.36,.5,.003],[350]],1.5,true)
  ]};
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2]) {
  writeFileSync(process.argv[2],JSON.stringify(visionVectors()));
}
