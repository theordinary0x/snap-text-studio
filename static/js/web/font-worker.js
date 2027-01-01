import { matchReference } from "../calibration.js?v=8acc14bd690a";
import { probeFonts } from "./fonts.js?v=8acc14bd690a";

let state, ready;

async function setup({ fonts, faces, jpegQuality }) {
  const ctx = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
  if (!ctx || !self.fonts || !("letterSpacing" in ctx)) throw new Error("缺少离屏字体支持");
  for (const { cssFamily, bytes, weight } of faces) {
    const face = new FontFace(cssFamily, bytes, { weight });
    self.fonts.add(await face.load());
  }
  state = { fonts, fontById: new Map(fonts.map(f => [f.id, f])), jpegQuality };
}

self.onmessage = async ({ data }) => {
  if (data.setup) {
    ready = setup(data.setup).catch(error => self.postMessage({ error: error.message }));
    return;
  }
  try {
    await ready;
    if (!state) return;
    const result = data.seed ? probeFonts(data.seed, state.fonts) : await matchReference(state, data);
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: error.message || String(error) });
  }
};
