import { LibreDwg, Dwg_File_Type, createModule } from './lib/libredwg.js';
import { SceneBuilder, buildDrawing, finalize, normName, stripExt } from './build.js';

let lib = null;
let initPromise = null;
const post = (m, t) => self.postMessage(m, t || []);

async function init() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const url = new URL('./lib/libredwg-web.wasm', import.meta.url);
    const res = await fetch(url);
    if (!res.ok) throw new Error('엔진 파일을 받지 못했어요 (' + res.status + ')');
    const total = +res.headers.get('content-length') || 7878939;
    const reader = res.body.getReader();
    const chunks = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      post({ type: 'engine-progress', got, total });
    }
    const bin = new Uint8Array(got); let o = 0;
    for (const c of chunks) { bin.set(c, o); o += c.length; }
    const mod = await createModule({ wasmBinary: bin.buffer, locateFile: (f) => new URL('./lib/' + f, import.meta.url).href, print: () => {}, printErr: () => {} });
    lib = LibreDwg.createByWasmInstance(mod);
    post({ type: 'engine-ready' });
  })();
  return initPromise;
}

function decodeDxf(buf) {
  const u8 = new Uint8Array(buf);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(u8); }
  catch { return new TextDecoder('euc-kr').decode(u8); }
}

function parse(name, buf) {
  const u8 = new Uint8Array(buf);
  const isDwg = u8[0] === 0x41 && u8[1] === 0x43 && u8[2] === 0x31; // "AC1"
  const isDxf = !isDwg && /\.dxf$/i.test(name);
  if (!isDwg && !isDxf) throw new Error('DWG/DXF 파일이 아니에요');
  if (isDwg && u8[3] === 0x30 && u8[4] === 0x30 && u8[5] < 0x31 + 0) { /* very old, still try */ }
  const ptr = isDwg ? lib.dwg_read_data(buf.slice(0), Dwg_File_Type.DWG) : lib.dwg_read_data(decodeDxf(buf), Dwg_File_Type.DXF);
  if (!ptr) throw new Error('도면을 읽지 못했어요. 캐드에서 2018 버전 DWG로 다시 저장해 보세요.');
  let ver = '';
  try { const v = lib.dwg_get_version_type(ptr); ver = v?.description || v?.name || ''; } catch {}
  const db = lib.convert(ptr);
  try { lib.dwg_free(ptr); } catch {}
  return { db, ver };
}

self.onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.type === 'init') { await init(); return; }
    if (m.type === 'open') {
      await init();
      const t0 = performance.now();
      post({ type: 'stage', text: '도면 읽는 중… (' + m.main.name + ')' });
      const { db, ver } = parse(m.main.name, m.main.buf);
      const pool = new Map();
      for (const f of m.pool) pool.set(normName(f.name), f);
      const B = new SceneBuilder();
      const xrefByName = new Map();
      const parsed = new Map();
      const mkResolver = (parentIdx) => (blk) => {
        const key = (parentIdx >= 0 ? parentIdx + '>' : '') + blk.name;
        let idx = xrefByName.get(key);
        if (idx === undefined) {
          idx = B.xrefs.length;
          const rec = { name: blk.name, path: blk.xrefPath, status: 'missing', file: null, parent: parentIdx, overlay: !!(blk.flags & 8) };
          B.xrefs.push(rec); xrefByName.set(key, idx);
          {
            const cand = [normName(blk.xrefPath), normName(blk.name + '.dwg'), normName(blk.name + '.dxf')];
            const f = cand.map((c) => pool.get(c)).find(Boolean);
            if (f) {
              const pk = normName(f.name);
              if (!parsed.has(pk)) {
                post({ type: 'stage', text: 'XREF 읽는 중… (' + f.name + ')' });
                try { parsed.set(pk, parse(f.name, f.buf).db); } catch (e) { parsed.set(pk, null); rec.error = String(e.message || e); }
              }
              rec.db = parsed.get(pk); rec.file = f.name;
              rec.status = rec.db ? 'loaded' : 'error';
            }
            if (!rec.db && blk.entities && blk.entities.length) rec.status = 'embedded';
          }
        }
        const rec = B.xrefs[idx];
        return { index: idx, db: rec.status === 'loaded' ? rec.db : null };
      };
      post({ type: 'stage', text: '화면 만드는 중…' });
      const opts = { xrefIndex: -1, depth: 0, resolveXref: mkResolver(-1) };
      opts.resolveChild = (idx) => mkResolver(idx);
      buildDrawing(B, db, opts);
      for (const x of B.xrefs) delete x.db;
      const { msg, transfer } = finalize(B);
      const units = db.header?.INSUNITS ?? 0;
      post({ type: 'scene', scene: { ...msg, name: m.main.name, ver, units, ms: Math.round(performance.now() - t0) } }, transfer);
    }
  } catch (e) {
    post({ type: 'error', text: String(e && e.message ? e.message : e) });
  }
};
