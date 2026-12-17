import { inches, ringScores, targetRadius } from './vision.js';

export const CAST_NAMESPACE = 'urn:x-cast:com.fieldline.target';

export function applyFill(root, fill) {
  root.dataset.fill = fill;
  root.style.setProperty('--fill',fill === '4:3' ? 4/3 : 16/9);
}

export function drawRings(svg, size) {
  const radius = targetRadius(size);
  svg.setAttribute('viewBox',[-size.width/2,-size.height/2,size.width,size.height].join(' '));
  svg.replaceChildren();
  const fills = ['#bccbff','#796ee2','#5753a7','#393c7c','#272d57'];
  for (let i = ringScores.length - 1; i >= 0; i--) {
    const circle = svg.ownerDocument.createElementNS(svg.namespaceURI,'circle');
    circle.setAttribute('r',radius*(i+1)/ringScores.length);
    circle.setAttribute('fill',fills[i]);
    svg.append(circle);
    const label = svg.ownerDocument.createElementNS(svg.namespaceURI,'text');
    label.setAttribute('x',i ? radius*(i+0.5)/ringScores.length : 0);
    label.setAttribute('font-size',radius*0.085);
    label.setAttribute('fill',i ? '#e5e7ff' : '#24264a');
    label.textContent = ringScores[i];
    svg.append(label);
  }
}

export function drawMarkers(container, hits) {
  // Pin off-screen misses to the nearest edge; retain the measured distance.
  const percent = n => Math.min(100,Math.max(0,n*100))+'%';
  container.replaceChildren(...hits.map(hit => {
    const mark = container.ownerDocument.createElement('span');
    mark.className = 'marker'; mark.textContent = hit.id;
    mark.dataset.id = hit.id;
    if (hit.off) mark.classList.add('off');
    if (hit.moved) mark.classList.add('moved');
    mark.style.left = percent(hit.point.x); mark.style.top = percent(hit.point.y);
    return mark;
  }));
}

export function diagnoseCorrections(pairs, settings) {
  const count = pairs.length;
  let verdict = 'Move 3+ throws to diagnose.';
  if (!count) return {count,offset:{x:null,y:null},scale:{x:null,y:null},
    rms:{raw:null,afterShift:null,afterScale:null},verdict};

  const samples = pairs.map(p => ({d:inches(p.detected,settings),a:inches(p.actual,settings)}));
  const mean = fn => samples.reduce((sum,p) => sum + fn(p),0)/count;
  const offset = {}, scale = {}, center = {};
  for (const axis of ['x','y']) {
    center[axis] = mean(p => p.d[axis]);
    const actualCenter = mean(p => p.a[axis]);
    offset[axis] = actualCenter - center[axis];
    const values = samples.map(p => p.d[axis]);
    scale[axis] = Math.max(...values) - Math.min(...values) < 2 ? null :
      mean(p => (p.d[axis]-center[axis])*(p.a[axis]-actualCenter)) /
      mean(p => (p.d[axis]-center[axis])**2);
  }
  const rms = residual => Math.sqrt(mean(p => residual(p,'x')**2 + residual(p,'y')**2));
  const error = (p,k) => p.a[k]-p.d[k];
  const shifted = (p,k) => error(p,k)-offset[k];
  const raw = rms(error), afterShift = rms(shifted);
  const afterScale = rms((p,k) => shifted(p,k)-((scale[k] ?? 1)-1)*(p.d[k]-center[k]));
  if (count >= 3) {
    if (raw < 2) verdict = 'Detections are within 2 in.';
    else if (Object.values(scale).some(s => s !== null && Math.abs(s-1) > 0.15) && afterScale < 0.6*afterShift) {
      verdict = `Proportion: X ×${(scale.x ?? 1).toFixed(1)}, Y ×${(scale.y ?? 1).toFixed(1)}. Check width, height and corners.`;
    } else if (afterShift < 0.5*raw) {
      const directions = [];
      if (Math.abs(offset.x) >= 0.5) directions.push(Math.abs(offset.x).toFixed(1)+' in '+(offset.x > 0 ? 'left' : 'right'));
      if (Math.abs(offset.y) >= 0.5) directions.push(Math.abs(offset.y).toFixed(1)+' in '+(offset.y < 0 ? 'high' : 'low'));
      verdict = 'Shift: detections '+directions.join(', ')+'. Set corners again.';
    } else verdict = `Angle: error varies by spot (${afterScale.toFixed(1)} in RMS). Likely camera angle or bounce timing.`;
  }
  const round = n => n === null ? null : Math.round(n*10)/10 || 0;
  return {count,offset:{x:round(offset.x),y:round(offset.y)},scale:{x:round(scale.x),y:round(scale.y)},
    rms:{raw:round(raw),afterShift:round(afterShift),afterScale:round(afterScale)},verdict};
}

export function renderSpeed(container, speed) {
  container.replaceChildren();
  if (!speed) return;
  const value = speed.mph === null ? speed.reason : speed.mph.toFixed(1)+' mph'+
    (speed.method === 'time of flight' ? ' (lower bound)' : '');
  const tag = container.ownerDocument.createElement('small');
  tag.className = 'speed-confidence';
  tag.textContent = speed.confidence;
  tag.setAttribute('aria-label','Confidence '+speed.confidence);
  container.append('Experimental speed: '+value+' ',tag);
  if (speed.throwFps >= 200) container.append(' · 240 fps throw');
}

export function projectionState({mode, fill, settings, hits, totalScore, hitCount, totalDistance}) {
  const newest = hits.length ? hits[hits.length - 1] : null;
  const speed = s => s ? {mph:s.mph ?? null, reason:s.reason ?? null, method:s.method ?? null,
    confidence:s.confidence ?? null, throwFps:s.throwFps ?? null} : null;
  return {type:'state', mode, fill, width:settings.width, height:settings.height,
    hits:hits.map(h => ({id:h.id, point:{x:h.point.x, y:h.point.y},
      ...(h.off && {off:true}), ...(h.moved && {moved:true})})),
    newest:newest ? {distance:newest.distance, score:newest.score, speed:speed(newest.speed)} : null,
    score:totalScore, throws:hitCount, average:hitCount ? totalDistance/hitCount : null};
}

export function paintProjection(doc, state) {
  const $ = id => doc.getElementById(id);
  const newest = state.newest;
  drawMarkers($('projected-markers'),state.hits);
  $('projected-distance').textContent = newest ? newest.distance.toFixed(1) : '—';
  renderSpeed($('projected-speed'),newest?.speed);
  $('projected-points').textContent = newest ? (newest.score ? '+'+newest.score+(newest.score === 1 ? ' point' : ' points') : 'Miss · 0 points') : '';
  $('projected-score').textContent = state.score;
  $('projected-throws').textContent = state.throws;
  $('projected-average').textContent = state.average === null ? '—' : state.average.toFixed(1);
}
