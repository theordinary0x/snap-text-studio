// The document remains untouched. The editor composites this cropped RGBA
// patch under its text layers for both live preview and export.
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const hex = rgb => "#" + rgb.map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("");
const channels = [0, 1, 2];

function quantile(values, q) {
  values.sort((a, b) => a - b);
  return values[Math.floor((values.length - 1) * q)] || 0;
}

function level(hist, n, fraction) {
  let count = 0;
  for (let i = 0; i < 256; i++) {
    count += hist[i];
    if (count >= fraction * n) return i;
  }
  return 255;
}

// Least squares on the exposed border. Trim stray strokes before refitting,
// especially when another word is just one or two pixels outside the selection.
function fitBorder(samples, data, w) {
  const avg = (points, read) => points.reduce((a, i) => a + read(i), 0) / points.length;
  const median = channels.map(c => quantile(samples.map(i => data[4*i+c]), 0.5));
  let plane = median.map(v => [v, 0, 0]);
  const error = i => {
    const x = i % w, y = Math.floor(i / w);
    let d = 0;
    for (let c = 0; c < 3; c++) {
      const p = plane[c];
      d = Math.max(d, Math.abs(data[4*i+c] - p[0] - p[1]*x - p[2]*y));
    }
    return d;
  };
  for (let pass = 0; pass < 4; pass++) {
    const cutoff = Math.max(1.5, quantile(samples.map(error), 0.55) * 1.85);
    const good = samples.filter(i => error(i) <= cutoff);
    if (good.length < 4) break;
    const mx = avg(good, i => i % w), my = avg(good, i => Math.floor(i / w));
    const x = i => i % w - mx, y = i => Math.floor(i / w) - my;
    const xx = avg(good, i => x(i)**2), yy = avg(good, i => y(i)**2);
    const xy = avg(good, i => x(i)*y(i)), det = xx*yy - xy*xy;
    plane = channels.map(c => {
      const v = i => data[4*i+c];
      const vx = avg(good, i => v(i)*x(i)), vy = avg(good, i => v(i)*y(i));
      const a = det > 1e-6 ? (vx*yy - vy*xy)/det : vx/(xx || 1);
      const b = det > 1e-6 ? (vy*xx - vx*xy)/det : vy/(yy || 1);
      return [avg(good, v) - a*mx - b*my, a, b];
    });
  }
  const residual = samples.map(error);
  const spread = Math.max(...channels.map(c => {
    const m = avg(samples, i => data[4*i+c]);
    return Math.sqrt(avg(samples, i => (data[4*i+c]-m)**2));
  }));
  return { plane, spread, p92: quantile(residual, 0.92), typical: quantile(residual, 0.5) };
}

// Preserve a divider only if both exposed ends and gaps between letters
// support it. A single neighboring glyph should never be extended as a line.
function continueRules(src, model, w, h, left, top, right, bottom) {
  let changed = false;
  function pass(a, b, start, stop, span, across, step) {
    if (start < 4 || span - stop < 4) return;
    for (let line = a; line < b; line++) {
      const at = t => 4*(line*across + t*step);
      const mean = t => channels.map(c =>
        (src[at(t)+c] + src[at(t+1)+c] + src[at(t+2)+c]) / 3);
      const l = mean(start-4), r = mean(stop+1);
      if (!channels.some(c => Math.abs(l[c]-model[at(start-3)+c]) > 3 &&
          Math.abs(r[c]-model[at(stop+2)+c]) > 3)) continue;
      const value = (t, c) => l[c] + (r[c]-l[c])*(t-start+3)/(stop-start+5);
      const matches = t => channels.every(c => Math.abs(src[at(t)+c]-value(t,c)) < 3);
      if (![start-4,start-2,stop+1,stop+3].every(matches)) continue;
      let support = 0, original = 0;
      for (let t = start; t < stop; t++) {
        if (matches(t)) support++;
        if (channels.every(c => Math.abs(src[at(t)+c]-model[at(t)+c]) < 3)) original++;
      }
      // Parallel stems on both sides of a short selection can otherwise fit
      // the same line. The exposed background between them rules this out.
      if (support < (stop-start)*0.18 || original > (stop-start)*0.1) continue;
      for (let t = start; t < stop; t++) {
        for (let c = 0; c < 3; c++) model[at(t)+c] = value(t,c);
      }
      changed = true;
    }
  }
  pass(top, bottom, left, right, w, w, 1);
  pass(left, right, top, bottom, h, 1, w);
  return changed;
}

function grow(distance, w, h) {
  // Approximate Euclidean distance in two passes, independent of the radius.
  for (const step of [1, -1]) {
    for (let i = step === 1 ? 0 : w*h-1; i >= 0 && i < w*h; i += step) {
      const x = i%w, prev = i-step*w;
      const back = x-step >= 0 && x-step < w;
      if (back) distance[i] = Math.min(distance[i], distance[i-step]+1);
      if (prev >= 0 && prev < w*h) {
        let d = Math.min(distance[i], distance[prev]+1);
        if (back) d = Math.min(d, distance[prev-step]+Math.SQRT2);
        if (x+step >= 0 && x+step < w) d = Math.min(d, distance[prev+step]+Math.SQRT2);
        distance[i] = d;
      }
    }
  }
}

function protectNeighbors(ink, inside, w, h, queue) {
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] !== 1) continue;
    let length = 1, count = 0;
    queue[0] = i;
    ink[i] = 2;
    for (let head = 0; head < length; head++) {
      const j = queue[head], x = j%w;
      count += inside[j];
      for (let ny = j-w; ny <= j+w; ny += w) {
        if (ny < 0 || ny >= w*h) continue;
        for (let k = ny - (x > 0); k <= ny + (x < w-1); k++) {
          if (ink[k] !== 1) continue;
          ink[k] = 2;
          queue[length++] = k;
        }
      }
    }
    if (count*3 < length) {
      for (let j = 0; j < length; j++) ink[queue[j]] = 3;
    }
  }
}

// Local browser fallback for textured fills. Propagate the surrounding
// colors inward instead of replacing the entire box with its average.
function spreadEdges(src, model, distance, w, h, soft) {
  const queue = new Int32Array(w*h);
  let tail = 0;
  for (let i = 0; i < w*h; i++) {
    if (distance[i] <= 0) continue;
    for (let c = 0; c < 3; c++) model[4*i+c] = src[4*i+c];
    if ((i%w && !distance[i-1]) || (i%w < w-1 && !distance[i+1]) ||
        (i >= w && !distance[i-w]) || (i+w < w*h && !distance[i+w])) queue[tail++] = i;
  }
  for (let head = 0; head < tail; head++) {
    const i = queue[head];
    for (const j of [i-w,i+w,i-1,i+1]) {
      if (j < 0 || j >= w*h || distance[j] || Math.abs(i%w-j%w) > 1) continue;
      let n = 0, r = 0, g = 0, b = 0;
      for (let y = j-w; y <= j+w; y += w) {
        if (y < 0 || y >= w*h) continue;
        for (let k = y - (j%w>0); k <= y + (j%w < w-1); k++) {
          if (!distance[k]) continue;
          const weight = soft ? 1 : (distance[k] === 1 ? 3 : 1);
          n += weight;
          r += weight*model[4*k]; g += weight*model[4*k+1]; b += weight*model[4*k+2];
        }
      }
      model[4*j] = r/n; model[4*j+1] = g/n; model[4*j+2] = b/n;
      distance[j] = 2;
      queue[tail++] = j;
    }
  }
}

// The distance field is no longer needed, so reusing its storage is safe.
// Only use for automatic upright, solid or gradient JPEG repairs.
function protectOuterInk(model, inside, residual, ink, distance, w, h, left, top, right, bottom) {
  const queue = new Int32Array(distance.buffer);
  let tail = 0;
  // Ringing can join adjacent glyphs. Start well outside the selection so a
  // slightly clipped stem has no strong seed of its own.
  for (let i = 0; i < w*h; ++i) {
    if (inside[i] || residual[i] < 40) continue;
    const x = i % w, y = Math.floor(i/w);
    if (x > left-4 && x < right+3 && y > top-4 && y < bottom+3) continue;
    queue[tail++] = i;
    ink[i] = 4;
  }
  for (let head = 0; head < tail; ++head) {
    const i = queue[head], x = i % w;
    model[4*i+3] = 0;
    for (let row = i-w; row <= i+w; row += w) {
      if (row < 0 || row >= w*h) continue;
      for (let j = row-(x > 0); j <= row+(x < w-1); ++j) {
        if (inside[j] || ink[j] === 4 || residual[j] < 7) continue;
        // Protect one antialiased pixel around strong edges, but never let a
        // weak trail connect one character to the next.
        model[4*j+3] = 0;
        if (residual[j] >= 25) {
          ink[j] = 4;
          queue[tail++] = j;
        }
      }
    }
  }
}

/** Synchronous, in native image pixels. Does not change the source canvas. */
export function repair(ctx, region) {
  const { box } = region;
  const angle = (Number(region.angleDeg) || 0)*Math.PI/180;
  const mode = ["solid","gradient","telea","ns"].includes(region.mode) ? region.mode : "auto";
  const rect = region.eraseScope === "rect";
  const maskDilate = clamp(Math.round(region.maskDilate ?? 2),0,10);
  const pad = clamp(Math.round(region.pad ?? 6),2,28);
  const feather = clamp(region.feather ?? 1,0,6);
  const thresholdBias = clamp(region.thresholdBias ?? 0,-40,40);
  const addNoise = region.addNoise !== false;
  let custom = String(region.bgColorOverride || "").trim().replace(/^#/, "");
  if (custom.length === 3) custom = custom.replace(/./g,"$&$&");
  const override = /^[0-9a-f]{6}$/i.test(custom) ? "#" + custom : null;
  const cs = Math.cos(angle), sn = Math.sin(angle);
  const cx = box.x + box.w/2, cy = box.y + box.h/2;
  const rw = (Math.abs(cs)*box.w + Math.abs(sn)*box.h)/2;
  const rh = (Math.abs(sn)*box.w + Math.abs(cs)*box.h)/2;
  const margin = Math.max(pad, maskDilate + Math.ceil(feather*2) + 1);
  const x0 = clamp(Math.floor(cx-rw)-margin,0,ctx.canvas.width-1);
  const y0 = clamp(Math.floor(cy-rh)-margin,0,ctx.canvas.height-1);
  const w = clamp(Math.ceil(cx+rw)+margin-x0,1,ctx.canvas.width-x0);
  const h = clamp(Math.ceil(cy+rh)+margin-y0,1,ctx.canvas.height-y0);
  const src = ctx.getImageData(x0,y0,w,h).data;
  const patch = ctx.createImageData(w,h), model = patch.data;
  const inside = new Uint8Array(w*h), border = [];
  let area = 0, left = w, right = 0, top = h, bottom = 0;
  const stride = Math.max(1,Math.ceil((w+h)*pad/4096));
  let scanned = 0;
  for (let i = 0; i < w*h; i++) {
    const x = i%w, y = Math.floor(i/w);
    const dx = x + x0 + 0.5-cx, dy = y + y0 + 0.5-cy;
    const d = Math.max(Math.abs(dx*cs+dy*sn)-box.w/2, Math.abs(dy*cs-dx*sn)-box.h/2);
    if (d <= 0) {
      inside[i] = 1;
      area++;
      left = Math.min(left,x); right = Math.max(right,x+1);
      top = Math.min(top,y); bottom = Math.max(bottom,y+1);
    } else if (d <= pad && src[4*i+3] > 0 && scanned++ % stride === 0) border.push(i);
  }
  // Selections covering the image have no outer ring to sample.
  if (border.length < 6) {
    for (let i = 0; i < w*h; i += Math.max(1, Math.ceil(w*h/4096))) border.push(i);
  }
  const {plane,spread,p92,typical} = fitBorder(border,src,w);
  const paper = plane.map(([c,a,b]) => c+a*w/2+b*h/2);
  const fill = override ? channels.map(c => parseInt(override.slice(1+2*c,3+2*c),16)) : paper;
  const range = Math.max(...plane.map(([,a,b]) => Math.abs(a)*2*rw+Math.abs(b)*2*rh));
  let effectiveMode = mode;
  if (mode === "auto") {
    if (override) effectiveMode = "solid";
    else if (typical > 8) effectiveMode = "telea";
    else effectiveMode = range > 1.5 ? "gradient" : "solid";
  }
  for (let i = 0; i < w*h; i++) {
    const x = i%w, y = Math.floor(i/w);
    for (let c = 0; c < 3; c++) {
      const p = plane[c];
      model[4*i+c] = p[0]+p[1]*x+p[2]*y;
    }
  }
  const structured = area > 0 && mode === "auto" && !rect && !override &&
    typical < 2 && spread > 0.5 && continueRules(src,model,w,h,left,top,right,bottom);
  const residual = new Uint8Array(w*h), hist = new Uint32Array(256);
  for (let i = 0; i < w*h; i++) {
    const k = 4*i;
    residual[i] = src[k+3] ? Math.max(Math.abs(src[k]-model[k]),
      Math.abs(src[k+1]-model[k+1]), Math.abs(src[k+2]-model[k+2])) : 0;
    if (inside[i]) hist[residual[i]]++;
  }
  const contrast = level(hist,area,0.99);
  const floor = typical < 1 && contrast < 15 ? 3 : Math.max(5, Math.min(30,typical*2.5));
  const cutoff = Math.max(2, Math.max(floor, Math.min(48,contrast*0.2)) + thresholdBias);
  const ink = new Uint8Array(w*h);
  const smooth = typical < 1.2 && mode === "auto" && !override && !rect;
  const weak = smooth ? Math.min(cutoff,3) : cutoff;
  for (let i = 0; i < w*h; i++) ink[i] = residual[i] >= weak;
  // Reuse the component queue for the distance field on large selections.
  const distance = new Float32Array(w*h);
  if (!rect) protectNeighbors(ink,inside,w,h,new Int32Array(distance.buffer));
  distance.fill(1e6);
  let count = 0, xMin = w, yMin = h, xMax = 0, yMax = 0;
  const colors = channels.map(() => new Uint32Array(256));
  let samples = 0;
  for (let i = 0; i < w*h; i++) {
    if (!inside[i] || (!rect && (ink[i] !== 2 || residual[i] < cutoff))) continue;
    distance[i] = 0;
    const x = i%w, y = Math.floor(i/w);
    xMin = Math.min(xMin,x); xMax = Math.max(xMax,x);
    yMin = Math.min(yMin,y); yMax = Math.max(yMax,y);
    count++;
    if (residual[i] >= Math.max(cutoff,contrast*0.94)) {
      for (let c = 0; c < 3; c++) colors[c][src[4*i+c]]++;
      samples++;
    }
  }
  const color = samples ? hex(colors.map(hist => level(hist,samples,0.5)))
    : (paper[0]*0.299+paper[1]*0.587+paper[2]*0.114 > 130 ? "#111111" : "#ffffff");
  const inkBox = count ? { x:x0+xMin,y:y0+yMin,w:xMax-xMin+1,h:yMax-yMin+1 } : null;
  if (count) grow(distance,w,h);
  const local = effectiveMode === "telea" || effectiveMode === "ns";
  const noiseSigma = typical < 1.2 || local ? 0 : Math.min(3,typical*0.75);
  let seed = (x0*73856093 ^ y0*19349663 ^ w*83492791) >>> 0;
  let l = w, t = h, r = -1, b = -1;
  for (let i = 0; i < w*h; i++) {
    const k = i*4, x = i%w, y = Math.floor(i/w);
    let fringe = distance[i]-maskDilate;
    if (smooth && maskDilate && ink[i] === 2 && fringe <= 4) {
      // OCR occasionally clips an entire baseline row. Its far end can be
      // several pixels from the nearest interior stroke, even on a tiny glyph.
      const rim = !inside[i] && x >= left-1 && x <= right && y >= top-1 && y <= bottom;
      if (rim || residual[i] <= 65) fringe = 0;
    }
    const protectedInk = !rect && (ink[i] === 3 || (!inside[i] && !ink[i] && residual[i] > 2));
    const grain = !rect && noiseSigma && !ink[i] && residual[i] < 2*typical;
    if (protectedInk || grain || fringe > feather*2 || !src[k+3]) {
      distance[i] = 1;
      continue;
    }
    model[k+3] = fringe <= 0 ? 255 : 128*Math.exp(-0.5*(fringe/feather)**2);
    distance[i] = 0;
    if (!local) {
      let noise = 0;
      if (addNoise && noiseSigma) {
        seed = (Math.imul(seed,1664525)+1013904223) >>> 0;
        noise = (seed/4294967296-0.5)*noiseSigma*Math.sqrt(12);
      }
      for (let c = 0; c < 3; c++) {
        model[k+c] = (effectiveMode === "solid" && !structured ? fill[c] : model[k+c]) + noise;
      }
    }
    l = Math.min(l,x); r = Math.max(r,x);
    t = Math.min(t,y); b = Math.max(b,y);
  }
  if (local && r >= l) spreadEdges(src,model,distance,w,h,effectiveMode === "ns");
  if (region.jpegQuality && !rect && !override && mode === "auto" && !angle && r >= l &&
      (effectiveMode === "solid" || effectiveMode === "gradient")) {
    protectOuterInk(model, inside, residual, ink, distance, w, h, left, top, right, bottom);
  }
  if (r < l) l = r = t = b = 0;
  const canvas = document.createElement("canvas");
  canvas.width = r-l+1; canvas.height = b-t+1;
  canvas.getContext("2d").putImageData(patch,-l,-t);
  const erase = {
    mode, eraseScope: rect ? "rect" : "ink", maskDilate, pad, feather, thresholdBias,
    bgColorOverride: override, addNoise, effectiveMode, bgColor: hex(fill),
    patchX: x0+l, patchY: y0+t, patchW: canvas.width, patchH: canvas.height,
    patchDataUrl: canvas.toDataURL("image/png"),
    backgroundModel: structured ? "structured" : null, inkBbox: inkBox,
    bgStd: +spread.toFixed(2), planeResidual: +p92.toFixed(2), noiseSigma: +noiseSigma.toFixed(2),
    maskCoverage: +(count/Math.max(1,area)).toFixed(4),
  };
  return { erase, color, inkBox };
}
