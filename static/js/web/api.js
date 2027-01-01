import { repair } from "./repair.js?v=8acc14bd690a";
import { detect, readLine, refineSmallText } from "./ocr.js?v=8acc14bd690a";
import { readJpegQuality } from "./jpeg-quality.js?v=8acc14bd690a";
import { families, fontRequest, prepareSeed, seedStyle } from "./fonts.js?v=8acc14bd690a";
import { prepareFonts, workerFaces } from "./bundled.js?v=8acc14bd690a";
import { startFontJobs } from "../font-jobs.js?v=8acc14bd690a";
import { refineRegions } from "./regions.js?v=8acc14bd690a";

// Each tab owns its pixels. Requests are scoped to main.js and never forwarded.
let session;

async function decode(file) {
  if (file.size > 30 * 1024 ** 2) throw new Error("图片不能超过 30 MB");
  const image = await createImageBitmap(file);
  try {
    const {width, height} = image;
    if (Math.max(width, height) > 8192 || width * height > 24000000) {
      throw new Error("请缩小到 2400 万像素以内，且单边不超过 8192 像素");
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", {willReadFrequently:true});
    ctx.drawImage(image, 0, 0);
    return ctx;
  } finally {
    image.close();
  }
}

function buildLayer(ctx, {joinedText, ...row}, index, {erase, color, inkBox}, seed, matches) {
  const {box} = row;
  let {text} = row;
  const {x,y,w,h} = box;
  let style = seedStyle(ctx, text, box, inkBox, color, seed, matches);
  // Wide side bearings can resemble a missing space. Require the proposed
  // reading to improve the actual outlines before it drives calibration.
  if (joinedText) {
    const joined = seedStyle(ctx, joinedText, box, inkBox, color);
    const score = s => s.hints.probes[0]?.score ?? 0;
    if (score(style) < score(joined) + 0.02) {
      text = joinedText;
      style = joined;
    }
  }
  style.bgColor = erase.bgColor;
  return {
    ...row, id:"line_" + index, text, originalText:text, enabled:false, visible:true,
    quad:row.quad || [[x,y],[x+w,y],[x+w,y+h],[x,y+h]], erase, style,
  };
}

async function analyze(params, {body, signal}) {
  const file = body.get("file");
  const [ctx, jpegQuality] = await Promise.all([decode(file), readJpegQuality(file)]);
  const {width, height} = ctx.canvas;
  const layers = [];
  let warning;
  if (params.get("run_ocr") !== "false") {
    const threshold = Number(params.get("min_confidence") ?? .35);
    let found = [];
    try {
      found = await detect(ctx, threshold, signal);
    } catch (error) {
      signal?.throwIfAborted();
      // A failed rerun must keep the prior image and its edit history.
      if (file === session?.file) throw new Error("识别失败，请检查模型加载情况后重试");
      console.warn("OCR unavailable", error);
      warning = "识别模型暂时不可用。按 R 可手动框选，或点「重新识别」重试。";
    }
    await prepareFonts();
    const rows = refineRegions(ctx, found, params.get("split_mixed") !== "false");
    const jobs = startFontJobs(signal, new URL("./font-worker.js?v=8acc14bd690a", import.meta.url),
      { fonts: families(), faces: workerFaces(), jpegQuality }, rows.length);
    const pending = [];
    let remaining = 36;
    const retry = (...args) => remaining-- > 0 ? readLine(...args) : null;
    let lastYield = performance.now();
    for (const row of rows) {
      signal?.throwIfAborted();
      const patch = repair(ctx, {...row, jpegQuality});
      let label = row;
      if (remaining > 0) {
        try {
          label = await refineSmallText(ctx, row, patch.inkBox, signal, retry);
        } catch (error) {
          signal?.throwIfAborted();
          remaining = 0;
          console.warn("小字复核未完成，保留首次识别结果。", error);
        }
      }
      if (jobs) {
        const seed = prepareSeed(ctx, label.text, label.box, patch.inkBox, patch.color);
        pending.push({ label, patch, seed, result: jobs.run({ seed }) });
      } else {
        layers.push(buildLayer(ctx, label, layers.length, patch));
      }
      if (performance.now()-lastYield > 14) {
        document.getElementById("busy-message").textContent =
          "正在匹配字体与底色  " + (layers.length + pending.length) + " / " + rows.length;
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
    for (const { label, patch, seed, result } of pending) {
      const matches = await result;
      signal.throwIfAborted();
      layers.push(buildLayer(ctx, label, layers.length, patch, seed, matches));
      if (performance.now() - lastYield > 18) {
        document.getElementById("busy-message").textContent =
          "正在核对字形  " + layers.length + " / " + rows.length;
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
  }
  signal?.throwIfAborted();
  const sessionId = crypto.randomUUID();
  const originalFormat = file.type.split("/")[1]?.toUpperCase() || "PNG";
  session = {ctx, sessionId, file, warning, jpegQuality};
  return Response.json({width, height, sessionId, layers, originalFormat, jpegQuality, warning});
}

async function inpaint({body, signal}) {
  const region = JSON.parse(body);
  if (!session || region.sessionId !== session.sessionId) {
    return Response.json({detail:"图片已切换"}, {status:404});
  }
  const {ctx, warning, jpegQuality} = session;
  const {erase, inkBox, color} = repair(ctx, {...region, jpegQuality});
  const result = {erase};
  if (region.includeStyleMatch) {
    if (inkBox && region.readSelection && !warning) {
      try {
        result.recognized = await readLine(ctx, region.box, signal);
      } catch (error) {
        signal?.throwIfAborted();
        console.warn("Selected line could not be recognized", error);
      }
    }
    const text = result.recognized?.text || region.text;
    result.style = seedStyle(ctx, text, region.box, inkBox, color);
    result.style.bgColor = erase.bgColor;
  }
  return Response.json(result);
}

export async function request(path, options = {}) {
  const url = new URL(path, location.origin);
  options.signal?.throwIfAborted();
  if (url.pathname.startsWith("/api/fonts")) {
    await prepareFonts();
    return fontRequest(url.pathname, options);
  }
  if (url.pathname === "/api/analyze") return analyze(url.searchParams, options);
  if (url.pathname === "/api/inpaint") return inpaint(options);
  throw new Error("浏览器版不支持这项操作");
}
