// The catalogue and imported files live in this page only. main.js owns the
// registered FontFaces and loads its custom entries directly from blob URLs.
const custom = new Map();
let bundled = [];
let system;
let sequence = 0;

export function setBundledFamilies(entries) {
  bundled = [...entries];
}

const chinese = [
  ["Microsoft YaHei", "微软雅黑"], ["PingFang SC", "苹方-简"],
  ["Noto Sans SC", "思源黑体"], ["Noto Sans CJK SC"], ["DengXian", "等线"],
  ["SimSun", "宋体", "serif"], ["SimHei", "黑体"], ["KaiTi", "楷体", "serif"],
  ["FangSong", "仿宋", "serif"], ["YouYuan", "幼圆"], ["Microsoft JhengHei", "微软正黑体"],
  ["Noto Serif SC", "", "serif"], ["Noto Serif CJK SC", "", "serif"],
  ["Songti SC", "宋体-简", "serif"], ["Hiragino Sans GB", "冬青黑体简体中文"],
  ["STSong", "华文宋体", "serif"], ["STKaiti", "华文楷体", "serif"],
  ["STXihei", "华文细黑"], ["WenQuanYi Micro Hei", "文泉驿微米黑"],
];
const latin = [
  "Arial", "Segoe UI", "Roboto", "Helvetica Neue", "Helvetica", "Inter", "Calibri",
  "Times New Roman", "Arial Narrow", "Bahnschrift", "Roboto Condensed", "Barlow Condensed",
  "DIN Condensed", "Impact", "Tahoma", "Verdana", "Trebuchet MS", "Georgia", "Cambria",
  "Palatino Linotype", "Consolas", "Courier New", "Menlo", "Monaco", "SF Pro Text",
  "Liberation Sans", "Liberation Serif", "DejaVu Sans", "DejaVu Serif", "Noto Sans",
  "Noto Serif", "Open Sans", "Montserrat", "Aptos", "JetBrains Mono", "Ubuntu",
];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const reply = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json; charset=utf-8" },
});
const fail = (detail, status = 400) => reply({ detail }, status);

function category(name) {
  if (/narrow|condensed|impact/i.test(name)) return "condensed";
  if (/mono|courier|consolas|menlo/i.test(name)) return "mono";
  if (/serif|times|georgia|cambria|palatino|宋体|楷体/i.test(name)) return "serif";
  return "sans";
}

function context(w, h) {
  if (typeof document === "undefined") {
    return new OffscreenCanvas(w, h).getContext("2d", { willReadFrequently: true });
  }
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return canvas.getContext("2d", { willReadFrequently: true });
}

// CSS does not expose an installed family's faces. Probe the likely weights
// with the actual text. A missing weight will resolve to the closest face.
function systemWeights(family) {
  if (/^(Noto|Roboto|Inter|PingFang|Segoe UI|Bahnschrift|Helvetica Neue|Open Sans|Montserrat|Aptos)/.test(family)) {
    return [400, 700, 300, 500, 600, 900, 350, 200];
  }
  if (/^(Microsoft YaHei|Microsoft JhengHei|DengXian|Calibri)$/.test(family)) return [400, 700, 300];
  if (family === "Arial") return [400, 700, 900];
  return [400, 700];
}

function weightsFor(family) {
  if (family.source === "system") return systemWeights(family.family);
  if (!family.isVariable && family.faces?.length) {
    const faces = family.faces.filter(f => f.style !== "italic" || family.italicOnly);
    if (faces.length) return new Set(faces.map(f => f.defaultWeight || f.weightMin || 400));
  }
  const levels = [400, 700, 300, 500, 600, 800, 200, 900];
  return new Set(levels.map(n => clamp(n, family.weightMin, family.weightMax)));
}

function scan() {
  const ctx = context(1, 1);
  // document.fonts.check() can succeed for a missing family via fallback.
  // In Chinese locales, serif and monospace can both resolve to SimSun.
  const width = (stack) => {
    ctx.font = "53px " + stack;
    return ctx.measureText("WimQ0.123456789@").width;
  };
  const bases = ["monospace", "serif", "sans-serif"].map(name => [name, width(name)]);
  const present = name => bases.some(([base, w]) => width('"' + name + '", ' + base) !== w);
  const found = [];
  function add(family, alias, kind, supportsCjk, fallback = false) {
    const localNames = [family, alias].filter(Boolean);
    if (!fallback && !localNames.some(present)) return;
    const weights = systemWeights(family);
    found.push({
      id: "sys-" + family.replaceAll(" ", "-"), family, localNames,
      displayName: alias ? alias + " (" + family + ")" : family,
      cssFamily: family, source: "system", serveMode: "local", faces: [],
      category: kind || category(family), supportsCjk, supportsDigits: true,
      hasItalic: !supportsCjk, italicOnly: false, hasWdthAxis: false,
      isVariable: false, weightMin: Math.min(...weights), weightMax: Math.max(...weights),
      widthMin: 100, widthMax: 100,
    });
  }
  for (const [family, alias, kind] of chinese) add(family, alias, kind, true);
  if (!found.length) add("系统默认", "", "sans", true, true);
  for (const family of latin) add(family, "", null, false);
  return found;
}

export function families() {
  return [...(system ??= scan()), ...bundled, ...custom.values()];
}

// Read only bounded, uncompressed SFNT tables. The browser validates the
// entire font first. WOFF2's weight response is measured after registration.
function faceInfo(bytes, name) {
  const view = new DataView(bytes);
  const u16 = at => view.getUint16(at);
  const u32 = at => view.getUint32(at);
  const tag = at => String.fromCharCode(...new Uint8Array(bytes, at, 4));
  const tables = new Map();
  if (tag(0) !== "wOF2") {
    for (let i = 0; i < Math.min(256, u16(4)); i++) {
      const entry = 12 + 16 * i;
      const addr = u32(entry + 8), size = u32(entry + 12);
      if (addr + size <= bytes.byteLength) tables.set(tag(entry), { addr, size });
    }
  }
  const os = tables.get("OS/2");
  let defaultWeight = /bold/i.test(name) ? 700 : 400;
  let italic = /italic|oblique/i.test(name);
  if (os?.size >= 64) {
    defaultWeight = clamp(u16(os.addr + 4), 1, 1000);
    italic = Boolean(u16(os.addr + 62) & 0x201);
  }
  let weightMin = defaultWeight, weightMax = defaultWeight;
  const axes = tables.get("fvar");
  if (axes?.size >= 16) {
    const count = u16(axes.addr + 8), stride = u16(axes.addr + 10);
    let pos = axes.addr + u16(axes.addr + 4);
    for (let i = 0; i < Math.min(count, 64) && pos + 20 <= axes.addr + axes.size; i++, pos += stride) {
      if (tag(pos) !== "wght") continue;
      const axis = n => clamp(Math.round(view.getInt32(pos + n) / 65536), 1, 1000);
      weightMin = axis(4);
      weightMax = Math.max(weightMin, axis(12));
      defaultWeight = clamp(axis(8), weightMin, weightMax);
    }
  }
  return {
    weightMin, weightMax, defaultWeight, isVariable: weightMin !== weightMax,
    style: italic ? "italic" : "normal", hasWdthAxis: false,
    widthMin: 100, widthMax: 100, defaultWidth: 100,
  };
}

function inspectGlyphs(cssFamily, compressed) {
  const ctx = context(128, 48);
  function pixels(stack, text = "汉字月", weight = 400) {
    ctx.clearRect(0, 0, 128, 48);
    ctx.font = weight + " 36px " + stack;
    ctx.fillText(text, 2, 37);
    return ctx.getImageData(0, 0, 128, 48).data;
  }
  const name = '"' + cssFamily + '"';
  // CJK glyphs usually have identical advances. Compare the actual outlines.
  const supportsCjk = ['"SimSun", serif', '"Microsoft YaHei", sans-serif'].some(base => {
    const fallback = pixels(base);
    return pixels(name + ', ' + base).some((v, i) => v !== fallback[i]);
  });
  if (!compressed) return { supportsCjk };
  // A temporary weight range disables faux bold on static files. Use a
  // supported glyph so changes to a fallback font cannot mimic an axis.
  for (const char of supportsCjk ? ["字", "中", "8"] : ["8", "W", "a"]) {
    const first = pixels(name + ", serif", char);
    if (pixels(name + ", sans-serif", char).some((v, i) => v !== first[i])) continue;
    const light = pixels(name, char, 100);
    const isVariable = pixels(name, char, 900).some((v, i) => v !== light[i]);
    return { supportsCjk, isVariable };
  }
  return { supportsCjk };
}

async function importFont(file, signal) {
  const ext = file?.name?.match(/\.(?:otf|ttf|woff2)$/i)?.[0].toLowerCase();
  if (!ext || !(file instanceof Blob)) return fail("请选择 .ttf、.otf 或 .woff2 字体文件。");
  if (!file.size || file.size > 40 * 1024 * 1024) return fail("请选择不超过 40 MB 的非空字体。");
  const id = "custom-" + ++sequence;
  const cssFamily = "STE-Web-" + id;
  const family = file.name.slice(0, -ext.length).trim() || "自定义字体";
  try {
    const bytes = await file.arrayBuffer();
    const compressed = bytes.byteLength >= 4 && new DataView(bytes).getUint32(0) === 0x774f4632;
    const descriptors = compressed ? { weight: "100 900" } : {};
    const check = await new FontFace(cssFamily, bytes, descriptors).load();
    signal?.throwIfAborted();
    const info = faceInfo(bytes, family);
    let supportsCjk;
    document.fonts.add(check);
    try {
      const coverage = inspectGlyphs(cssFamily, compressed);
      supportsCjk = coverage.supportsCjk;
      if (coverage.isVariable) {
        Object.assign(info, { isVariable: true, weightMin: 100, weightMax: 900 });
      }
    } finally {
      document.fonts.delete(check);
    }
    const url = URL.createObjectURL(file);
    const italicOnly = info.style === "italic";
    custom.set(id, {
      ...info, id, family, cssFamily, displayName: family, category: category(family),
      source: "custom", serveMode: "url", localNames: [], supportsCjk, supportsDigits: true,
      italicOnly, hasItalic: italicOnly, faces: [{ ...info, url, ext, fontId: id }],
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return fail("浏览器无法读取这个字体，请检查格式和文件完整性。");
  }
  return null;
}

export async function fontRequest(path, options = {}) {
  options.signal?.throwIfAborted();
  const method = (options.method || "GET").toUpperCase();
  if (method === "POST" && path === "/api/fonts/upload") {
    const error = await importFont(options.body?.get?.("file"), options.signal);
    if (error) return error;
  } else if (method === "POST" && path === "/api/fonts/rescan") {
    system = scan();
  } else if (method === "POST" && path === "/api/fonts/raster") {
    return reply({ alpha: null });
  } else if (method === "DELETE" && /^\/api\/fonts\/[^/]+$/.test(path)) {
    const id = path.slice("/api/fonts/".length);
    if (bundled.some(f => f.id === id)) return fail("内置字体不能从网页删除。", 403);
    if ((system ??= scan()).some(f => f.id === id)) return fail("系统字体不能从网页删除。", 403);
    const entry = custom.get(id);
    if (!entry) return fail("该字体已不可用。", 404);
    custom.delete(id);
    for (const face of entry.faces) URL.revokeObjectURL(face.url);
  } else if (method !== "GET" || path !== "/api/fonts") {
    return fail("未找到字体。", 404);
  }
  const list = families();
  return reply({
    ok: true, families: list, count: list.length, customCount: custom.size,
    systemCount: system.length, cjkCount: list.filter(f => f.supportsCjk).length,
    extraCount: 0, bundledCount: bundled.length,
  });
}

function narrowNumbers(text) {
  const narrow = text.replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replaceAll("　", " ");
  return /[0-9]/.test(narrow) && /^[0-9.,:;/'"%+()\s-]+$/.test(narrow) ? narrow : null;
}

// Estimate foreground coverage for a bounded thumbnail. The full-resolution
// calibration pass later uses the actual inpainted background at each pixel.
function thumbnail(source, ink, color) {
  const w = clamp(Math.round(ink.w), 1, 192), h = clamp(Math.round(ink.h), 1, 36);
  const ctx = context(w, h);
  ctx.drawImage(source.canvas, ink.x, ink.y, ink.w, ink.h, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  const fg = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
  const bg = fg.map((v, c) => {
    // Only two ranks are needed. This thumbnail has at most 192 × 36 pixels.
    const counts = new Uint16Array(256);
    for (let i = c; i < data.length; i += 4) counts[data[i]]++;
    function at(fraction) {
      let rank = Math.floor(w * h * fraction);
      for (let i = 0; i < counts.length; i++) {
        if (rank < counts[i]) return i;
        rank -= counts[i];
      }
      return 255;
    }
    const lo = at(0.12);
    const hi = at(0.88);
    return Math.abs(lo - v) > Math.abs(hi - v) ? lo : hi;
  });
  const [r, g, b] = fg.map((v, i) => v - bg[i]);
  const denom = Math.max(1, r*r + g*g + b*b);
  const alpha = new Uint8ClampedArray(w*h);
  let energy = 0, mass = 0;
  for (let j = 0, i = 0; j < alpha.length; j++, i += 4) {
    const dot = r*(data[i] - bg[0]) + g*(data[i+1] - bg[1]) + b*(data[i+2] - bg[2]);
    alpha[j] = clamp(dot / denom, 0, 1) * data[i+3];
    energy += alpha[j] ** 2;
    mass += alpha[j];
  }
  const bgColor = "#" + bg.map(v => v.toString(16).padStart(2, "0")).join("");
  const rw = Math.min(1600, Math.ceil(ink.w * 1.6) + 16);
  const rh = Math.min(360, Math.ceil(ink.h * 1.6) + 16);
  return { rw, rh, w, h, alpha, energy, mass, bgColor };
}

function probe(ref, text, ink, fam, fontWeight, hi = false) {
  const { w, h, alpha, energy } = ref;
  const ctx = hi ? ref.high : ref.raster;
  // Only catalogue names and generated CSS identifiers reach the font parser.
  const names = fam.source !== "system" ? [fam.cssFamily] : fam.localNames;
  let fallback = "sans-serif";
  if (fam.source !== "system") {
    fallback = fam.category === "serif" ? '"Noto Serif SC", "SimSun", serif'
      : fam.category === "mono" ? '"Consolas", monospace'
      : '"Noto Sans SC", "Microsoft YaHei", sans-serif';
  }
  const stack = names.map(s => '"' + s + '"').join(", ") + ", " + fallback;
  function metrics(size) {
    ctx.font = fontWeight + " " + size + "px " + stack;
    const m = ctx.measureText(text);
    return {
      left: m.actualBoundingBoxLeft, top: m.actualBoundingBoxAscent,
      width: m.actualBoundingBoxLeft + m.actualBoundingBoxRight,
      height: m.actualBoundingBoxAscent + m.actualBoundingBoxDescent,
    };
  }
  const base = metrics(64);
  if (!base.width || !base.height) return null;
  const fromW = ink.w * 64 / base.width, fromH = ink.h * 64 / base.height;
  const fitWidth = text.length > 1 && Math.abs(fromW - fromH) <= Math.max(3, 0.12 * fromH);
  const estimate = fitWidth ? fromW : fromH;
  const fontSize = clamp(hi ? Math.round(estimate*4)/4 : Math.round(estimate), 6, 512);
  const m = hi ? base : metrics(fontSize);
  const k = hi ? fontSize / 64 : 1;
  if (!m.width || !m.height) return null;
  // Rasterize at natural size before resizing. Scaling the text context
  // changes hinting and gives a misleading stroke width at small sizes.
  const rw = Math.round(m.width), rh = Math.round(m.height);
  if (rw < 1 || rh < 1) return null;
  ref.ctx.clearRect(0, 0, w, h);
  ref.ctx.imageSmoothingQuality = hi ? "high" : "low";
  if (rw <= ctx.canvas.width && rh <= ctx.canvas.height) {
    ctx.clearRect(0, 0, rw + 1, rh + 1);
    ctx.fillText(text, m.left, m.top);
    ref.ctx.drawImage(ctx.canvas, 0, 0, rw, rh, 0, 0, w, h);
  } else {
    // Keep oversized titles within the scratch canvas budget.
    ref.ctx.save();
    ref.ctx.font = ctx.font;
    ref.ctx.scale(w / m.width, h / m.height);
    ref.ctx.fillText(text, m.left, m.top);
    ref.ctx.restore();
  }
  const data = ref.ctx.getImageData(0, 0, w, h).data;
  let dot = 0, total = energy, mass = 0;
  for (let j = 0, i = 3; j < alpha.length; j++, i += 4) {
    dot += alpha[j] * data[i];
    total += data[i] ** 2;
    mass += data[i];
  }
  const scale = ink.w / (m.width*k);
  const distortion = Math.abs(Math.log(scale)) + Math.abs(Math.log(ink.h / (m.height*k)));
  const density = Math.abs(mass - ref.mass) / Math.max(1, mass + ref.mass);
  const score = 2 * dot / Math.max(1, total) - 0.18 * distortion - 0.42 * density;
  return {
    fontId: fam.id, fontSize, fontWeight, scaleX: clamp(scale, 0.65, 1.5),
    score, mass, left: m.left*k, top: m.top*k, nativeItalic: false, letterSpacing: 0, slantDeg: 0,
  };
}

// One-pixel stems change substantially with native hinting. For uncertain
// small labels, also compare an outline drawn large and reduced to the crop.
function thinInk(ref) {
  const { alpha, w } = ref;
  let area = 0, perimeter = 0;
  for (let i = 0; i < alpha.length; i++) {
    const a = alpha[i];
    if (a <= 25) continue;
    area += a;
    perimeter += 4 * a;
    if (i % w && alpha[i - 1] > 25) perimeter -= 2 * Math.min(a, alpha[i - 1]);
    if (i >= w && alpha[i - w] > 25) perimeter -= 2 * Math.min(a, alpha[i - w]);
  }
  return area > 0 && 2 * area < 1.6 * perimeter;
}

function reducedProbes(ref, sample, ink, list, trials) {
  if (!trials.length || trials[0].score >= 0.92 || !thinInk(ref)) return trials;
  ref.high ??= context(1600, 96);
  const refined = trials.map(seed => {
    const family = list.find(f => f.id === seed.fontId);
    if (!family.isVariable) return seed;
    let best = seed;
    for (const delta of [0, -50, -100, 50]) {
      const weight = seed.fontWeight + delta;
      if (weight < family.weightMin || weight > family.weightMax) continue;
      const variant = probe(ref, sample, ink, family, weight, true);
      if (variant && variant.score > best.score) best = variant;
    }
    delete best.mass;
    return best;
  }).sort((a, b) => b.score - a.score);
  return refined[0].score >= trials[0].score + 0.025 ? refined : trials;
}

// A single string can fit both tabular and proportional figures. Check whether
// that same face can explain the widths of earlier numbers from this column.
const numberRows = new WeakMap();

function compareNumberWidths(ctx, ref, sample, ink, color, list, trials) {
  if (ref.h < 12 || ref.w !== ink.w || trials.length <= 2 ||
      !/^[0-9.,:]{4,14}$/.test(sample)) return;
  const rows = numberRows.get(ctx) ?? [];
  const mask = sample.replace(/\d/g, "#");
  const rgb = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
  const nearby = rows.filter(row => {
    const prev = row.ink;
    if (row.mask !== mask || row.sample === sample || Math.abs(prev.h - ink.h) > 1 ||
        ink.y - prev.y <= 3 * ink.h || rgb.some((v, i) => Math.abs(v - row.rgb[i]) >= 18)) return false;
    const dx = prev.x - ink.x, dw = prev.w - ink.w;
    return Math.min(Math.abs(dx), Math.abs(dx + dw / 2), Math.abs(dx + dw)) <= ink.h * 0.32;
  }).slice(-8);
  if (!rows.some(row => row.ink.x === ink.x && row.ink.y === ink.y)) {
    rows.push({ ink, sample, mask, rgb });
    if (rows.length > 48) rows.shift();
    numberRows.set(ctx, rows);
  }
  if (nearby.length < 3) return;
  const meter = context(1, 1);
  const floor = trials[0].score - 0.18;
  const width = text => {
    const m = meter.measureText(text);
    return m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
  };
  for (const trial of trials.slice(0, 14)) {
    if (trial.score < floor) break;
    const family = list.find(f => f.id === trial.fontId);
    meter.font = trial.fontWeight + ' 96px "' + family.cssFamily + '"';
    const own = width(sample);
    if (!own) continue;
    let error = 0;
    for (const row of nearby) {
      const expected = width(row.sample) * ink.w / own;
      error += clamp(Math.abs(expected - row.ink.w) - 1.25, 0, 8);
    }
    trial.score -= Math.min(0.17, 0.75 * error / (nearby.length * ink.h));
  }
  trials.sort((a, b) => b.score - a.score);
}

const isFixed = f => f.source === "bundled" && !f.isVariable;

export function prepareSeed(ctx, text, box, inkBox, color) {
  const ink = inkBox?.w > 0 && inkBox?.h > 0 ? inkBox : box;
  const original = String(text || "").trim();
  const numeric = narrowNumbers(original);
  const sample = (numeric || original).slice(0, 128);
  const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(sample);
  const preferCondensed = Boolean(numeric && ink.w < ink.h * sample.length * 0.64);
  const vertical = hasCjk && sample.length > 1 && ink.h > ink.w * 1.65;
  // Mixed UI labels often use a Latin face with CJK fallback in one CSS run.
  const mixed = hasCjk && /[0-9A-Za-z]/.test(sample);
  const ref = thumbnail(ctx, ink, color);
  return { original, sample, numeric, ink, vertical, mixed, hasCjk, preferCondensed, ref };
}

function suitableFonts(catalog, { hasCjk, mixed }) {
  return catalog.filter(f => !hasCjk || f.supportsCjk || mixed);
}

export function probeFonts(seed, catalog) {
  const { original, sample, numeric, ink, vertical, hasCjk, preferCondensed } = seed;
  const list = suitableFonts(catalog, seed);
  const { w, h, rw, rh } = seed.ref;
  const ref = { ...seed.ref, ctx: context(w, h), raster: context(rw, rh) };
  let trials = [];
  if (sample && !vertical && original.length <= 128 && !/[\r\n]/.test(sample)) {
    // Short numeric strings can look alike across different condensed
    // families. Require a more decisive match for a fixed digit face.
    const enoughLetters = (sample.match(/[a-z]/ig) || []).length >= 4 && !hasCjk;
    const fixedTrials = [];
    for (const fam of list.slice(0, 64)) {
      const fixed = isFixed(fam);
      if (fixed && !enoughLetters && !(numeric && sample.length >= 3)) continue;
      let best = null;
      let minWeight = 1, maxWeight = 1000;
      for (const weight of weightsFor(fam)) {
        if (weight < minWeight || weight > maxWeight) continue;
        const candidate = probe(ref, sample, ink, fam, weight);
        if (!candidate) continue;
        // Once this face is visibly too heavy, skip still heavier weights
        // (and conversely). Tiny hinted glyphs can change discontinuously.
        if (ref.h >= 12 && ref.mass) {
          if (candidate.mass > ref.mass * 1.12) maxWeight = weight;
          if (candidate.mass < ref.mass * 0.89) minWeight = weight;
        }
        if (preferCondensed && fam.category === "condensed") candidate.score += 0.012;
        if (!best || candidate.score > best.score) best = candidate;
      }
      if (best) {
        delete best.mass;
        if (fixed) {
          ref.high ??= context(1600, 96);
          const reduced = probe(ref, sample, ink, fam, fam.weightMin, true);
          fixedTrials.push(reduced && reduced.score > best.score ? reduced : best);
        } else trials.push(best);
      }
    }
    if (fixedTrials.length) {
      const bestExisting = Math.max(0, ...trials.map(p => p.score));
      // Only shortlist a fixed weight when it explains the outline at
      // least as well as the other faces within the thumbnail's precision.
      for (const best of fixedTrials) {
        if (best.score < 0.85 || best.score < bestExisting - 0.025) continue;
        if (numeric && (best.score < 0.93 || best.score < bestExisting + 0.02)) continue;
        delete best.mass;
        trials.push(best);
      }
    }
    trials.sort((a, b) => b.score - a.score);
    if (!hasCjk && /[a-z]/i.test(sample) && ink.h <= 26 && ink.w <= 192) {
      trials = reducedProbes(ref, sample, ink, list, trials);
    }
  }
  return trials;
}

export function seedStyle(ctx, text, box, inkBox, color, seed, matches) {
  seed ??= prepareSeed(ctx, text, box, inkBox, color);
  const { original, sample, numeric, ink, vertical, hasCjk, preferCondensed, ref } = seed;
  const catalog = families();
  const list = suitableFonts(catalog, seed);
  const trials = matches ?? probeFonts(seed, catalog);
  // Consult other rows in reading order even if worker replies arrive out of order.
  if (numeric) compareNumberWidths(ctx, ref, sample, ink, color, list, trials);
  const probes = trials.slice(0, 8);
  const winner = probes[0];
  const ids = [...new Set([...trials.map(t => t.fontId), ...list.filter(f => !isFixed(f)).map(f => f.id)])].slice(0, 24);
  const fontSize = winner?.fontSize ?? clamp(Math.round(vertical ? ink.w : ink.h * 0.95), 6, 512);
  const scaleX = winner?.scaleX ?? 1;
  const family = list.find(f => f.id === ids[0]);
  return {
    fontId: ids[0], suggestedFontIds: ids, fontSize, fontWeight: winner?.fontWeight ?? 400,
    scaleX, slantDeg: 0, nativeItalic: false, letterSpacing: 0, lineHeight: 1.15,
    color, bgColor: ref.bgColor, opacity: 1, strokeColor: "#ffffff", strokeWidth: 0,
    blurPx: 0, noiseAmount: 0, align: "left", verticalAlign: "middle", vertical,
    inkOffsetY: vertical ? 0 : ink.y + ink.h / 2 - box.y - box.h / 2,
    ...(winner ? {
      inkOffsetX: ink.x - box.x + winner.left * scaleX,
      baselineOffset: ink.y - box.y - box.h / 2 + winner.top,
    } : {}),
    hints: {
      hasCjk, isNumericOnly: Boolean(numeric), preferCondensed, isSerif: family?.category === "serif",
      isVertical: vertical, detectedSlantDeg: 0, matchIou: null, probes, referenceSize: fontSize,
      ...(numeric && numeric !== original ? { numericProbe: numeric } : {}),
    },
  };
}
