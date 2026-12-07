// Lightweight ZIP reader for very large archives.
// Reads only the central directory up front and extracts single entries on demand
// (File.slice + DecompressionStream), so a multi-GB ZIP never has to fit in memory.

const u16 = (v, o) => v.getUint16(o, true);
const u32 = (v, o) => v.getUint32(o, true);
const u64 = (v, o) => v.getUint32(o, true) + v.getUint32(o + 4, true) * 4294967296;
const readSlice = async (file, start, end) => new DataView(await file.slice(start, end).arrayBuffer());

function decodeName(bytes, utf8) {
  if (utf8) return new TextDecoder('utf-8').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('euc-kr').decode(bytes); } // Windows Korean ZIPs (CP949)
}

export const canStream = typeof DecompressionStream !== 'undefined';

export async function listZip(file) {
  const size = file.size;
  const tailLen = Math.min(size, 65557 + 22);
  const tail = await readSlice(file, size - tailLen, size);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (u32(tail, i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('ZIP 파일 구조를 읽지 못했어요 (손상됐거나 ZIP이 아니에요)');
  let count = u16(tail, eocd + 10), cdSize = u32(tail, eocd + 12), cdOff = u32(tail, eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
    // ZIP64: locator sits right before the classic end record
    const locAbs = size - tailLen + eocd - 20;
    const loc = await readSlice(file, locAbs, locAbs + 20);
    if (u32(loc, 0) !== 0x07064b50) throw new Error('ZIP64 정보를 찾지 못했어요');
    const z64 = u64(loc, 8);
    const rec = await readSlice(file, z64, z64 + 56);
    count = u64(rec, 32); cdSize = u64(rec, 40); cdOff = u64(rec, 48);
  }
  const cd = await readSlice(file, cdOff, cdOff + cdSize);
  const raw = new Uint8Array(cd.buffer, cd.byteOffset, cd.byteLength);
  const out = [];
  let p = 0;
  for (let n = 0; n < count && p + 46 <= cd.byteLength; n++) {
    if (u32(cd, p) !== 0x02014b50) break;
    const flags = u16(cd, p + 8), method = u16(cd, p + 10);
    let csize = u32(cd, p + 20), usize = u32(cd, p + 24);
    const nl = u16(cd, p + 28), xl = u16(cd, p + 30), cl = u16(cd, p + 32);
    let off = u32(cd, p + 42);
    let name = decodeName(raw.subarray(p + 46, p + 46 + nl), (flags & 0x800) !== 0);
    // extra fields: ZIP64 sizes/offset, Info-ZIP unicode path
    let e = p + 46 + nl;
    const eEnd = e + xl;
    while (e + 4 <= eEnd) {
      const id = u16(cd, e), len = u16(cd, e + 2);
      let q = e + 4;
      if (id === 0x0001) {
        if (usize === 0xffffffff) { usize = u64(cd, q); q += 8; }
        if (csize === 0xffffffff) { csize = u64(cd, q); q += 8; }
        if (off === 0xffffffff) { off = u64(cd, q); q += 8; }
      } else if (id === 0x7075 && len > 5) {
        name = new TextDecoder('utf-8').decode(raw.subarray(e + 9, e + 4 + len));
      }
      e += 4 + len;
    }
    p = eEnd + cl;
    if (name.endsWith('/')) continue;
    out.push({ name: name.replace(/\\/g, '/'), method, csize, usize, off, encrypted: (flags & 1) !== 0 });
  }
  return out;
}

export async function extractZipEntry(file, ent) {
  if (ent.encrypted) throw new Error('암호가 걸린 ZIP은 열 수 없어요');
  const lh = await readSlice(file, ent.off, ent.off + 30);
  if (u32(lh, 0) !== 0x04034b50) throw new Error('ZIP 안의 파일을 찾지 못했어요');
  const start = ent.off + 30 + u16(lh, 26) + u16(lh, 28);
  const data = file.slice(start, start + ent.csize);
  if (ent.method === 0) return data;
  if (ent.method !== 8) throw new Error('지원하지 않는 압축 방식이에요 (' + ent.method + ')');
  const stream = data.stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return await new Response(stream).blob();
}
