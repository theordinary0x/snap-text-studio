// Standard IJG tables in DQT order. Only support the same narrow subset as the
// local decoder, so an unknown encoder never receives a guessed compression level.
const base = [
  16,11,12,14,12,10,16,14,13,14,18,17,16,19,24,40,
  26,24,22,22,24,49,35,37,29,40,58,51,61,60,57,51,
  56,55,64,72,92,78,64,68,87,69,55,56,80,109,81,87,
  95,98,103,104,103,62,77,113,121,112,100,120,92,101,103,99,
  17,18,18,24,21,24,47,26,26,47,99,66,56,66,...Array(50).fill(99),
];
const maxBytes = 128 * 1024;

function upright(bytes) {
  if (bytes.length < 6 || bytes[4] || bytes[5]) return false;
  const tiff = new DataView(bytes.buffer, bytes.byteOffset + 6, bytes.length - 6);
  const order = tiff.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) return false;
  const le = order === 0x4949;
  const u16 = i => tiff.getUint16(i, le), u32 = i => tiff.getUint32(i, le);
  if (u16(2) !== 42) return false;
  const ifd = u32(4);
  if (ifd < 8) return false;
  const end = ifd + 2 + 12 * u16(ifd);
  if (end + 4 > tiff.byteLength) return false;
  for (let i = ifd + 2; i < end; i += 12) {
    if (u16(i) === 274 && (u16(i+2) !== 3 || u32(i+4) !== 1 || u16(i+8) !== 1)) return false;
  }
  return true;
}

function parse(bytes) {
  const u16 = i => (bytes[i] << 8) + bytes[i+1];
  if (u16(0) !== 0xffd8) return null;
  const tables = [], layout = [1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  let frame = false, pos = 2;
  while (pos + 4 <= bytes.length) {
    if (bytes[pos++] !== 255) return null;
    while (bytes[pos] === 255) pos++;
    const marker = bytes[pos++], len = u16(pos), end = pos + len;
    if (!(len >= 2 && end <= bytes.length)) return null;
    const data = bytes.subarray(pos+2, end);
    pos = end;
    if (marker === 0xda) {
      if (!frame || !tables[0] || !tables[1] || !data[0] || data[0] > 3 || len !== 6 + 2*data[0]) return null;
      for (let q = 50; q <= 99; q++) {
        const scale = 200 - 2 * q;
        if (base.every((v, i) => tables[i>>6][i&63] === Math.max(1, Math.round(v * scale / 100)))) return q;
      }
      return null;
    }
    if (marker === 0xdb) {
      if (data.length % 65 || !data.length || data.length > 130) return null;
      for (let i = 0; i < data.length; i += 65) {
        const id = data[i];
        if (id > 1 || tables[id]) return null;
        tables[id] = data.subarray(i+1, i+65);
      }
    } else if (marker === 0xc0 || marker === 0xc2) {
      if (frame || len !== 17 || data[0] !== 8 || !(data[1] || data[2]) || !(data[3] || data[4]) ||
          data[5] !== 3 || !layout.every((v,i) => data[i+6] === v)) return null;
      frame = true;
    } else if (marker === 0xe1 && String.fromCharCode(...data.subarray(0,4)) === "Exif") {
      if (!upright(data)) return null;
    } else if (marker === 0xee && String.fromCharCode(...data.subarray(0,5)) === "Adobe") {
      if (data[11] !== 1) return null;
    } else if ((marker < 0xe0 || marker > 0xef) && ![0xc4,0xdd,0xfe].includes(marker)) {
      return null;
    }
  }
  return null;
}

export async function readJpegQuality(file) {
  try {
    return parse(new Uint8Array(await file.slice(0, maxBytes).arrayBuffer()));
  } catch {
    return null;
  }
}
