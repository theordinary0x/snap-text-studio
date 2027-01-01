// Keep inference off the UI thread. Only model and runtime files travel over HTTP.
import * as ort from "../../../engine/ort.wasm.min.mjs";
import { init, warpDet } from "../../../engine/esearch-ocr.js?v=8acc14bd690a";

const engineBase = new URL("../../../engine/", import.meta.url);
const asset = name => new URL(name, engineBase).href;
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = engineBase.href;
let engine;

async function start() {
  const dict = await fetch(asset("character.txt"));
  if (!dict.ok) throw new Error("未能读取识别字典");
  return init({
    ort,
    ortOption: { executionProviders: ["wasm"] },
    det: { input: asset("det.onnx") },
    rec: { input: asset("rec.onnx"), decodeDic: await dict.text(), imgh: 48 },
  });
}

async function run({ id, pixels, single }) {
  if (!engine) {
    postMessage({ id, message: "正在加载本地识别模型…" });
    engine = await start();
  }
  postMessage({ id, message: single ? "正在识别所选文字…" : "正在定位文字…" });
  const boxes = single ? warpDet(pixels) : await engine.det(pixels);
  const results = [];
  for (let i = 0; i < boxes.length; i += 8) {
    if (!single) postMessage({ id, message: "正在识别文字  " + Math.min(i+8, boxes.length) + " / " + boxes.length });
    results.push(...await engine.rec(boxes.slice(i, i + 8)));
  }
  postMessage({ id, results: results.map(({box, text, mean}) => ({box, text, mean})) });
}

let queue = Promise.resolve();
self.onmessage = ({data}) => {
  queue = queue.then(() => run(data)).catch(error => {
    postMessage({ id: data.id, error: String(error?.message || error) });
  });
};
