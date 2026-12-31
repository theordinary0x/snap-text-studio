/**
 * Compare antialiased glyph coverage in source-image pixels. Scores include BOTH
 * missing and extra ink. No downsample of small fonts or binary IoU at this stage.
 */
export function readContext(w, h) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return canvas.getContext("2d", { willReadFrequently: true });
}

function describe(data, w, h) {
  let left = w, top = h, right = -1, bottom = -1;
  let energy = 0, mx = 0, my = 0;
  for (let y = 0, k = 3; y < h; y++) {
    for (let x = 0; x < w; x++, k += 4) {
      const a = data[k];
      if (!a) continue;
      const e = a * a;
      energy += e;
      mx += x * e;
      my += y * e;
      if (a < 112) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (energy < 4 * 255 ** 2 || right < left || bottom < top) return null;
  return {
    data, w, h, energy, mx: mx / energy, my: my / energy,
    width: right - left + 1, height: bottom - top + 1, left, top,
  };
}

export function readReference(source, patch, layer, color) {
  const { erase, angleDeg, box } = layer;
  const { patchX: x, patchY: y, patchW: w, patchH: h } = erase;
  const bg = readContext(w, h);
  bg.drawImage(patch, 0, 0);
  const under = bg.getImageData(0, 0, w, h).data;
  const original = source.getImageData(x, y, w, h).data;
  const fg = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  // Project each RGB sample onto the segment between its own local background and
  // the estimated ink color. Works for light text, colored text and gentle ramps.
  for (let k = 0; k < original.length; k += 4) {
    const r = fg[0] - under[k], g = fg[1] - under[k+1], b = fg[2] - under[k+2];
    const norm = r*r + g*g + b*b;
    const dot = (original[k] - under[k]) * r + (original[k+1] - under[k+1]) * g
      + (original[k+2] - under[k+2]) * b;
    original[k+3] = norm < 36 ? 0 : under[k+3] * Math.min(1, Math.max(0, dot / norm));
  }
  const mask = describe(original, w, h);
  if (!mask || mask.width < 4 || mask.height < 6) return null;
  const raw = { ...mask, x, y, under, color };
  if (!angleDeg) return raw;

  // Estimate proportions in the line's coordinate system. The final score will
  // use the original, unresampled pixels (rotation can otherwise mimic blur).
  const rw = Math.ceil(box.w + 16), rh = Math.ceil(box.h + 16);
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  const angle = angleDeg * Math.PI / 180;
  bg.putImageData(new ImageData(original, w, h), 0, 0);
  const ctx = readContext(rw, rh);
  ctx.translate(rw / 2, rh / 2);
  ctx.rotate(-angle);
  ctx.drawImage(bg.canvas, x - cx, y - cy);
  const local = describe(ctx.getImageData(0, 0, rw, rh).data, rw, rh);
  return local && { ...local, x: cx - rw / 2, y: cy - rh / 2, color, raw, angle, cx, cy };
}

function overlap(a, b, dx, dy) {
  const x0 = Math.max(0, -dx), x1 = Math.min(b.w, a.w - dx);
  const y0 = Math.max(0, -dy), y1 = Math.min(b.h, a.h - dy);
  const ad = a.data, bd = b.data;
  let dot = 0;
  for (let y = y0; y < y1; y++) {
    let ai = 4 * ((y + dy) * a.w + x0 + dx) + 3;
    const end = ai + 4 * (x1 - x0);
    let bi = 4 * (y * b.w + x0) + 3;
    for (; ai < end; ai += 4, bi += 4) dot += ad[ai] * bd[bi];
  }
  return 2 * dot / (a.energy + b.energy);
}

function setType(ctx, spec) {
  ctx.font = (spec.nativeItalic ? "italic " : "") + spec.fontWeight + " "
    + spec.fontSize + "px " + spec.stack;
  ctx.letterSpacing = spec.letterSpacing + "px";
}

function paint(ctx, spec, text, x, y) {
  ctx.save();
  ctx.translate(x, y);
  ctx.transform(spec.scaleX, 0, -Math.tan(spec.slantDeg * Math.PI / 180), 1, 0, 0);
  if (spec.blurPx > 0) ctx.filter = "blur(" + spec.blurPx + "px)";
  ctx.fillText(text, 0, 0);
  ctx.restore();
}

export function makeProbe(ref, text) {
  const w = Math.ceil(ref.width * 1.4) + 24;
  const h = Math.ceil(ref.height * 1.5) + 24;
  const ctx = readContext(w, h);
  ctx.fillStyle = ref.color;

  function metrics(spec) {
    setType(ctx, spec);
    const m = ctx.measureText(text);
    return {
      left: m.actualBoundingBoxLeft,
      top: m.actualBoundingBoxAscent,
      width: m.actualBoundingBoxLeft + m.actualBoundingBoxRight,
      height: m.actualBoundingBoxAscent + m.actualBoundingBoxDescent,
    };
  }

  function compare(spec, phase = 0) {
    const m = metrics(spec);
    const width = m.width * spec.scaleX;
    if (width > w - 4 || m.height > h - 4 || width < ref.width * 0.65) return null;
    const origin = Math.round((w - width) / 2 + m.left * spec.scaleX) + phase;
    const baseline = Math.round((h - m.height) / 2 + m.top);
    ctx.clearRect(0, 0, w, h);
    paint(ctx, spec, text, origin, baseline);
    const probe = describe(ctx.getImageData(0, 0, w, h).data, w, h);
    if (!probe) return null;
    const ax = ref.left - probe.left + (ref.width - probe.width) / 2;
    const ay = ref.top - probe.top + (ref.height - probe.height) / 2;
    const mx = Math.round(ref.mx - probe.mx), my = Math.round(ref.my - probe.my);
    let dx = mx, dy = my, score = overlap(ref, probe, dx, dy);
    function test(x, y) {
      if (x === dx && y === dy) return;
      const s = overlap(ref, probe, x, y);
      if (s > score) { dx = x; dy = y; score = s; }
    }
    test(Math.round(ax), Math.round(ay));
    if (score > 0.66 && score < 0.975) {
      test(mx - 1, dy);
      test(mx + 1, dy);
      test(dx, my - 1);
      test(dx, my + 1);
    }
    return { score, x: ref.x + origin + dx, y: ref.y + baseline + dy, probe, dx, dy };
  }
  return { metrics, compare };
}

export function refineRotation(ref, text, leaders) {
  const { raw, cx, cy, angle } = ref;
  const { w, h } = raw;
  const ctx = readContext(w, h);
  ctx.fillStyle = ref.color;
  let best = null;

  function test(spec, x, y) {
    ctx.resetTransform();
    ctx.clearRect(0, 0, w, h);
    ctx.translate(cx - raw.x, cy - raw.y);
    ctx.rotate(angle);
    setType(ctx, spec);
    paint(ctx, spec, text, x - cx, y - cy);
    const probe = describe(ctx.getImageData(0, 0, w, h).data, w, h);
    if (!probe) return;
    const score = overlap(raw, probe, 0, 0);
    if (best && score <= best.fit.score) return;
    best = { spec, fit: { x, y, score, dx: 0, dy: 0, probe } };
  }

  for (const { spec, fit } of leaders) {
    const x = Math.round(fit.x - cx) + cx, y = Math.round(fit.y - cy) + cy;
    const size = Math.round(spec.fontSize);
    const variants = [spec];
    for (const fontSize of [size, size - 1, size + 1]) {
      variants.push({ ...spec, fontSize, scaleX: 1, letterSpacing: 0 });
    }
    for (const v of variants) {
      for (const dx of [0, -1, 1]) {
        for (const dy of [0, -1, 1]) test(v, x + dx, y + dy);
      }
      if (best?.fit.score >= 0.9998) return best;
    }
  }
  if (!best) return null;
  for (const step of [0.5, 0.25]) {
    const { spec, fit } = best;
    for (const dx of [-step, 0, step]) {
      for (const dy of [-step, 0, step]) {
        if (dx || dy) test(spec, fit.x + dx, fit.y + dy);
      }
    }
  }
  return best;
}

// Solve C = alpha * foreground + (1-alpha) * background for each color channel.
// The fit uses stroke interiors most heavily and rejects large changes on noisy backgrounds.
export function fitColor(ref, result, seed) {
  const { probe, dx, dy } = result;
  const sums = [0, 0, 0];
  let weight = 0;
  const solid = [];
  for (let y = Math.max(0, -dy); y < Math.min(probe.h, ref.h - dy); y++) {
    for (let x = Math.max(0, -dx); x < Math.min(probe.w, ref.w - dx); x++) {
      const a = probe.data[4 * (y * probe.w + x) + 3] / 255;
      if (a < 0.45) continue;
      const k = 4 * ((y + dy) * ref.w + x + dx);
      if (ref.under[k+3] < 240 || Math.abs(ref.data[k+3] / 255 - a) > 0.25) continue;
      if (a === 1) solid.push(k);
      weight += a * a;
      for (let c = 0; c < 3; c++) sums[c] += a * (ref.data[k+c] - (1-a) * ref.under[k+c]);
    }
  }
  if (weight < 8) return seed;
  // Thin stems sometimes leave only a few fully covered pixels. The original
  // color estimate then includes antialiased edges and is biased toward the paper.
  const rgb = solid.length >= (result.score > 0.99 ? 3 : 5)
    ? sums.map((_, c) => solid.map(k => ref.data[k+c]).sort((a,b) => a-b)[solid.length >> 1])
    : sums.map((v) => Math.max(0, Math.min(255, Math.round(v / weight))));
  const limit = result.score > 0.98 ? 45 : 6;
  if (rgb.some((v,i) => Math.abs(v - parseInt(seed.slice(i*2+1, i*2+3), 16)) > limit)) return seed;
  return "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
}
