// Standard 4:2:0 JPEG stores luminance at full resolution and a shared color
// for each 2×2 area. Thin, colored type can therefore look almost gray when
// sampled at the same locations as its darkest pixels.
const luma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
const clamp = v => Math.min(255, Math.max(0, Math.round(v)));

export function jpegColor(ref, fit, seed) {
  const { probe, dx, dy } = fit;
  const { w, h, data, under } = ref;
  const alpha = (x, y) => x < 0 || y < 0 || x >= probe.w || y >= probe.h ? 0
    : probe.data[4 * (y * probe.w + x) + 3] / 255;
  function block(x, y) {
    return (alpha(x, y) + alpha(x+1, y) + alpha(x, y+1) + alpha(x+1, y+1)) / 4;
  }
  let lum = 0, cr = 0, cb = 0, yWeight = 0, cWeight = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const k = 4 * (y * w + x);
      if (under[k+3] < 240) continue;
      const a = alpha(x-dx, y-dy);
      const ox = (x + ref.x) & 1, oy = (y + ref.y) & 1;
      const u = x-dx-ox, v = y-dy-oy, nx = u+(ox ? 2 : -2), ny = v+(oy ? 2 : -2);
      const b = (9*block(u,v) + 3*block(u,ny) + 3*block(nx,v) + block(nx,ny)) / 16;
      if (b < 0.1 && a < 0.1) continue;
      const yp = luma(data[k], data[k+1], data[k+2]);
      const yb = luma(under[k], under[k+1], under[k+2]);
      lum += a * (yp - (1-a) * yb);
      yWeight += a*a;
      cb += b * (data[k+2] - yp - (1-b) * (under[k+2] - yb));
      cr += b * (data[k] - yp - (1-b) * (under[k] - yb));
      cWeight += b*b;
    }
  }
  if (yWeight < 12 || cWeight < 6) return seed;
  const y = lum / yWeight, r = y + cr / cWeight, b = y + cb / cWeight;
  const g = (y - 0.299*r - 0.114*b) / 0.587;
  const rgb = [r, g, b].map(clamp);
  if (rgb.some((v,i) => Math.abs(v - parseInt(seed.slice(i*2+1, i*2+3), 16)) > 95)) return seed;
  return "#" + rgb.map(v => v.toString(16).padStart(2, "0")).join("");
}

// A weak blue or warm tint can nearly disappear in a one-pixel stem. Carry
// over the block's chroma without discarding the measured edge luminance.
export function refineChroma(ref, fit, color) {
  const channels = s => [1, 3, 5].map(i => parseInt(s.slice(i, i+2), 16));
  const rgb = channels(jpegColor(ref, fit, color)), seed = channels(color);
  const delta = luma(...seed) - luma(...rgb);
  if (Math.abs(delta) > 36) return color;
  const out = rgb.map(v => clamp(v + delta));
  if (out.some((v, i) => Math.abs(v - seed[i]) > 38)) return color;
  return "#" + out.map(v => v.toString(16).padStart(2, "0")).join("");
}

const roundedBlock = n => Math.ceil(n / 16) * 16;

// Increase contrast only between existing stroke pixels. The measured
// compression error belongs to the source face, not a particular word.
function sharpenStamp(data, original, w, h, paper, color, gain) {
  if (!gain || gain < 0.003 || gain > 0.085 || !/^#[0-9a-f]{6}$/i.test(color)) return;
  const v = [1,3,5].map((i,c) => parseInt(color.slice(i,i+2),16) - paper[c]);
  const norm = v[0]*v[0] + v[1]*v[1] + v[2]*v[2];
  if (norm < 1800) return;
  const alpha = new Float32Array(w*h);
  for (let i = 0; i < alpha.length; ++i) {
    const k = 4*i;
    alpha[i] = (v[0]*(data[k]-paper[0]) + v[1]*(data[k+1]-paper[1]) +
      v[2]*(data[k+2]-paper[2])) / norm;
  }
  function adjusted(i) {
    const a = alpha[i];
    const lap = 4*a - alpha[i-1] - alpha[i+1] - alpha[i-w] - alpha[i+w];
    // Blend the corrected contrast with coverage before quantization.
    // Compression phase changes when lettering moves to a new JPEG block.
    const sharpened = Math.min(1.1, Math.max(0, a + gain*lap));
    return (sharpened + original[4*i+3] / 255) * 0.5;
  }
  let before = 0, after = 0;
  for (let y = 1; y < h-1; y++) {
    for (let i = y*w+1; i < (y+1)*w-1; i++) {
      if (!original[4*i+3]) continue;
      const a = alpha[i], b = adjusted(i);
      if (a > 0.1) before += a;
      if (b > 0.1) after += b;
    }
  }
  // Clipping negative lobes would increase the total amount of ink.
  if (!after || before < 0.8*after || before > 1.2*after) return;
  const factor = before / after;
  for (let y = 1; y < h-1; y++) {
    for (let i = y*w+1; i < (y+1)*w-1; i++) {
      const k = 4*i;
      if (!original[k+3]) continue;
      const delta = adjusted(i)*factor - alpha[i];
      for (let c = 0; c < 3; c++) data[k+c] += v[c]*delta;
    }
  }
}

async function encodeStamp(canvas, bg, x, y, state, edgeColor, jpegEdge) {
  // Align the stamp to its original JPEG blocks. The uniform margin provides
  // a decoded background sample so the rest of the page need not be re-encoded.
  const left = 16 + (x & 15), top = 16 + (y & 15);
  const { width: w, height: h } = canvas;
  const sample = document.createElement("canvas");
  sample.width = roundedBlock(left + w + 16);
  sample.height = roundedBlock(top + h + 16);
  const ctx = sample.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, sample.width, sample.height);
  ctx.save();
  ctx.beginPath();
  ctx.rect(left - x, top - y, state.imageWidth, state.imageHeight);
  ctx.clip();
  ctx.drawImage(canvas, left, top);
  ctx.restore();
  const jpeg = await new Promise(resolve => sample.toBlob(resolve, "image/jpeg", state.jpegQuality / 100));
  if (jpeg?.type !== "image/jpeg") return canvas;
  const decoded = await createImageBitmap(jpeg);
  ctx.drawImage(decoded, 0, 0);
  decoded.close();
  const paper = ctx.getImageData(0, 0, 1, 1).data;
  const result = ctx.getImageData(left, top, w, h);
  const d = result.data;
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(canvas, 0, 0);
  const original = ctx.getImageData(0, 0, w, h).data;
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(state.imageEl, -x, -y);
  const source = ctx.getImageData(0, 0, w, h).data;
  if (jpegEdge) sharpenStamp(d, original, w, h, paper, edgeColor, jpegEdge);
  const stride = w * 4;
  // Keep a transparent stamp. Restrict ringing to the neighborhood of strokes
  // so neighboring labels and the untouched background remain intact.
  for (let k = 0; k < d.length; k += 4) {
    let a = original[k+3] / 255;
    const dr = d[k] - paper[0], dg = d[k+1] - paper[1], db = d[k+2] - paper[2];
    const diff = Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db));
    if (!a) {
      const near = original[k-1] || original[k+7] ||
        original[k-stride+3] || original[k+stride+3];
      const foreign = Math.max(Math.abs(source[k] - paper[0]), Math.abs(source[k+1] - paper[1]),
        Math.abs(source[k+2] - paper[2])) > 40;
      if (!near || foreign || diff < 2) { d[k+3] = 0; continue; }
    }
    a = Math.min(1, a + Math.min(0.16, diff / 150));
    d[k] = paper[0] + dr / a;
    d[k+1] = paper[1] + dg / a;
    d[k+2] = paper[2] + db / a;
    d[k+3] = 255*a;
  }
  sample.width = w;
  sample.height = h;
  ctx.putImageData(result, 0, 0);
  return sample;
}

export function canBlendJpeg(state, layer) {
  const er = layer.erase;
  return Boolean(state.jpegQuality && er?.bgColor &&
    (er.effectiveMode === "solid" || er.effectiveMode === "gradient") &&
    (!er.backgroundModel || (er.bgStd < 6 && er.planeResidual < 7)));
}

export function jpegStamp(entry, state, layer, x, y, onReady) {
  if (!canBlendJpeg(state, layer) || layer.style.jpegBlend === false ||
      entry.canvas.width * entry.canvas.height > 360000 ||
      typeof createImageBitmap !== "function") return null;
  const bg = layer.erase.bgColor;
  if (x >= state.imageWidth || y >= state.imageHeight ||
      x + entry.canvas.width <= 0 || y + entry.canvas.height <= 0) return null;
  const key = [x, y, bg, state.jpegQuality].join("/");
  if (entry.texture?.key === key) {
    if (onReady && !entry.texture.canvas) entry.texture.onReady = onReady;
    return entry.texture;
  }
  const texture = { key, canvas: null, onReady };
  texture.ready = encodeStamp(entry.canvas, bg, x, y, state, entry.edgeColor, entry.jpegEdge)
    .catch(error => {
      console.warn("无法匹配 JPEG 质感，已保留原始文字渲染。", error);
      return entry.canvas;
    })
    .then(canvas => {
      texture.canvas = canvas;
      if (entry.texture === texture && state.layerCanvasCache.get(entry.key) === entry) {
        texture.onReady?.();
      }
      texture.onReady = null;
    });
  entry.texture = texture;
  return texture;
}
