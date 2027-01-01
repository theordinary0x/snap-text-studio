/**
 * Central state store with lightweight undo/redo snapshots, LRU patch cache, and layer helpers.
 */

const MAX_HISTORY = 40;
const PATCH_CACHE_SOFT_LIMIT = 240;

export function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function createInitialState() {
  return {
    sessionId: null,
    imageFile: null,
    imageName: "edited-screenshot",
    originalFormat: "PNG",
    imageWidth: 0,
    imageHeight: 0,
    imageEl: null,

    fonts: [],
    fontById: new Map(),
    fontLoadEpoch: 0,

    layers: [],
    selectedIds: [],
    activeTool: "select", // "select" | "box" | "eyedropper"
    eyedropperTarget: "color", // "color" | "strokeColor" | "bgColorOverride"
    layerFilter: "all", // "all" | "enabled" | "manual"
    layerSearch: "",
    fontCategory: "recommended",
    fontScript: "all",
    fontSearch: "",
    fontDialogSource: "all",
    fontDialogScript: "all",
    fontDialogSearch: "",
    splitMixed: true,

    zoom: 1,
    panX: 0,
    panY: 0,
    compareOriginal: false,
    cleanPreview: false,
    spaceCompare: false,
    splitView: false,
    splitRatio: 0.5,
    ocrConfidence: 0.35,
    jpegQuality: null,

    history: [],
    historyIndex: -1,
    styleClipboard: null,
    patchImageCache: new Map(), // dataUrl -> HTMLImageElement (LRU order)
    layerCanvasCache: new Map(), // cacheKey -> { canvas, ox, oy }
    nextManualIndex: 1,
  };
}

export function getPrimarySelectedLayer(state) {
  if (!state.selectedIds.length) return null;
  const id = state.selectedIds[0];
  return state.layers.find((l) => l.id === id) || null;
}

export function pushHistory(state) {
  const snapshot = {
    layers: deepClone(state.layers),
    selectedIds: [...state.selectedIds],
  };
  if (state.historyIndex < state.history.length - 1) {
    state.history = state.history.slice(0, state.historyIndex + 1);
  }
  state.history.push(snapshot);
  if (state.history.length > MAX_HISTORY) {
    state.history.shift();
  }
  state.historyIndex = state.history.length - 1;
}

export function canUndo(state) {
  return state.historyIndex > 0;
}

export function canRedo(state) {
  return state.historyIndex >= 0 && state.historyIndex < state.history.length - 1;
}

export function applyHistoryStep(state, delta) {
  const next = state.historyIndex + delta;
  if (next < 0 || next >= state.history.length) return false;
  state.historyIndex = next;
  const snap = state.history[next];
  state.layers = deepClone(snap.layers);
  state.selectedIds = snap.selectedIds.filter((id) => state.layers.some((l) => l.id === id));
  return true;
}

export function setFonts(state, families) {
  state.fonts = families;
  state.fontById = new Map();
  for (const fam of families) {
    state.fontById.set(fam.id, fam);
  }
}

export function fixedWeight(family) {
  return family?.source === "bundled" && family.weightMin === family.weightMax
    ? family.weightMin : null;
}

export function getCssFontStack(state, fontId) {
  const fam = fontId ? state.fontById.get(fontId) : null;
  if (!fam) {
    return '"Noto Sans SC", "Microsoft YaHei", system-ui, sans-serif';
  }
  const quote = (name) =>
    `"${String(name)
      .replace(/[\r\n\f]+/g, " ")
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')}"`;
  if (fam.serveMode === "local") {
    const names = [...new Set([...(fam.localNames || []), fam.family])];
    return [...names.map(quote), "sans-serif"].join(", ");
  }
  const fallback =
    fam.category === "serif"
      ? '"Noto Serif SC", "SimSun", serif'
      : fam.category === "mono"
        ? '"Consolas", monospace'
        : '"Noto Sans SC", "Microsoft YaHei", sans-serif';
  // Native families must stay stable when a late webfont loads after raster calibration.
  if (fam.source === "system") {
    const nativeNames = [...new Set([fam.family, ...(fam.localNames || [])])].map(quote);
    return `${nativeNames.join(", ")}, ${quote(fam.cssFamily)}, ${fallback}`;
  }
  return `${quote(fam.cssFamily)}, ${fallback}`;
}

export function ensurePatchImage(state, dataUrl, onLoad) {
  if (!dataUrl) return null;
  const cached = state.patchImageCache.get(dataUrl);
  if (cached) {
    // Refresh entry order for true LRU semantics.
    state.patchImageCache.delete(dataUrl);
    state.patchImageCache.set(dataUrl, cached);
    return cached.complete && cached.naturalWidth > 0 ? cached : null;
  }
  const img = new Image();
  img.onload = () => {
    if (typeof onLoad === "function") onLoad();
  };
  img.src = dataUrl;
  state.patchImageCache.set(dataUrl, img);

  if (state.patchImageCache.size > PATCH_CACHE_SOFT_LIMIT) {
    // Only evict patches that are NOT currently active on screen to avoid render loops.
    const active = new Set();
    for (const l of state.layers) {
      if (l.visible && l.enabled && l.erase?.patchDataUrl) {
        active.add(l.erase.patchDataUrl);
      }
    }
    for (const key of [...state.patchImageCache.keys()]) {
      if (state.patchImageCache.size <= PATCH_CACHE_SOFT_LIMIT) break;
      if (!active.has(key)) state.patchImageCache.delete(key);
    }
  }
  return null;
}

export async function waitForPatchImage(state, dataUrl) {
  if (!dataUrl) return null;
  let img = state.patchImageCache.get(dataUrl);
  if (!img) {
    img = new Image();
    img.src = dataUrl;
    state.patchImageCache.set(dataUrl, img);
  }
  if (img.complete && img.naturalWidth > 0) return img;
  try {
    await img.decode();
    return img.naturalWidth > 0 ? img : null;
  } catch {
    return null;
  }
}

export function prunePatchCache(state) {
  const live = new Set();
  for (const l of state.layers) {
    if (l.erase?.patchDataUrl) live.add(l.erase.patchDataUrl);
  }
  for (const snap of state.history) {
    for (const l of snap.layers) {
      if (l.erase?.patchDataUrl) live.add(l.erase.patchDataUrl);
    }
  }
  for (const key of state.patchImageCache.keys()) {
    if (!live.has(key)) state.patchImageCache.delete(key);
  }
  const liveIds = new Set(state.layers.map((l) => l.id));
  for (const key of state.layerCanvasCache.keys()) {
    const id = key.split("\u0001", 1)[0];
    if (!liveIds.has(id)) state.layerCanvasCache.delete(key);
  }
}

/**
 * Determine smart split segments for mixed-font lines like "4.02 公里" or "241千卡".
 */
export function computeSplitSegments(text) {
  const raw = String(text || "");
  if (raw.trim().length < 2) return null;

  const spaceTokens = [];
  const wsRegex = /\S+/g;
  let m;
  while ((m = wsRegex.exec(raw)) !== null) {
    spaceTokens.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  if (spaceTokens.length >= 2) {
    return spaceTokens;
  }

  if (!(/[\u4e00-\u9fff]/.test(raw) && /[0-9A-Za-z]/.test(raw))) return null;

  const isCjk = (ch) => /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch);
  const charKind = (ch) => {
    if (/\s/.test(ch)) return "ws";
    if (/[：．％－＋，]/.test(ch)) return "num_punct";
    if (isCjk(ch)) return "cjk";
    if (ch === "(" || ch === "[") return "bracket_open";
    if (ch === ")" || ch === "]") return "bracket_close";
    if (/[/·•]/.test(ch)) return "sep";
    return "ascii";
  };
  const chars = Array.from(raw);
  const kinds = chars.map(charKind);
  const unresolved = new Set(["ws", "sep", "num_punct", "bracket_open", "bracket_close"]);
  const findNext = (from) => {
    for (let j = from + 1; j < kinds.length; j += 1) {
      if (!unresolved.has(kinds[j])) return kinds[j];
    }
    return null;
  };
  const findPrev = (from) => {
    for (let j = from - 1; j >= 0; j -= 1) {
      if (!unresolved.has(kinds[j])) return kinds[j];
    }
    return null;
  };
  for (let i = 0; i < kinds.length; i += 1) {
    if (kinds[i] === "num_punct") {
      const prv = findPrev(i);
      const nxt = findNext(i);
      kinds[i] = prv === "ascii" && nxt === "ascii" ? "ascii" : "cjk";
    } else if (kinds[i] === "bracket_open") {
      kinds[i] = findNext(i) || findPrev(i) || "ascii";
    } else if (kinds[i] === "bracket_close") {
      kinds[i] = findPrev(i) || findNext(i) || "ascii";
    } else if (kinds[i] === "sep") {
      const nxt = findNext(i);
      const prv = findPrev(i);
      kinds[i] = nxt === "cjk" ? "cjk" : (prv || nxt || "ascii");
    }
  }
  const runs = [];
  let i = 0;
  while (i < chars.length) {
    if (kinds[i] === "ws") { i += 1; continue; }
    const curKind = kinds[i];
    const start = i;
    let j = i + 1;
    while (j < chars.length) {
      if (kinds[j] === curKind) { j += 1; continue; }
      if (kinds[j] === "ws") {
        let nxtIdx = j + 1;
        while (nxtIdx < chars.length && kinds[nxtIdx] === "ws") nxtIdx += 1;
        if (nxtIdx < chars.length && kinds[nxtIdx] === curKind) { j = nxtIdx + 1; continue; }
      }
      break;
    }
    const seg = chars.slice(start, j).join("").trim();
    if (seg) runs.push({ text: seg, start, end: j, kind: curKind });
    i = j;
  }
  return runs.length >= 2 ? runs : null;
}

// Edits can introduce new spaces or script boundaries. Keep every source
// character exactly once even when the two strings no longer split alike.
export function sourceSegments(original, parts) {
  const source = computeSplitSegments(original);
  if (source?.length === parts.length) return source.map(s => s.text);
  const graphemes = typeof Intl.Segmenter === "function"
    ? [...new Intl.Segmenter().segment(original || "")].map(s => s.segment)
    : Array.from(original || "");
  const weights = parts.map(part => Array.from(part.text)
    .reduce((sum, ch) => sum + charVisualWeight(ch), 0));
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  let start = 0, used = 0;
  return weights.map((weight, i) => {
    used += weight;
    const remaining = weights.length - i - 1;
    const end = remaining
      ? Math.min(graphemes.length, Math.max(start + 1,
        Math.min(graphemes.length - remaining, Math.round(graphemes.length * used / total))))
      : graphemes.length;
    const piece = graphemes.slice(start, end).join("").trim();
    start = end;
    return piece;
  });
}

export function charVisualWeight(ch) {
  if (/\s/.test(ch)) return 0.35;
  if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch)) return 1.0;
  if (/[1ilI.:'"!|,]/.test(ch)) return 0.38;
  if (/[mwMW]/.test(ch)) return 0.85;
  return 0.56;
}
