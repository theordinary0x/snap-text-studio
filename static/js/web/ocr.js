let thread;
let serial = 0;
const jobs = new Map();

function release(error) {
  thread?.terminate();
  thread = null;
  for (const job of jobs.values()) job.fail(error);
}

function run(pixels, single, signal) {
  signal?.throwIfAborted();
  if (!thread) {
    thread = new Worker(new URL("./ocr-worker.js?v=8acc14bd690a", import.meta.url), {type:"module"});
    thread.onerror = event => release(new Error(event.message || "识别模块加载失败"));
    thread.onmessage = ({data}) => {
      const job = jobs.get(data.id);
      if (!job) return;
      if (data.message) {
        const label = document.getElementById("busy-message");
        if (label) label.textContent = data.message;
      } else if (data.error) job.fail(new Error(data.error));
      else job.finish(data.results);
    };
  }
  return new Promise((resolve, reject) => {
    const id = ++serial;
    const timeout = setTimeout(() => release(new Error("加载识别模型超时")), 90000);
    const abort = () => {
      clear();
      reject(signal.reason);
      if (!jobs.size) release();
    };
    function clear() {
      clearTimeout(timeout);
      jobs.delete(id);
      signal?.removeEventListener("abort", abort);
    }
    signal?.addEventListener("abort", abort, {once:true});
    jobs.set(id, {
      finish(results) { clear(); resolve(results); },
      fail(error) { clear(); reject(error); },
    });
    thread.postMessage({id, pixels, single}, [pixels.data.buffer]);
  });
}

function crop(ctx, box, scale, view) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(box.w * scale));
  canvas.height = Math.max(1, Math.round(box.h * scale));
  const g = canvas.getContext("2d", {willReadFrequently:true});
  g.fillStyle = "#fff";
  g.fillRect(0, 0, canvas.width, canvas.height);
  if (view === "high") g.imageSmoothingQuality = "high";
  if (view === "nearest") g.imageSmoothingEnabled = false;
  g.drawImage(ctx.canvas, box.x, box.y, box.w, box.h, 0, 0, canvas.width, canvas.height);
  return g.getImageData(0, 0, canvas.width, canvas.height);
}

export async function readLine(ctx, box, signal, view) {
  const scale = Math.min(view ? 5 : 3, 1600 / box.w, 144 / box.h);
  const [item] = await run(crop(ctx, box, scale, view), true, signal);
  if (item?.text?.trim() && item.mean >= 0.76) {
    return {text:item.text.trim(), confidence:item.mean};
  }
  return null;
}

// A missing dot can look like an unambiguous stem at five pixels. Check
// only the interior of a word and require both resamplers to see the dot.
async function checkMissingDot(ctx, row, signal, read) {
  const { box, text } = row;
  if (box.h > 13 || box.y < 1 || box.y + box.h >= ctx.canvas.height ||
      !/^[a-z]+l[a-z]+$/i.test(text) || !text.includes("l")) return row;
  const area = { ...box, y: box.y - 1, h: box.h + 2 };
  const smooth = await read(ctx, area, signal, "high");
  if (!smooth || smooth.confidence < .92 || smooth.text.length !== text.length) return row;
  const i = Array.from(text).findIndex((c, index) => c !== smooth.text[index]);
  if (i < 1 || i === text.length - 1 || text[i] !== "l" || smooth.text[i] !== "i" ||
      text.slice(i + 1) !== smooth.text.slice(i + 1)) return row;
  const sharp = await read(ctx, area, signal, "nearest");
  if (!sharp || sharp.confidence < .92 || sharp.text !== smooth.text) return row;
  return { ...row, text: sharp.text, confidence: (smooth.confidence + sharp.confidence) / 2 };
}

// A missed glyph changes both the chosen font and the horizontal stretch.
// Require two independent crop margins to agree before changing a short label.
export async function refineSmallText(ctx, row, ink, signal, read = readLine) {
  const {box, text, confidence, angleDeg, splitFrom} = row;
  if (!ink || angleDeg || splitFrom || ink.h > 18 || ink.h < 4 || box.h < 8 ||
      box.w > 300 || text.length < 3 || text.length > 16) return row;
  const han = /^\p{Script=Han}+$/u.test(text);
  const latin = /^[a-z]+(?: [a-z]+)?$/i;
  if (!han && !latin.test(text)) return row;
  const narrow = han && ink.w / ink.h > text.length + 0.65;
  if (!narrow && confidence >= (ink.h < 10 ? .94 : .90)) {
    return !han && ink.h < 10 ? checkMissingDot(ctx, row, signal, read) : row;
  }

  const candidates = new Map();
  for (const pad of [0, -1, -2]) {
    if (box.w + 2*pad < 6 || box.h + 2*pad < 5) break;
    const crop = {x:box.x-pad, y:box.y-pad, w:box.w+2*pad, h:box.h+2*pad};
    const next = await read(ctx, crop, signal);
    if (!next || next.confidence < .84) continue;
    if (next.text === text && next.confidence >= confidence) return row;
    if (next.text === text || Math.abs(next.text.length - text.length) > 2) continue;
    if (han ? !/^\p{Script=Han}+$/u.test(next.text) : !latin.test(next.text)) continue;
    if (!han && (next.text.includes(" ") !== text.includes(" ") ||
        (confidence >= 0.90 && next.text.length < text.length))) continue;
    const previous = candidates.get(next.text);
    candidates.set(next.text, next.confidence);
    if (!previous) continue;
    const mean = (previous + next.confidence) / 2;
    // High-confidence deletions are possible in Chinese. Only accept a
    // longer reading when it also explains the measured number of ems.
    const fillsGap = narrow && next.text.length > text.length &&
      Math.abs(ink.w / ink.h - next.text.length) < 0.55;
    if (mean >= .86 && (mean > confidence + .015 || fillsGap)) {
      return {...row, text:next.text, confidence:mean};
    }
  }
  return row;
}

function line(item, tile, pixels) {
  const pts = item.box.map(([x,y]) =>
    [tile.x + x * tile.w / pixels.width, tile.y + y * tile.h / pixels.height]);
  const [a, b, c, d] = pts;
  const length = (p,q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  const w = (length(a,b) + length(d,c)) / 2;
  const h = (length(a,d) + length(b,c)) / 2;
  const cx = (a[0] + c[0]) / 2, cy = (a[1] + c[1]) / 2;
  const angle = Math.atan2(b[1]-a[1], b[0]-a[0]) * 180 / Math.PI;
  const box = {x:cx-w/2, y:cy-h/2, w, h};
  // The same geometry cut-off as the local detector. A tiny rise on a short
  // sequence of mixed ascenders and descenders isn't reliable evidence of tilt.
  const flat = Math.abs(angle) < 3.6 && Math.abs(b[1]-a[1]) <= Math.max(5, h * .18);
  return {box, confidence:item.mean, text:item.text.trim(), angleDeg:flat ? 0 : angle};
}

function overlap(a, b) {
  const dx = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const dy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return dx > Math.min(a.w, b.w) * 0.48 && dy > Math.min(a.h, b.h) * 0.5;
}

// Higher resolution can reveal missing strokes, but also join separate
// controls. Keep the first geometry on ties and reject many-to-one matches.
export function mergeSmallDetections(lines, enlarged) {
  const merged = lines.slice();
  const used = new Set();
  for (const row of [...enlarged].sort((a, b) => b.confidence - a.confidence)) {
    const hits = [];
    for (const [i, prior] of lines.entries()) {
      if (overlap(prior.box, row.box)) hits.push(i);
    }
    if (!hits.length) {
      if (row.confidence >= 0.70 && !merged.some(d => overlap(d.box, row.box))) merged.push(row);
      continue;
    }
    if (hits.length !== 1 || used.has(hits[0])) continue;
    const i = hits[0], prior = lines[i];
    if (prior.text === row.text || prior.box.h > 24 || prior.angleDeg || row.angleDeg ||
        row.box.w < prior.box.w * 0.65 || row.box.w > prior.box.w * 1.5) continue;
    // For plausible short words let the independent line crops break the
    // tie. Enlarging an entire image can close the gap between 'c' and 'o'.
    if (prior.confidence >= .85 && /^[a-z]{3,16}$/i.test(prior.text)) continue;
    if (row.confidence >= 0.78 && row.confidence > prior.confidence + 0.025) {
      used.add(i);
      merged[i] = row;
    }
  }
  return merged.sort((a,b) => a.box.y - b.box.y || a.box.x - b.box.x);
}

// Tile long screenshots in their long dimension so small labels stay readable.
export async function detect(ctx, minConfidence, signal) {
  const {width, height} = ctx.canvas;
  const horizontal = width > height;
  const size = Math.max(width, height);
  const scale = Math.min(1.65, 1100 / Math.min(width,height), Math.max(.4, 1300 / size));
  const steps = Math.max(1, Math.ceil((size * scale - 120) / 1300));
  async function scan(tile, factor, start, stop, dest, view) {
    const pixels = crop(ctx, tile, factor, view);
    const results = await run(pixels, false, signal);
    for (const item of results) {
      if (!item.text?.trim() || !(item.mean >= minConfidence)) continue;
      const detected = line(item, tile, pixels);
      const {box:b} = detected;
      const center = horizontal ? b.x + b.w/2 : b.y + b.h/2;
      if (center < start || center >= stop || b.h < 3 || b.w < 2) continue;
      const x = Math.max(0, Math.floor(b.x - 2)), y = Math.max(0, Math.floor(b.y - 2));
      detected.box = {x,y,w:Math.min(width,Math.ceil(b.x+b.w+2))-x,
        h:Math.min(height,Math.ceil(b.y+b.h+2))-y};
      if (detected.box.w > 1 && detected.box.h > 1) dest.push(detected);
    }
  }

  const lines = [];
  for (let index = 0; index < steps; index++) {
    const start = index * size / steps, stop = (index+1) * size / steps;
    const pos = Math.max(0, Math.floor(start - 60 / scale));
    const length = Math.min(size, Math.ceil(stop + 60 / scale)) - pos;
    const tile = horizontal ? {x:pos,y:0,w:length,h:height} : {x:0,y:pos,w:width,h:length};
    await scan(tile, scale, start, stop, lines);
  }
  lines.sort((a,b) => a.box.y - b.box.y || a.box.x - b.box.x);
  if (size > 640 || (lines.length && !lines.some(r => r.box.h <= 22 && r.confidence < 0.94))) {
    return lines;
  }
  const tile = {x:0, y:0, w:width, h:height};
  const zoom = Math.min(3, 1200 / Math.min(width, height), 1650 / size);
  const enlarged = [];
  try {
    await scan(tile, zoom, 0, size, enlarged, "high");
  } catch (error) {
    signal?.throwIfAborted();
    if (!lines.length) throw error;
    console.warn("小图复核未完成，已保留首次识别结果。", error);
  }
  return mergeSmallDetections(lines, enlarged);
}
