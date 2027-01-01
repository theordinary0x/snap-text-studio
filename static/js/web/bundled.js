import { setBundledFamilies } from "./fonts.js?v=8acc14bd690a";

// Only Latin/number subsets of OFL faces. Each gets a private CSS name:
// an installed single-weight font with the same name must not shadow the axis.
const faces = [
  ["Inter", 100, 900],
  ["Roboto", 100, 900],
  ["Roboto Condensed", 100, 900, "condensed"],
  ["Montserrat", 100, 900],
  ["Oswald", 200, 700, "condensed"],
  ["DM Sans", 100, 900],
  ["JetBrains Mono", 100, 800, "mono"],
  ["Archivo Narrow", 400, 700, "condensed"],
  ["Plus Jakarta Sans", 200, 800],
  ["Antonio", 100, 700, "condensed"],
  ["Barlow Condensed", 700, 700, "condensed"],
  ["Fira Sans Condensed", 500, 500, "condensed"],
];

let ready;
const sources = [];

export function workerFaces() {
  return sources;
}

async function register() {
  const loaded = new Map();
  const pending = faces.map(async ([family, weightMin, weightMax, category = "sans"]) => {
    const name = family.toLowerCase().replaceAll(" ", "-");
    const cssFamily = "SnapVF-" + name;
    const fixed = weightMin === weightMax;
    const file = fixed ? name + "-" + weightMin : name;
    const url = new URL("../../fonts/" + file + ".woff2", import.meta.url);
    const response = await fetch(url);
    if (!response.ok) throw new Error("无法加载 " + family);
    // Register the same subset in each matcher, without fetching it again.
    // A lone static face must not acquire synthetic bold during calibration.
    const weight = fixed ? "100 900" : weightMin + " " + weightMax;
    const source = { cssFamily, bytes: await response.arrayBuffer(), weight };
    const face = new FontFace(cssFamily, source.bytes, { weight });
    await face.load();
    loaded.set(family, { source, face, entry: {
      id: "bundled-" + name, family, displayName: family, cssFamily,
      source: "bundled", serveMode: "url", faces: [], category,
      supportsDigits: true, supportsCjk: false, isVariable: !fixed,
      weightMin, weightMax, widthMin: 100, widthMax: 100,
    } });
  });
  // Do not change the available faces underneath an ongoing calibration.
  // On a slow network, use the subset that is ready and the system fonts.
  let timer;
  await Promise.race([
    Promise.allSettled(pending),
    new Promise(resolve => { timer = setTimeout(resolve, 3000); }),
  ]);
  clearTimeout(timer);
  const entries = [];
  for (const [family] of faces) {
    const item = loaded.get(family);
    if (!item) continue;
    document.fonts.add(item.face);
    sources.push(item.source);
    entries.push(item.entry);
  }
  setBundledFamilies(entries);
}

export function prepareFonts() {
  return ready ??= register();
}
