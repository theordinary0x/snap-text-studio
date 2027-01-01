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
    thread = new Worker(new URL("./ocr-worker.js?v=08759346a813", import.meta.url), {type:"module"});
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

function crop(ctx, box, scale) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(box.w * scale));
  canvas.height = Math.max(1, Math.round(box.h * scale));
  const g = canvas.getContext("2d", {willReadFrequently:true});
  g.fillStyle = "#fff";
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(ctx.canvas, box.x, box.y, box.w, box.h, 0, 0, canvas.width, canvas.height);
  return g.getImageData(0, 0, canvas.width, canvas.height);
}

export async function readLine(ctx, box, signal) {
  const scale = Math.min(3, 1600 / box.w, 144 / box.h);
  const [item] = await run(crop(ctx, box, scale), true, signal);
  if (item?.text?.trim() && item.mean >= 0.76) {
    return {text:item.text.trim(), confidence:item.mean};
  }
  return null;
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

// Tile long screenshots in their long dimension so small labels stay readable.
export async function detect(ctx, minConfidence, signal) {
  const {width, height} = ctx.canvas;
  const horizontal = width > height;
  const size = Math.max(width, height);
  const scale = Math.min(1.65, 1100 / Math.min(width,height), Math.max(.4, 1300 / size));
  const steps = Math.max(1, Math.ceil((size * scale - 120) / 1300));
  const lines = [];
  for (let index = 0; index < steps; index++) {
    const start = index * size / steps, stop = (index+1) * size / steps;
    const pos = Math.max(0, Math.floor(start - 60 / scale));
    const length = Math.min(size, Math.ceil(stop + 60 / scale)) - pos;
    const tile = horizontal ? {x:pos,y:0,w:length,h:height} : {x:0,y:pos,w:width,h:length};
    const pixels = crop(ctx, tile, scale);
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
      if (detected.box.w > 1 && detected.box.h > 1) lines.push(detected);
    }
  }
  return lines.sort((a,b) => a.box.y - b.box.y || a.box.x - b.box.x);
}
