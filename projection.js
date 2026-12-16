import { ringScores, targetRadius } from './vision.js';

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
    mark.style.left = percent(hit.point.x); mark.style.top = percent(hit.point.y);
    return mark;
  }));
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
    hits:hits.map(h => ({id:h.id, point:{x:h.point.x, y:h.point.y}})),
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
