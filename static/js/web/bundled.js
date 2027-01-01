import { setBundledFamilies } from "./fonts.js?v=dacc4072e32e";

// Only Latin/number subsets of OFL variable faces. Each gets a private CSS name:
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
];

let ready;

async function register() {
  const loaded = new Map();
  const pending = faces.map(async ([family, weightMin, weightMax, category = "sans"]) => {
    const name = family.toLowerCase().replaceAll(" ", "-");
    const cssFamily = "SnapVF-" + name;
    const url = new URL("../../fonts/" + name + ".woff2", import.meta.url);
    const face = new FontFace(cssFamily, 'url("' + url.href + '")', {
      weight: weightMin + " " + weightMax,
    });
    await face.load();
    loaded.set(family, { face, entry: {
      id: "bundled-" + name, family, displayName: family, cssFamily,
      source: "bundled", serveMode: "url", faces: [], category,
      supportsDigits: true, supportsCjk: false, isVariable: true,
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
    entries.push(item.entry);
  }
  setBundledFamilies(entries);
}

export function prepareFonts() {
  return ready ??= register();
}
