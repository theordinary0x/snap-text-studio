// Pixel coordinates here refer to the original bitmap, never the scaled OCR input.
function scriptRuns(text) {
  if (!/[\u3400-\u9fff]/u.test(text) || !/[a-z0-9０-９]/iu.test(text)) return [];
  const chars = Array.from(text);
  const kinds = chars.map(ch => {
    if (/[\s()\[\]（）/·•：．％－＋，]/u.test(ch)) return null;
    return /[\u3400-\u9fff\u3000-\u303f]/u.test(ch) ? "cjk" : "ascii";
  });
  // Bind brackets to their contents and retain punctuation inside a number.
  let next = null;
  const following = kinds.map(() => null);
  for (let i = kinds.length - 1; i >= 0; --i) {
    following[i] = next;
    if (kinds[i]) next = kinds[i];
  }
  const runs = [];
  let space = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (/\s/u.test(ch)) { space += ch; continue; }
    const prev = runs[runs.length - 1];
    const left = prev?.kind, right = following[i];
    let kind = kinds[i];
    if (!kind) {
      if ("([（".includes(ch)) kind = right || left;
      else if (")]）".includes(ch)) kind = left || right;
      else if ("/·•".includes(ch)) kind = right === "cjk" ? right : left || right;
      else if (ch === "％") kind = left || right;
      else kind = left === "ascii" && right === "ascii" ? "ascii" : "cjk";
    }
    if (kind === left && prev) prev.text += space + ch;
    else runs.push({ kind, text: ch });
    space = "";
  }
  return runs;
}

// Estimate the local paper colour from above and below the line. Using the
// sides of a narrow overlap instead would sample the neighbouring glyphs.
function projection(ctx, box) {
  const x = Math.max(0, Math.floor(box.x)), y = Math.max(0, Math.floor(box.y));
  const w = Math.min(ctx.canvas.width, Math.ceil(box.x + box.w)) - x;
  const h = Math.min(ctx.canvas.height, Math.ceil(box.y + box.h)) - y;
  if (!(w >= 1 && h >= 4 && w <= 16384 && h <= 2048 && w * h <= 4000000)) return null;
  const above = Math.min(3, y), below = Math.min(3, ctx.canvas.height - y - h);
  const { data } = ctx.getImageData(x, y - above, w, h + above + below);
  const count = new Uint16Array(w);
  const links = new Uint16Array(w);
  const previous = new Int32Array(h).fill(-2);
  const top = new Uint16Array(w).fill(h), end = new Uint16Array(w);
  const median = values => values.sort((a,b) => a - b)[values.length >> 1];
  for (let start = 0; start < w; start += 16) {
    const stop = Math.min(w, start + 16);
    const samples = [[], [], [], []];
    const sampleRow = j => {
      for (let i = start; i < stop; i++) {
        const p = 4 * ((j + above) * w + i);
        for (let k = 0; k < 4; k++) samples[k].push(data[p + k]);
      }
    };
    for (let j = -above; j < 0; j++) sampleRow(j);
    for (let j = h; j < h + below; j++) sampleRow(j);
    if (!above && !below) {
      sampleRow(0);
      sampleRow(h - 1);
    }
    const [r, g, b, a] = samples.map(median);
    for (let j = 0; j < h; j++) {
      let p = 4 * ((j + above) * w + start);
      for (let i = start; i < stop; i++, p += 4) {
        const alpha = data[p + 3];
        if (Math.abs(alpha - a) < 13 && (!alpha ||
            Math.max(Math.abs(data[p] - r), Math.abs(data[p + 1] - g),
              Math.abs(data[p + 2] - b)) < 13)) continue;
        if (!count[i]++) top[i] = j;
        if (previous[j] === i - 1) links[i]++;
        previous[j] = i;
        end[i] = j + 1;
      }
    }
  }
  function bounds(lo, hi) {
    let l = hi, r = lo, t = h, b = 0, ink = 0;
    for (let i = Math.max(0, lo); i < Math.min(w, hi); i++) {
      if (!count[i]) continue;
      l = Math.min(l, i);
      r = i + 1;
      t = Math.min(t, top[i]);
      b = Math.max(b, end[i]);
      ink += count[i];
    }
    return { l, r, t, b, ink, height: Math.max(0, b - t) };
  }
  return { x, y, w, h, count, links, bounds };
}

function gaps(profile, lo, hi) {
  const result = [];
  for (let i = lo; i < hi;) {
    if (profile.count[i]) { i++; continue; }
    const start = i++;
    while (i < hi && !profile.count[i]) i++;
    result.push({ start, end: i, mid: Math.round((i + start) / 2), width: i - start });
  }
  return result;
}

function weight(run) {
  let units = 0;
  for (const ch of run.text) {
    if (/[\u3400-\u9fff\uff00-\uffef]/u.test(ch)) units += 1;
    else if (/[\s.:,'"!ilI/()]/u.test(ch)) units += 0.32;
    else units += /[mwMW]/.test(ch) ? 0.85 : 0.56;
  }
  return units;
}

function splitLine(ctx, det, group) {
  const { box, text } = det;
  if (det.angleDeg || box.h < 8 || box.h > box.w * 1.45) return [det];
  const runs = scriptRuns(text);
  if (runs.length < 2 || runs.length > 20 || box.w < runs.length * 9) return [det];
  const p = projection(ctx, box);
  if (!p) return [det];
  const all = p.bounds(0, p.w);
  const width = all.r - all.l;
  if (width < runs.length * 6 || all.height < 5) return [det];

  // Large numbers followed by small units need a different width estimate
  // from equally sized type. Look at each end before scoring candidate gaps.
  const probe = Math.max(6, Math.min(Math.round(all.height * 0.72), Math.floor(width / 3)));
  const first = p.bounds(all.l, all.l + probe), last = p.bounds(all.r - probe, all.r);
  const weights = runs.map((run, i) => {
    const height = i === 0 ? first.height : i === runs.length - 1 ? last.height : all.height;
    return weight(run) * Math.max(height, all.height * 0.4) * (run.kind === "ascii" ? 1.12 : 1);
  });
  const total = weights.reduce((a,b) => a + b, 0);
  const valleys = gaps(p, all.l, all.r);
  // Two adjacent characters can touch in projection while their pixels are
  // vertically disjoint. Prefer a narrow seam over cutting one glyph early.
  for (let x = all.l + 1; x < all.r; x++) {
    const ink = Math.min(p.count[x - 1], p.count[x]);
    if (ink && p.links[x] <= Math.ceil(all.height * 0.10)) {
      valleys.push({ start: x, end: x, mid: x, width: 0 });
    }
  }
  const cuts = [0];
  // A pure Han unit is approximately square per character. This helps
  // distinguish its edge from a gap between tightly condensed numerals.
  const unitWidth = run => runs.length === 2 && /^[\u3400-\u9fff]+$/u.test(run.text)
    ? run.text.length * 1.05 : 0;
  const leftUnits = unitWidth(runs[0]), rightUnits = unitWidth(runs[runs.length - 1]);
  let sum = 0;
  for (let i = 0; i < runs.length - 1; i++) {
    sum += weights[i];
    const target = all.l + width * sum / total;
    const lo = Math.max(all.l, cuts[i]) + 5;
    const hi = all.r - 5 * (runs.length - i - 1);
    let cut = null, best = -Infinity;
    for (const { start, end, mid, width: gap } of valleys) {
      if (mid < lo || mid > hi || Math.abs(mid - target) > Math.max(10, width * 0.29)) continue;
      const left = p.bounds(start - probe, start), right = p.bounds(end, end + probe);
      if (!left.ink || !right.ink) continue;
      const quote = /['"″′]$/u.test(runs[i].text);
      if (quote && right.b < all.t + all.height * 0.55) continue;
      let score = Math.min(gap / all.height, 0.35) * 1.6
        - Math.abs(mid - target) / Math.max(8, Math.min(width * 0.25, all.height));
      if (quote && left.b < all.t + all.height * 0.55) score += 0.7;
      if (runs.length === 2 && Math.abs(first.height - last.height) > all.height * 0.14) {
        score -= (Math.abs(first.height - left.height) + Math.abs(last.height - right.height)) / all.height;
      }
      if (leftUnits) score -= Math.abs((start - all.l) / first.height - leftUnits);
      if (rightUnits) score -= Math.abs((all.r - end) / last.height - rightUnits);
      if (score > best) { best = score; cut = mid; }
    }
    if (cut === null) return [det];
    cuts.push(cut);
  }
  cuts.push(p.w);
  const result = [];
  for (let i = 0; i < runs.length; i++) {
    const ink = p.bounds(cuts[i], cuts[i + 1]);
    if (ink.ink < 4 || ink.height < 4) return [det];
    const l = Math.max(cuts[i], ink.l - 2), r = Math.min(cuts[i + 1], ink.r + 2);
    const t = Math.max(0, ink.t - 2), b = Math.min(p.h, ink.b + 2);
    result.push({
      ...det, id: group + "_p" + (i + 1), text: runs[i].text,
      splitFrom: text, splitGroupId: group, scriptKind: runs[i].kind,
      box: { x: p.x + l, y: p.y + t, w: r - l, h: b - t },
    });
  }
  return result;
}

function trimOverlap(ctx, a, b) {
  const end = a.x + a.w, right = b.x + b.w, overlap = end - b.x;
  if (overlap < 1 || overlap >= Math.min(a.w, b.w) * 0.45) return;
  const common = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (common < Math.min(a.h, b.h) * 0.45) return;
  const lo = Math.ceil(Math.max(b.x, a.x + 8)), hi = Math.floor(Math.min(end, right - 8));
  if (lo >= hi) return;
  const y = Math.min(a.y, b.y);
  const p = projection(ctx, { x: lo, y, w: hi - lo, h: Math.max(a.y + a.h, b.y + b.h) - y });
  if (!p) return;
  // Restrict trimming to actual blank columns inside the overlap. An inner
  // gap outside it might be part of a multi-stroke glyph.
  const gap = gaps(p, 0, p.w).sort((a,b) => b.width - a.width)[0];
  if (!gap) return;
  const cut = p.x + Math.floor((gap.start + gap.end) / 2);
  a.w = cut - a.x;
  b.x = cut + 1;
  b.w = right - b.x;
}

export function refineRegions(ctx, detections, splitMixed = true) {
  const rows = detections.map(d => ({ ...d, box: { ...d.box } }));
  const sorted = rows.filter(d => !d.angleDeg).sort((a,b) => a.box.x - b.box.x);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i].box;
    for (let j = i + 1; j < sorted.length && sorted[j].box.x < a.x + a.w; j++) {
      trimOverlap(ctx, a, sorted[j].box);
    }
  }
  const result = splitMixed ? rows.flatMap((d, i) => splitLine(ctx, d, d.id ?? "layer_" + (i + 1))) : rows;
  for (const d of result) {
    if (!d.quad || d.angleDeg) continue;
    const { x, y, w, h } = d.box;
    d.quad = [[x,y], [x+w,y], [x+w,y+h], [x,y+h]];
  }
  return result;
}
