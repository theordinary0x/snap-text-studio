import { repair } from "./repair.js?v=08759346a813";
import { detect, readLine } from "./ocr.js?v=08759346a813";
import { fontRequest, seedStyle } from "./fonts.js?v=08759346a813";
import { prepareFonts } from "./bundled.js?v=08759346a813";
import { refineRegions } from "./regions.js?v=08759346a813";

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

function buildLayer(ctx, row, index) {
  const {box, text} = row;
  const {x,y,w,h} = box;
  const {erase, color, inkBox} = repair(ctx, row);
  const style = seedStyle(ctx, text, box, inkBox, color);
  style.bgColor = erase.bgColor;
  return {
    ...row, id:"line_" + index, text, originalText:text, enabled:false, visible:true,
    quad:row.quad || [[x,y],[x+w,y],[x+w,y+h],[x,y+h]], erase, style,
  };
}

async function analyze(params, {body, signal}) {
  const file = body.get("file");
  const ctx = await decode(file);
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
      warning = "识别模型暂时不可用。按 R 可手动框选，或点「重新 OCR」重试。";
    }
    await prepareFonts();
    const rows = refineRegions(ctx, found, params.get("split_mixed") !== "false");
    let lastYield = performance.now();
    for (const row of rows) {
      signal?.throwIfAborted();
      layers.push(buildLayer(ctx, row, layers.length));
      if (performance.now()-lastYield > 14) {
        document.getElementById("busy-message").textContent =
          "正在匹配字体与底色  " + layers.length + " / " + rows.length;
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
  }
  signal?.throwIfAborted();
  const sessionId = crypto.randomUUID();
  const originalFormat = file.type.split("/")[1]?.toUpperCase() || "PNG";
  session = {ctx, sessionId, file, warning};
  return Response.json({width, height, sessionId, layers, originalFormat, warning});
}

async function inpaint({body, signal}) {
  const region = JSON.parse(body);
  if (!session || region.sessionId !== session.sessionId) {
    return Response.json({detail:"图片已切换"}, {status:404});
  }
  const {ctx, warning} = session;
  const {erase, inkBox, color} = repair(ctx, region);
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
