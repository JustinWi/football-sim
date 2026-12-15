// Shared by the browser worker and the Node tests. Image coordinates start at top left.
export const defaults = Object.freeze({
  width: 80, height: 51, threshold: 32, backgroundRate: 0.035,
  minArea: 0.0003, maxArea: 0.055, minElongation: 1, maxElongation: 4,
  hueTolerance: 24, cooldown: 1.5
});

export function project(matrix, { x, y }) {
  const w = matrix[6] * x + matrix[7] * y + 1;
  return { x: (matrix[0] * x + matrix[1] * y + matrix[2]) / w,
    y: (matrix[3] * x + matrix[4] * y + matrix[5]) / w };
}

export function homography(corners) {
  const target = [[0, 0], [1, 0], [1, 1], [0, 1]];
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

export function hue(r, g, b) {
  const max = Math.max(r, g, b), delta = max - Math.min(r, g, b);
  if (delta < 12 || delta < max * 0.16) return null;
  const sector = max === r ? (g-b)/delta : max === g ? 2+(b-r)/delta : 4+(r-g)/delta;
  return (360 + sector*60) % 360;
}

// Four-connected flood fill. Consume the reusable motion mask in place.
export function components(mask, width, height, queue = new Int32Array(mask.length)) {
  const blobs = [];
  for (let seed = 0; seed < mask.length; seed++) {
    if (!mask[seed]) continue;
    let head = 0, n = 1, sx = 0, sy = 0, xx = 0, yy = 0, xy = 0;
    let left = width, right = 0, top = height, bottom = 0;
    queue[0] = seed;
    mask[seed] = 0;
    while (head < n) {
      const p = queue[head++], x = p % width, y = Math.floor(p / width);
      sx += x; sy += y; xx += x*x; yy += y*y; xy += x*y;
      left = Math.min(left,x); right = Math.max(right,x);
      top = Math.min(top,y); bottom = Math.max(bottom,y);
      if (x && mask[p-1]) { mask[p-1] = 0; queue[n++] = p-1; }
      if (x+1 < width && mask[p+1]) { mask[p+1] = 0; queue[n++] = p+1; }
      if (y && mask[p-width]) { mask[p-width] = 0; queue[n++] = p-width; }
      if (y+1 < height && mask[p+width]) { mask[p+width] = 0; queue[n++] = p+width; }
    }
    const x = sx/n, y = sy/n;
    const a = xx/n-x*x, b = yy/n-y*y, c = xy/n-x*y;
    const spread = Math.hypot(a-b, 2*c);
    blobs.push({ x, y, area: n, left, right, top, bottom,
      elongation: Math.sqrt((a+b+spread+0.16)/(a+b-spread+0.16)) });
  }
  return blobs;
}

export function createDetector(width, height, corners, settings = defaults, color = null) {
  const n = width*height, bg = new Float32Array(3*n);
  const mask = new Uint8Array(n), queue = new Int32Array(n), inside = new Uint8Array(n);
  const matrix = homography(corners);
  let targetPixels = 0, ready = false;
  for (let i = 0; i < n; i++) {
    const p = project(matrix, { x: (i%width+0.5)/width, y: (Math.floor(i/width)+0.5)/height });
    if (p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) { inside[i] = 1; targetPixels++; }
  }
  return (rgba, previous = null) => {
    for (let i = 0; i < n; i++) {
      if (!inside[i]) continue;
      const s = i*4, d = i*3;
      const r = rgba[s], g = rgba[s+1], b = rgba[s+2];
      const dr = r-bg[d], dg = g-bg[d+1], db = b-bg[d+2];
      const moving = ready && Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db)) >= settings.threshold;
      const rate = ready ? settings.backgroundRate : 1;
      bg[d] += rate*dr; bg[d+1] += rate*dg; bg[d+2] += rate*db;
      if (!moving) continue;
      if (color !== null) {
        const h = hue(r,g,b), delta = Math.abs(h-color);
        if (h === null || Math.min(delta, 360-delta) > settings.hueTolerance) continue;
      }
      mask[i] = 1;
    }
    ready = true;
    let best = null, bestScore = -Infinity;
    for (const blob of components(mask, width, height, queue)) {
      const area = blob.area/targetPixels;
      if (area < settings.minArea || area > settings.maxArea ||
          blob.elongation < settings.minElongation || blob.elongation > settings.maxElongation) continue;
      const x = (blob.x+0.5)/width, y = (blob.y+0.5)/height;
      const score = previous ? Math.sqrt(area)/(0.025 + Math.hypot(x-previous.x, y-previous.y)) : area;
      if (score > bestScore) {
        bestScore = score;
        best = { x, y, box: [blob.left/width, blob.top/height,
          (blob.right-blob.left+1)/width, (blob.bottom-blob.top+1)/height] };
      }
    }
    return best;
  };
}

// Track normalized camera positions, with timestamps in milliseconds.
export function createTracker(cooldown = defaults.cooldown) {
  let track = [], lastHit = -Infinity, latched = false, qualified = false;
  function impact(point, time) {
    latched = true;
    if (time-lastHit < cooldown*1000) return null;
    lastHit = time;
    return point;
  }
  return {
    get track() { return track; },
    update(point, time) {
      const last = track.at(-1);
      let hit = null;
      if (last && (time-last.time > 150 || (point && Math.hypot(point.x-last.x,point.y-last.y) > 0.35))) {
        if (!latched && qualified) hit = impact(last,time);
        track = []; latched = false; qualified = false;
      }
      if (!point) return hit;
      const current = { x: point.x, y: point.y, time };
      track.push(current);
      if (track.length > 40) track.shift();
      if (track.length === 2) {
        const distance = Math.hypot(current.x-track[0].x,current.y-track[0].y);
        qualified = distance >= 0.004 && distance/Math.max(1,time-track[0].time) >= 0.0001;
      }
      if (track.length < 3 || latched) return hit;
      const a = track.at(-3), b = track.at(-2);
      const dx = b.x-a.x, dy = b.y-a.y, nx = current.x-b.x, ny = current.y-b.y;
      const speed = Math.hypot(dx,dy)/Math.max(1,b.time-a.time);
      const nextSpeed = Math.hypot(nx,ny)/Math.max(1,time-b.time);
      if (Math.hypot(dx,dy) >= 0.004 && speed >= 0.0001) {
        qualified = true;
        if (dx*nx + dy*ny < 0 || nextSpeed < speed*0.28) hit = impact(b,time);
      }
      return hit;
    }
  };
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let config, detect, tracker, context, size;
  self.onmessage = ({ data }) => {
    if (data.config) {
      config = data.config;
      detect = null;
      tracker = createTracker(config.settings.cooldown);
      return;
    }
    const { frame, width, height, pixels, time, generation } = data;
    try {
      if (!detect || size !== width+'x'+height) {
        size = width+'x'+height;
        detect = createDetector(width,height,config.corners,config.settings,config.color);
        context = frame ? new OffscreenCanvas(width,height).getContext('2d',{willReadFrequently:true}) : null;
      }
      let rgba = pixels;
      if (frame) {
        context.drawImage(frame,0,0,width,height);
        rgba = context.getImageData(0,0,width,height).data;
      }
      const ball = detect(rgba, tracker.track.at(-1));
      const hit = tracker.update(ball,time);
      self.postMessage({ generation, ball, hit, track: tracker.track });
    } catch (error) {
      self.postMessage({ generation, error: error.message });
    } finally {
      frame?.close();
    }
  };
}
