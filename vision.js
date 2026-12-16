// Shared by the browser worker and the Node tests. Image coordinates start at top left.
export const defaults = Object.freeze({
  width: 80, height: 51, threshold: 32, backgroundRate: 0.035,
  minArea: 0.0003, maxArea: 0.055, minElongation: 1, maxElongation: 4,
  hueTolerance: 24, cooldown: 1.5, ballType: 'football', foamDiameter: 3, throwDistance: 8.5
});

// The football's minor axis measures its 6.7 inch diameter in any orientation.
export const ballDiameters = {football:6.7, baseball:2.9, softball:3.8};

export function calibrationFits(record, {fill, screenAspect, projector}) {
  if (!record.fill) return !projector;
  if (record.fill !== fill) return false;
  return fill !== 'screen' || (Number.isFinite(record.screenAspect) && Math.abs(record.screenAspect/screenAspect - 1) < 0.015);
}

export function frameAspectMismatch(settings, boxAspect) {
  return Math.abs((settings.width/settings.height)/boxAspect - 1) > 0.05;
}

// The tracker normalizes the upright image. Both preview layers fill the same stage.
export function analysisToDisplay({x,y}, width, height) {
  return {x:x*width,y:y*height};
}

export function project(matrix, { x, y }) {
  const w = matrix[6] * x + matrix[7] * y + 1;
  return { x: (matrix[0] * x + matrix[1] * y + matrix[2]) / w,
    y: (matrix[3] * x + matrix[4] * y + matrix[5]) / w };
}

export function homography(corners, target = [[0, 0], [1, 0], [1, 1], [0, 1]]) {
  if (corners.length !== 4) throw new Error('Set all four corners.');
  const rows = [];
  corners.forEach(({ x, y }, i) => {
    const [u, v] = target[i];
    rows.push([x, y, 1, 0, 0, 0, -u*x, -u*y, u],
      [0, 0, 0, x, y, 1, -v*x, -v*y, v]);
  });
  for (let col = 0; col < 8; col++) {
    let pivot = col;
    for (let j = col + 1; j < 8; j++) {
      if (Math.abs(rows[j][col]) > Math.abs(rows[pivot][col])) pivot = j;
    }
    [rows[col], rows[pivot]] = [rows[pivot], rows[col]];
    const divisor = rows[col][col];
    if (Math.abs(divisor) < 1e-10) throw new Error('Spread the corners farther apart.');
    for (let k = col; k <= 8; k++) rows[col][k] /= divisor;
    for (let j = 0; j < 8; j++) {
      if (j === col) continue;
      const factor = rows[j][col];
      for (let k = col; k <= 8; k++) rows[j][k] -= factor * rows[col][k];
    }
  }
  return rows.map(row => row[8]);
}

// Map wall inches to pixels relative to the principal point. The first two
// columns of K^-1 H must be orthogonal and have the same length.
export function calibrateCamera(corners, settings, imageWidth, imageHeight) {
  const w = settings.width, h = settings.height;
  const wall = [{x:0,y:0},{x:w,y:0},{x:w,y:h},{x:0,y:h}];
  const pixels = corners.map(p => [(p.x-.5)*imageWidth,(p.y-.5)*imageHeight]);
  const [ax,bx,tx,ay,by,ty,az,bz] = homography(wall,pixels);
  // A nearly front-on rectangle supplies too little perspective to determine f.
  if (Math.hypot(az*w,bz*h) < .01) return null;
  const dot = 2*az*bz, difference = az*az-bz*bz;
  const focalPx = Math.sqrt(-(dot*2*(ax*bx+ay*by) + difference*(ax*ax+ay*ay-bx*bx-by*by)) /
    (dot*dot+difference*difference));
  if (!Number.isFinite(focalPx) || focalPx <= 0) return null;
  const ux = ax/focalPx, uy = ay/focalPx, vx = bx/focalPx, vy = by/focalPx;
  const uLength = Math.hypot(ux,uy,az), vLength = Math.hypot(vx,vy,bz);
  if (Math.abs(ux*vx+uy*vy+az*bz) > .1*uLength*vLength ||
      Math.abs(uLength-vLength) > .1*Math.max(uLength,vLength)) return null;
  const nx = uy*bz-az*vy, ny = az*vx-ux*bz, nz = ux*vy-uy*vx;
  const length = Math.hypot(nx,ny,nz);
  const normal = {x:nx/length,y:ny/length,z:nz/length};
  const offset = (normal.x*tx/focalPx + normal.y*ty/focalPx + normal.z)*2/(uLength+vLength);
  return {focalPx,imageWidth,imageHeight,wallWidth:w,wallHeight:h,wallPlane:{normal,offset}};
}

// Camera coordinates in inches: X right, Y down, Z along the optical axis.
export function ballPosition(centroid, minorAxisPx, diameter, frameWidth, camera) {
  if (!camera || !(minorAxisPx > 0 && diameter > 0)) return null;
  const {focalPx,imageWidth,imageHeight} = camera;
  const z = focalPx*(frameWidth/imageWidth)*diameter/minorAxisPx;
  return {x:(centroid.x-.5)*imageWidth*z/focalPx,y:(centroid.y-.5)*imageHeight*z/focalPx,z};
}

const inchesPerMsToMph = 3600000/63360;
export function estimateSpeed(track, impactTime, camera, throwDistance, firstSeenTime = track[0]?.time) {
  const incoming = track.filter(p => p.time < impactTime);
  const result = {incomingFrames:incoming.length,trackMph:null,relativeResidual:null,flightLowerBoundMph:null,
    mph:null,method:null,confidence:'none',reason:null};
  if (incoming.length < 2) return {...result,reason:'need more fps'};
  const first = incoming[0];
  if (camera && first.position3D && first.time === firstSeenTime) {
    const {normal,offset} = camera.wallPlane, p = first.position3D;
    const toWall = offset - (normal.x*p.x+normal.y*p.y+normal.z*p.z);
    const lane = throwDistance*12;
    // Accept the release plane and the 10% band behind it. Starting the
    // clock inside the lane would make full distance / elapsed too fast.
    if (toWall >= lane-1e-8 && toWall <= 1.1*lane) {
      result.flightLowerBoundMph = lane/(impactTime-first.time)*inchesPerMsToMph;
    }
  }
  const points = incoming.filter(p => p.position3D);
  if (points.length >= 3) {
    const meanTime = points.reduce((sum,p) => sum+p.time,0)/points.length;
    const timeVariance = points.reduce((sum,p) => sum+(p.time-meanTime)**2,0);
    if (timeVariance > 0) {
      let squaredSpeed = 0, squaredError = 0;
      for (const axis of ['x','y','z']) {
        const mean = points.reduce((sum,p) => sum+p.position3D[axis],0)/points.length;
        const velocity = points.reduce((sum,p) => sum+(p.time-meanTime)*(p.position3D[axis]-mean),0)/timeVariance;
        squaredSpeed += velocity*velocity;
        for (const p of points) squaredError += (p.position3D[axis]-mean-velocity*(p.time-meanTime))**2;
      }
      if (squaredSpeed > 0) {
        result.trackMph = Math.sqrt(squaredSpeed)*inchesPerMsToMph;
        // RMS spatial error relative to the RMS motion explained by the fit.
        result.relativeResidual = Math.sqrt(squaredError/(squaredSpeed*timeVariance));
      }
    }
  }
  if (result.trackMph !== null && result.relativeResidual <= .1) {
    return {...result,mph:result.trackMph,method:'3D track',confidence:'good'};
  }
  if (result.flightLowerBoundMph !== null) {
    return {...result,mph:result.flightLowerBoundMph,method:'time of flight',confidence:'rough'};
  }
  if (result.trackMph !== null && result.relativeResidual <= .5) {
    return {...result,mph:result.trackMph,method:'3D track',confidence:'rough'};
  }
  return {...result,reason:camera ? 'unavailable' : 'check calibration'};
}

export function validQuad(points) {
  return points.length === 4 && points.every(({ x, y }, i) => {
    const b = points[(i+1)%4], c = points[(i+2)%4];
    return x >= 0 && x <= 1 && y >= 0 && y <= 1 &&
      (b.x-x)*(c.y-b.y) - (b.y-y)*(c.x-b.x) > 0.0001;
  });
}

export function inches(point, settings) {
  const x = (point.x - 0.5) * settings.width, y = (0.5 - point.y) * settings.height;
  return { x, y, distance: Math.hypot(x, y) };
}

// Five equal-width rings in wall inches. The outer ring touches the shorter edges.
export const ringScores = [10, 7, 5, 3, 1];
export const targetRadius = settings => Math.min(settings.width, settings.height) / 2;
export function scoreDistance(distance, settings) {
  const radius = targetRadius(settings);
  return ringScores.find((_, i) => distance <= radius * (i + 1) / ringScores.length) ?? 0;
}

export function hue(r, g, b) {
  const max = Math.max(r, g, b), delta = max - Math.min(r, g, b);
  if (delta < 12 || delta < max * 0.16) return null;
  const sector = max === r ? (g-b)/delta : max === g ? 2+(b-r)/delta : 4+(r-g)/delta;
  return (360 + sector*60) % 360;
}

// Four-connected flood fill. Consume the reusable motion mask in place.
export function components(mask, width, height, queue = new Int32Array(mask.length), visit) {
  const blobs = [];
  for (let seed = 0; seed < mask.length; seed++) {
    if (!mask[seed]) continue;
    let head = 0, n = 1, sx = 0, sy = 0, xx = 0, yy = 0, xy = 0;
    let left = width, right = 0, top = height, bottom = 0;
    const region = mask[seed];
    queue[0] = seed;
    mask[seed] = 0;
    while (head < n) {
      const p = queue[head++], x = p % width, y = Math.floor(p / width);
      sx += x; sy += y; xx += x*x; yy += y*y; xy += x*y;
      left = Math.min(left,x); right = Math.max(right,x);
      top = Math.min(top,y); bottom = Math.max(bottom,y);
      if (x && mask[p-1] === region) { mask[p-1] = 0; queue[n++] = p-1; }
      if (x+1 < width && mask[p+1] === region) { mask[p+1] = 0; queue[n++] = p+1; }
      if (y && mask[p-width] === region) { mask[p-width] = 0; queue[n++] = p-width; }
      if (y+1 < height && mask[p+width] === region) { mask[p+width] = 0; queue[n++] = p+width; }
    }
    const x = sx/n, y = sy/n;
    const a = xx/n-x*x, b = yy/n-y*y, c = xy/n-x*y;
    const spread = Math.hypot(a-b, 2*c);
    const blob = { x, y, area: n, left, right, top, bottom,
      angle: 0.5*Math.atan2(2*c,a-b),
      // A filled ellipse has minor-axis variance diameter² / 16.
      minorAxisPx: 4*Math.sqrt(Math.max(0,(a+b-spread)/2)+1/12),
      elongation: Math.sqrt((a+b+spread+1/6)/(a+b-spread+1/6)) };
    if (visit) visit(blob,queue,region);
    else blobs.push(blob);
  }
  return blobs;
}

export function createDetector(width, height, corners, settings = defaults, color = null, includeOutside = false, camera = null) {
  const diameter = settings.ballType === 'foam' ? settings.foamDiameter : ballDiameters[settings.ballType];
  const n = width*height, bg = new Float32Array(3*n);
  const mask = new Uint8Array(n), queue = new Int32Array(n), inside = new Uint8Array(n);
  const hueAffinity = color === null ? null : new Float32Array(n);
  const matrix = homography(corners);
  // Flicker envelope: each channel's mean frame-to-frame step, so a projector's colour fields are not motion.
  const swing = new Float32Array(3*n), last = new Uint8Array(3*n);
  let targetPixels = 0, ready = false, frames = 0;
  for (let i = 0; i < n; i++) {
    const p = project(matrix, { x: (i%width+0.5)/width, y: (Math.floor(i/width)+0.5)/height });
    if (p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) { inside[i] = 1; targetPixels++; }
  }
  return (rgba, previous = null, resetBackground = false, candidates = []) => {
    if (resetBackground) ready = false;
    let changed = 0;
    // A plain average over the first frames learns the envelope at once, then a running mean.
    const swingStep = frames ? Math.max(swingRate,1/(frames+3)) : 0, t = settings.threshold;
    for (let i = 0; i < n; i++) {
      const s = i*4, d = i*3;
      const r = rgba[s], g = rgba[s+1], b = rgba[s+2];
      const dr = r-bg[d], dg = g-bg[d+1], db = b-bg[d+2];
      const moving = ready && (Math.abs(dr) >= t+swingGain*swing[d] ||
        Math.abs(dg) >= t+swingGain*swing[d+1] || Math.abs(db) >= t+swingGain*swing[d+2]);
      if (swingStep) {
        swing[d] += swingStep*(Math.abs(r-last[d])-swing[d]);
        swing[d+1] += swingStep*(Math.abs(g-last[d+1])-swing[d+1]);
        swing[d+2] += swingStep*(Math.abs(b-last[d+2])-swing[d+2]);
      }
      last[d] = r; last[d+1] = g; last[d+2] = b;
      const rate = ready ? settings.backgroundRate : 1;
      bg[d] += rate*dr; bg[d+1] += rate*dg; bg[d+2] += rate*db;
      if (!moving) continue;
      changed += inside[i];
      mask[i] = includeOutside || inside[i] ? 1 : 2;
      if (hueAffinity) {
        const h = hue(r,g,b), delta = Math.abs(h-color);
        const degrees = Math.min(delta,360-delta);
        hueAffinity[i] = h === null ? 0 : 1-degrees/180;
        // Keep the sampled ball separate from touching motion of a different color.
        if (h === null || degrees > settings.hueTolerance) mask[i] += 2;
      }
    }
    ready = true; frames++;
    const sceneChanged = changed > sceneShare*targetPixels;
    if (sceneChanged) {
      for (let i = 0; i < n; i++) {
        for (let c = 0; c < 3; c++) bg[3*i+c] = rgba[4*i+c];
      }
    }
    const firstCandidate = candidates.length;
    let accepted = 0;
    let best = null, bestScore = -Infinity;
    components(mask,width,height,queue,(blob,pixels,region) => {
      const area = blob.area/Math.max(1,targetPixels);
      const centroid = {x:(blob.x+.5)/width,y:(blob.y+.5)/height};
      const box = [blob.left/width,blob.top/height,(blob.right-blob.left+1)/width,(blob.bottom-blob.top+1)/height];
      const streak = blob.elongation >= 2.6;
      const ax = Math.cos(blob.angle), ay = Math.sin(blob.angle);
      let affinity = 0, lo = Infinity, hi = -Infinity;
      for (let j = 0; j < blob.area; j++) {
        const pixel = pixels[j];
        if (hueAffinity) affinity += hueAffinity[pixel];
        if (streak) {
          const along = (pixel%width-blob.x)*ax + (Math.floor(pixel/width)-blob.y)*ay;
          lo = Math.min(lo,along); hi = Math.max(hi,along);
        }
      }
      const hueScore = hueAffinity ? affinity/blob.area : null;
      const reason = region % 2 === 0 ? 'outside target' : area < settings.minArea ? 'too small' :
        area > settings.maxArea ? 'too large' : blob.elongation < settings.minElongation ||
        blob.elongation > settings.maxElongation+.00001 ? 'shape' : region > 2 ? 'hue' : sceneChanged ? 'scene change' : null;
      const minorAxisPx = blob.minorAxisPx;
      const position3D = reason ? null : ballPosition(centroid,minorAxisPx,diameter,width,camera);
      candidates.push({centroid,areaPixels:blob.area,area,box,hueScore,accepted:!reason,reason,minorAxisPx,position3D});
      if (reason) return;
      accepted++;
      const prior = previous?.centroid ?? previous;
      const dx = prior ? centroid.x-prior.x : 0, dy = prior ? centroid.y-prior.y : 0;
      const score = prior ? Math.sqrt(area)/(.025 + Math.hypot(dx,dy)) : area;
      if (score > bestScore) {
        bestScore = score;
        best = {...centroid,centroid,area,box,minorAxisPx,position3D};
        if (streak) {
          const end = along => ({x:centroid.x+along*ax/width,y:centroid.y+along*ay/height});
          best.ends = [end(lo),end(hi)];
          const direction = dx*width*ax + dy*height*ay;
          if (direction) Object.assign(best,best.ends[direction > 0 ? 1 : 0]);
        }
      }
    });
    if (accepted > maxBlobs) {
      for (let i = firstCandidate; i < candidates.length; i++) {
        if (candidates[i].accepted) {
          candidates[i].accepted = false;
          candidates[i].reason = 'scene change';
        }
      }
      return null;
    }
    return best;
  };
}

const sceneShare = 0.15, maxBlobs = 3, swingRate = 0.1, swingGain = 2;

// Track normalized camera positions, with timestamps in milliseconds.
// The impact is the earliest abrupt change (turn over 60 degrees or a speed drop over 50%),
// refined to the smallest blob within 2 frames: the ball is farthest from the camera at the wall.
const turnCos = 0.5, speedDrop = 0.5, areaWindow = 2, fallWindow = 1000;
// A throw arrives on a straight, steady run: 3+ detections over 25 ms (6 frames at 240 fps) before the
// impact window, at least half a frame per second, even pace, no backtracking, not growing.
const traceSpan = 25, traceSpeed = 0.5, tracePace = 4;
export function createTracker(cooldown = defaults.cooldown, wallMatrix = [1,0,0,0,1,0,0,0], trajectory = false) {
  let track = [], lastHit = -Infinity, latched = false, qualified = false, candidate = null;
  let hitTrack = [], hitFirstTime, firstEnds, firstTime, previousFrameTime, firstInterval;
  const sized = p => Number.isFinite(p.area);
  // Smallest area in [from, to]; ties go to the frame closest to `near`. Without areas, `near` wins.
  function smallest(from, to, near) {
    let best = Math.min(near,track.length-2);
    for (let i = Math.max(0,from); i <= Math.min(track.length-2,to); i++) {
      const p = track[i], b = track[best];
      if (!sized(p)) continue;
      if (!sized(b) || p.area < b.area || (p.area === b.area && Math.abs(i-near) < Math.abs(best-near))) best = i;
    }
    return track[best];
  }
  function traced(point) {
    if (point.time < track[0].time) return false; // Bounce-only track: nothing was seen arriving.
    const seg = track.filter(p => p.time <= point.time);
    const run = seg.slice(0,Math.max(3,seg.length-areaWindow));
    if (run.length < 3) return false;
    const a = run[0], b = run.at(-1), m = run[Math.floor((run.length-1)/2)];
    const elapsed = b.time-a.time, ux = b.x-a.x, uy = b.y-a.y, length = Math.hypot(ux,uy);
    if (elapsed < traceSpan || length/elapsed*1000 < traceSpeed) return false;
    const pace = (p,q) => Math.hypot(q.x-p.x,q.y-p.y)/Math.max(1,q.time-p.time), v1 = pace(a,m), v2 = pace(m,b);
    if (Math.max(v1,v2) > tracePace*Math.min(v1,v2)) return false;
    for (let i = 1; i < run.length; i++) {
      if (((run[i].x-run[i-1].x)*ux + (run[i].y-run[i-1].y)*uy)/length < -0.005) return false;
      if (Math.abs((run[i].x-a.x)*uy - (run[i].y-a.y)*ux)/length > 0.15*length+0.005) return false;
    }
    // The biggest blob in the first half, since the first may be clipped by an edge.
    const early = Math.max(...run.slice(0,Math.ceil(run.length/2)).map(p => sized(p) ? p.area : -Infinity));
    return !(sized(b) && early > 0 && b.area > early*1.25);
  }
  function impact(point, time) {
    if (trajectory && !traced(point)) { candidate = null; return null; }
    latched = true; candidate = null;
    if (time-lastHit < cooldown*1000) return null;
    lastHit = time;
    hitTrack = track.slice();
    hitFirstTime = firstTime;
    return { x: point.x, y: point.y, time: point.time };
  }
  function outbound() {
    const [first,second,third] = track;
    if (!second || first.time !== firstTime) return null;
    const start = project(wallMatrix,first);
    const edge = p => Math.max(Math.abs(p.x-.5),Math.abs(p.y-.5));
    if (edge(start) > .55) return null;
    const growing = first.area > 0 && track.at(-1).area >= first.area*1.12 &&
      track.every((p,i) => !i || p.area >= track[i-1].area*.98);
    // Crossing the calibrated edge outwards also provides an observable departure cue.
    const leavesWall = third && edge(project(wallMatrix,third)) > .55 &&
      edge(project(wallMatrix,second)) > edge(start) && edge(project(wallMatrix,third)) > edge(project(wallMatrix,second)) &&
      !(first.area > second.area || second.area > third.area);
    if (!growing && !leavesWall) return null;
    const elapsed = second.time-first.time;
    const interval = Math.min(firstInterval || elapsed,elapsed), fraction = interval/Math.max(1,elapsed);
    return {x:first.x-(second.x-first.x)*fraction,y:first.y-(second.y-first.y)*fraction,time:first.time-interval};
  }
  // A track that ends without an impact: the abrupt change if one was seen, else the smallest blob.
  function finish(time) {
    if (latched || !qualified) return null;
    if (track.length === 2) {
      const bounce = outbound();
      if (bounce) return impact(bounce,time);
    }
    const index = candidate ? track.indexOf(candidate) : -1;
    if (index >= 0) return impact(smallest(index-areaWindow,index+areaWindow,index),time);
    return impact(smallest(0,track.length-1,track.length-1),time);
  }
  return {
    get track() { return track; },
    get hitTrack() { return hitTrack; },
    get hitFirstTime() { return hitFirstTime; },
    resetTrack() { track = []; latched = false; qualified = false; candidate = null; },
    update(point, time) {
      const interval = time-previousFrameTime;
      previousFrameTime = time;
      if (track.length === 1 && !firstInterval) firstInterval = interval;
      const last = track.at(-1);
      let hit = null;
      if (last && (time-last.time > 150 || (point && Math.hypot(point.x-last.x,point.y-last.y) > 0.35))) {
        hit = finish(time);
        track = []; latched = false; qualified = false; candidate = null;
      }
      if (!point) return hit;
      // A repeated video frame yields the identical blob; treating it as a stop would fake an impact.
      const previous = track.at(-1);
      if (previous && point.x === previous.x && point.y === previous.y && (point.area ?? null) === previous.area) return hit;
      const current = { x: point.x, y: point.y, time, area: Number.isFinite(point.area) ? point.area : null };
      if (point.position3D) current.position3D = point.position3D;
      if (point.ends) current.centroid = point.centroid;
      if (!track.length) {
        firstEnds = point.ends; firstTime = time;
        firstInterval = interval > 0 && interval <= 150 ? interval : null;
      }
      track.push(current);
      if (track.length > 40) track.shift();
      if (track.length === 2) {
        if (firstEnds) {
          const distance = p => Math.hypot(p.x-current.x,p.y-current.y);
          Object.assign(track[0],distance(firstEnds[0]) < distance(firstEnds[1]) ? firstEnds[0] : firstEnds[1]);
        }
        const dx = current.x-track[0].x, dy = current.y-track[0].y, distance = Math.hypot(dx,dy);
        qualified = distance >= 0.004 && distance/Math.max(1,time-track[0].time) >= 0.0001;
        // Downward motion just after an impact is the ball falling, not a new throw.
        if (time-lastHit < fallWindow && dy > Math.abs(dx)) latched = true;
      }
      if (latched) return hit;
      if (track.length >= 3) {
        const bounce = outbound();
        if (bounce) return hit ?? impact(bounce,time);
      }
      if (candidate) {
        const index = track.indexOf(candidate);
        if (index < 0 || track.length-1 >= index+areaWindow) return hit ?? finish(time);
        return hit;
      }
      if (track.length < 3) return hit;
      const a = track.at(-3), b = track.at(-2);
      const dx = b.x-a.x, dy = b.y-a.y, nx = current.x-b.x, ny = current.y-b.y;
      const step = Math.hypot(dx,dy), nextStep = Math.hypot(nx,ny);
      const speed = step/Math.max(1,b.time-a.time);
      const nextSpeed = nextStep/Math.max(1,time-b.time);
      if (step >= 0.004 && speed >= 0.0001) {
        qualified = true;
        const turned = nextStep > 0 && (dx*nx + dy*ny)/(step*nextStep) < turnCos;
        if (turned || nextSpeed < speed*speedDrop) candidate = b;
      }
      return hit;
    }
  };
}

export function createFrameAnalyzer(width, height, config) {
  const detect = createDetector(width, height, config.corners, config.settings, config.color, config.projector, config.camera);
  const tracker = createTracker(config.settings.cooldown,homography(config.corners),true);
  let backgroundChange = null;
  return (rgba, time, displayChangedAt = null) => {
    const candidates = [];
    if (displayChangedAt !== null && time < displayChangedAt + 400) {
      detect(rgba,null,false,candidates);
      for (const candidate of candidates) {
        if (candidate.accepted) { candidate.accepted = false; candidate.reason = 'projector settling'; }
      }
      return {ball:null, hit:null, track:[], candidates};
    }
    const reset = displayChangedAt !== backgroundChange;
    if (reset) tracker.resetTrack();
    backgroundChange = displayChangedAt;
    const previous = tracker.track.at(-1);
    const ball = detect(rgba, previous && time-previous.time <= 150 ? previous : null,reset,candidates);
    if (!ball && candidates.some(c => c.reason === 'scene change')) tracker.resetTrack();
    const hit = tracker.update(ball, time);
    return {ball, hit, track:tracker.track, candidates,...(hit && {hitTrack:tracker.hitTrack,
      speed:estimateSpeed(tracker.hitTrack,hit.time,config.camera,config.settings.throwDistance,tracker.hitFirstTime)})};
  };
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let config, analyze, context, size, delivery = Promise.resolve();
  self.onmessage = ({ data }) => {
    if (data.config) {
      config = data.config;
      analyze = null;
      return;
    }
    const { frame, width, height, pixels, time, generation, displayChangedAt } = data;
    try {
      if (!analyze || size !== width+'x'+height) {
        size = width+'x'+height;
        analyze = createFrameAnalyzer(width,height,config);
        context = frame ? new OffscreenCanvas(width,height).getContext('2d',{willReadFrequently:true}) : null;
      }
      let rgba = pixels;
      if (frame) {
        context.drawImage(frame,0,0,width,height);
        rgba = context.getImageData(0,0,width,height).data;
      }
      const result = {generation,displayChangedAt,width,height,time,...analyze(rgba,time,displayChangedAt)};
      result.track = result.track.slice();
      const image = frame ? context.canvas.convertToBlob({type:'image/jpeg',quality:.68}) : data.jpeg;
      // Encoding may finish out of order. Analysis and capture continue on every frame.
      delivery = Promise.all([delivery,image]).then(([,jpeg]) => {
        if (!jpeg) throw new Error('Could not encode the camera frame.');
        self.postMessage({...result,jpeg});
      }).catch(error => self.postMessage({generation,error:error.message}));
    } catch (error) {
      self.postMessage({ generation, error: error.message });
    } finally {
      frame?.close();
    }
  };
}
