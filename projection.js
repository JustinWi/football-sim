import { inches, ringScores, targetRadius } from './vision.js';

export const CAST_NAMESPACE = 'urn:x-cast:com.fieldline.target';
const ringFills = ['#bccbff','#796ee2','#5753a7','#393c7c','#272d57'];

export function applyFill(root, fill) {
  root.dataset.fill = fill;
  root.style.setProperty('--fill',fill === '4:3' ? 4/3 : 16/9);
}

export function drawRings(svg, size) {
  const radius = targetRadius(size);
  svg.setAttribute('viewBox',[-size.width/2,-size.height/2,size.width,size.height].join(' '));
  svg.replaceChildren();
  for (let i = ringScores.length - 1; i >= 0; i--) {
    const circle = svg.ownerDocument.createElementNS(svg.namespaceURI,'circle');
    circle.setAttribute('r',radius*(i+1)/ringScores.length);
    circle.setAttribute('fill',ringFills[i]);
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

function fitSamples(samples, settings) {
  const count = samples.length;
  const mean = fn => samples.reduce((sum,p) => sum+fn(p),0)/count;
  const cx = mean(p => p.raw.x), cy = mean(p => p.raw.y);
  const tx = mean(p => p.actual.x), ty = mean(p => p.actual.y);
  let xx = 0, xy = 0, yy = 0, xu = 0, yu = 0, xv = 0, yv = 0;
  for (const {raw,actual} of samples) {
    const x = raw.x-cx, y = raw.y-cy, u = actual.x-tx, v = actual.y-ty;
    xx += x*x; xy += x*y; yy += y*y;
    xu += x*u; yu += y*u; xv += x*v; yv += y*v;
  }
  let model = 'shift', a = 1, b = 0, d = 0, e = 1;
  const epsilon = 1e-12; // Inclusive limits after conversion to and from normalized coordinates.
  if (xx+yy > epsilon*epsilon) {
    const cos = (xu+yv)/(xx+yy), sin = (xv-yu)/(xx+yy);
    const scale = Math.hypot(cos,sin);
    if (scale >= .8-epsilon && scale <= 1.25+epsilon && Math.abs(Math.atan2(sin,cos)) <= Math.PI/18+epsilon) {
      model = 'similarity'; a = e = cos; b = -sin; d = sin;
    }
  }
  const spread = axis => {
    const values = samples.map(p => p.raw[axis]);
    return Math.max(...values)-Math.min(...values);
  };
  const det = xx*yy-xy*xy;
  if (count >= 4 && det > epsilon*xx*yy && spread('x')/settings.width >= .3-epsilon && spread('y')/settings.height >= .3-epsilon) {
    // Centering makes the translation row independent in both 3x3 normal systems.
    const A = (yy*xu-xy*yu)/det, B = (xx*yu-xy*xu)/det;
    const D = (yy*xv-xy*yv)/det, E = (xx*yv-xy*xv)/det;
    const plus = Math.hypot(A+E,D-B), minus = Math.hypot(A-E,D+B);
    if (Math.abs(plus-minus)/2 >= .75-epsilon && (plus+minus)/2 <= 1.33+epsilon) {
      model = 'affine'; a = A; b = B; d = D; e = E;
    }
  }
  const c = tx-a*cx-b*cy, f = ty-d*cx-e*cy;
  const residuals = samples.map(({raw,actual}) => Math.hypot(a*raw.x+b*raw.y+c-actual.x,d*raw.x+e*raw.y+f-actual.y));
  const rms = {before:Math.sqrt(mean(p => (p.actual.x-p.raw.x)**2+(p.actual.y-p.raw.y)**2)),
    after:Math.sqrt(residuals.reduce((sum,r) => sum+r*r,0)/count)};
  return {fit:{model,count,params:[a,b,c,d,e,f],scale:Math.sqrt(Math.abs(a*e-b*d)),
    angle:Math.atan2(d-b,a+e)*180/Math.PI,offset:{x:c,y:f},rms,dropped:[]},residuals};
}

export function fitCorrections(pairs, settings) {
  if (!pairs.length) return {model:'none',count:0};
  const samples = pairs.map(p => ({raw:inches(p.raw,settings),actual:inches(p.actual,settings)}));
  const {fit,residuals} = fitSamples(samples,settings);
  if (samples.length >= 5) {
    const sorted = residuals.slice().sort((a,b) => a-b);
    const median = (sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2;
    const worst = sorted[sorted.length-1];
    if (worst > 3 && worst > 3*median) {
      const index = residuals.indexOf(worst);
      return {...fitSamples(samples.filter((_,i) => i !== index),settings).fit,dropped:[index]};
    }
  }
  return fit;
}

export function applyCorrection(fit, point, settings) {
  if (!fit || fit.model === 'none') return {x:point.x,y:point.y};
  const {x,y} = inches(point,settings), [a,b,c,d,e,f] = fit.params;
  return {x:(a*x+b*y+c)/settings.width+.5,y:.5-(d*x+e*y+f)/settings.height};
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

export function projectionState({mode, fill, settings, hits, totalScore, hitCount, totalDistance, prompt}) {
  const newest = hits.length ? hits[hits.length - 1] : null;
  const speed = s => s ? {mph:s.mph ?? null, reason:s.reason ?? null, method:s.method ?? null,
    confidence:s.confidence ?? null, throwFps:s.throwFps ?? null} : null;
  return {type:'state', mode, fill, width:settings.width, height:settings.height,
    ...(prompt && {prompt:{id:prompt.id,distance:prompt.distance}}),
    hits:hits.map(h => ({id:h.id, point:{x:h.point.x, y:h.point.y},
      ...(h.off && {off:true}), ...(h.moved && {moved:true})})),
    newest:newest ? {distance:newest.distance, score:newest.score, speed:speed(newest.speed)} : null,
    score:totalScore, throws:hitCount, average:hitCount ? totalDistance/hitCount : null};
}

const promptText = p => 'Throw '+p.id+' · '+p.distance.toFixed(1)+' in';
const pointsText = hit => !hit ? '' : hit.score ? '+'+hit.score+(hit.score === 1 ? ' point' : ' points') : 'Miss · 0 points';

export function paintProjection(doc, state) {
  const $ = id => doc.getElementById(id);
  const newest = state.newest;
  drawMarkers($('projected-markers'),state.hits);
  $('projected-distance').textContent = newest ? newest.distance.toFixed(1) : '—';
  renderSpeed($('projected-speed'),newest?.speed);
  $('projected-points').textContent = pointsText(newest);
  if ($('calib-prompt')) {
    $('calib-prompt').hidden = !state.prompt;
    if (state.prompt) $('calib-prompt-text').textContent = promptText(state.prompt);
  }
  $('projected-score').textContent = state.score;
  $('projected-throws').textContent = state.throws;
  $('projected-average').textContent = state.average === null ? '—' : state.average.toFixed(1);
}

export function paintProjectionCanvas(ctx, state, w, h) {
  const ratio = state.fill === '4:3' ? 4/3 : state.fill === '16:9' ? 16/9 : w/h;
  const width = Math.min(w,h*ratio), height = Math.min(h,w/ratio);
  const left = (w-width)/2, top = (h-height)/2, cx = w/2, cy = h/2, unit = Math.min(w,h)/100;
  function rect(x,y,rw,rh,color) {
    ctx.fillStyle = color; ctx.fillRect(x,y,rw,rh);
  }
  function label(value,x,y,size,color,align = 'center') {
    ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = 'middle';
    ctx.font = 'bold '+size+'px monospace'; ctx.fillText(String(value),x,y);
  }
  function disk(x,y,rx,ry,fill,stroke,weight) {
    ctx.beginPath();
    if (Math.abs(rx-ry) < .001) ctx.arc(x,y,rx,0,2*Math.PI);
    else {
      // SVG preserveAspectRatio="none" stretches the rings on mismatched walls.
      ctx.moveTo(x+rx,y);
      for (let i = 1; i <= 180; i++) {
        const angle = i*Math.PI/90;
        ctx.lineTo(x+rx*Math.cos(angle),y+ry*Math.sin(angle));
      }
    }
    ctx.fillStyle = fill; ctx.fill();
    ctx.strokeStyle = stroke; ctx.lineWidth = weight; ctx.stroke();
  }
  function frameMarks() {
    const edge = .03*Math.min(width,height);
    rect(left,top,width,edge,'white'); rect(left,top+height-edge,width,edge,'white');
    rect(left,top,edge,height,'white'); rect(left+width-edge,top,edge,height,'white');
    for (const sx of [0,1]) for (const sy of [0,1]) {
      const x = left+width*(sx ? .883 : .017), y = top+height*(sy ? .82 : .03);
      rect(x,y+sy*(height*.15-5),width*.1,5,'white');
      rect(x+sx*(width*.1-5),y,5,height*.15,'white');
    }
  }
  ctx.save();
  rect(0,0,w,h,'black');
  if (state.mode === 'corners') frameMarks();
  else if (state.mode !== 'projector') label('Fieldline',cx,cy,5*unit,'#a4aba2');
  else {
    rect(left,top,width,height,'#303030');
    const radius = targetRadius(state), rx = radius*width/state.width, ry = radius*height/state.height;
    for (let i = ringScores.length-1; i >= 0; i--) {
      const fraction = (i+1)/ringScores.length;
      disk(cx,cy,rx*fraction,ry*fraction,ringFills[i],'#a5aad1',1.25);
      label(ringScores[i],cx+(i ? rx*(i+.5)/ringScores.length : 0),cy,.085*ry,i ? '#e5e7ff' : '#24264a');
    }
    state.hits.forEach((hit,i) => {
      if (hit.off) return;
      const last = i === state.hits.length-1;
      const x = left+width*Math.max(0,Math.min(1,hit.point.x)), y = top+height*Math.max(0,Math.min(1,hit.point.y));
      const r = last ? Math.min(42,Math.max(17,4*unit)) : Math.min(20,Math.max(9,1.8*unit));
      if (last) disk(x,y,r+2,r+2,'#3b2044','#3b2044',2);
      disk(x,y,r,r,last ? '#ffc7ec' : '#211b3b',last ? 'white' : '#ffb8e4',last ? 3 : 2);
      if (hit.moved) {
        ctx.lineWidth = 2; ctx.strokeStyle = '#7bffb0';
        for (let j = 0; j < 16; j++) {
          ctx.beginPath(); ctx.arc(x,y,r+4,j*Math.PI/8,(j+.6)*Math.PI/8); ctx.stroke();
        }
      }
      label(hit.id,x,y,r,last ? '#26142a' : 'white');
    });
    frameMarks();
    const x = left+width*.04, y = top+height*.06, muted = '#d0d2ec';
    label('From center',x,y+1.5*unit,2.5*unit,muted,'left');
    const distance = state.newest ? state.newest.distance.toFixed(1) : '—';
    label(distance,x,y+10*unit,12*unit,'white','left');
    label('in',x+ctx.measureText(distance).width+unit,y+13*unit,4*unit,'white','left');
    label(pointsText(state.newest),x,y+18*unit,2.5*unit,muted,'left');
    const speed = state.newest?.speed;
    if (speed) {
      const value = speed.mph === null ? speed.reason : speed.mph.toFixed(1)+' mph'+(speed.method === 'time of flight' ? ' (lower bound)' : '');
      label('Experimental speed: '+value+' '+speed.confidence+(speed.throwFps >= 200 ? ' · 240 fps throw' : ''),x,y+21*unit,2.5*unit,muted,'left');
    }
    const stats = [['Score',state.score],['Throws',state.throws],['Average distance',state.average === null ? '—' : state.average.toFixed(1)+' in']];
    const bottom = top+.95*height;
    let col = x+2.5*unit;
    for (const [title,value] of stats) {
      ctx.font = 'bold '+(2.5*unit)+'px monospace';
      const titleWidth = ctx.measureText(title).width;
      ctx.font = 'bold '+(6*unit)+'px monospace';
      const span = Math.max(titleWidth,ctx.measureText(String(value)).width)+4*unit;
      rect(col-2.5*unit,bottom-13*unit,span,13*unit,'#101329');
      label(title,col,bottom-10*unit,2.5*unit,muted,'left');
      label(value,col,bottom-4.5*unit,6*unit,'white','left');
      col += span;
    }
    if (state.prompt) {
      const value = promptText(state.prompt), size = 9*unit, py = top+height*.31;
      ctx.font = 'bold '+size+'px monospace';
      const span = ctx.measureText(value).width+2*unit;
      rect(cx-span/2,py-size*.65,span,size*1.3,'#101010');
      label(value,cx,py,size,'white');
    }
  }
  ctx.restore();
}
