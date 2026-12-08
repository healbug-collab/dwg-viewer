import { LibreDwg, Dwg_File_Type, createModule } from './lib/libredwg.js';
import { SceneBuilder, buildDrawing, finalize } from './build.js';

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

// XREF files are requested from the page only when a drawing needs them.
let filesWaiter = null;
const requestFiles = (list) => new Promise((res) => { filesWaiter = res; post({ type: 'need', list }); });
const xrefRefs = (db) => (db?.tables?.BLOCK_RECORD?.entries || [])
  .filter((b) => /\.(dwg|dxf)$/i.test(b.xrefPath || ''))
  .map((b) => ({ xrefPath: b.xrefPath, blockName: b.name, embedded: (b.entities || []).length > 0 }));

self.onmessage = async (ev) => {
  const m = ev.data;
  if (m.type === 'files') { const w = filesWaiter; filesWaiter = null; w?.(m.files || []); return; }
  try {
    if (m.type === 'init') { await init(); return; }
    if (m.type === 'open') {
      await init();
      const t0 = performance.now();
      post({ type: 'stage', text: '도면 읽는 중… (' + m.main.name + ')' });
      const { db, ver } = parse(m.main.name, m.main.buf);
      const mainPath = m.main.path || m.main.name;
      // fetch referenced drawings level by level (max 4 levels deep)
      const links = new Map();      // fromPath \n xrefPath -> file record | null
      const byPath = new Map();     // file path -> { name, path, db, error }
      let frontier = [{ path: mainPath, db }];
      for (let depth = 0; depth < 4 && frontier.length; depth++) {
        const reqs = [];
        for (const f of frontier) for (const x of xrefRefs(f.db)) {
          // XREF content saved inside the drawing is used as is (saves a lot of memory) unless the user asked for the files
          if (x.embedded && !m.preferExternal) continue;
          const id = f.path + '\n' + x.xrefPath;
          if (links.has(id)) continue;
          links.set(id, null);
          reqs.push({ id, from: f.path, xrefPath: x.xrefPath, blockName: x.blockName });
        }
        if (!reqs.length) break;
        post({ type: 'stage', text: 'XREF 찾는 중… (' + reqs.length + '개)' });
        const got = await requestFiles(reqs);
        const next = [];
        for (const g of got) {
          if (!g || !g.buf) continue;
          let fr = byPath.get(g.path);
          if (!fr) {
            fr = { name: g.name, path: g.path, db: null };
            post({ type: 'stage', text: 'XREF 읽는 중… (' + g.name + ')' });
            try { fr.db = parse(g.name, g.buf).db; } catch (e) { fr.error = String(e.message || e); }
            byPath.set(g.path, fr);
            if (fr.db) next.push(fr);
          }
          links.set(g.id, fr);
        }
        frontier = next;
      }
      const B = new SceneBuilder();
      const xrefByName = new Map();
      const mkResolver = (parentIdx, fromPath) => (blk) => {
        const key = (parentIdx >= 0 ? parentIdx + '>' : '') + blk.name;
        let idx = xrefByName.get(key);
        if (idx === undefined) {
          idx = B.xrefs.length;
          const rec = { name: blk.name, path: blk.xrefPath, status: 'missing', file: null, filePath: null, parent: parentIdx, overlay: !!(blk.flags & 8) };
          B.xrefs.push(rec); xrefByName.set(key, idx);
          const fr = links.get(fromPath + '\n' + blk.xrefPath);
          if (fr) {
            rec.file = fr.name; rec.filePath = fr.path;
            if (fr.db) { rec.db = fr.db; rec.status = 'loaded'; } else { rec.status = 'error'; rec.error = fr.error; }
          }
          if (!rec.db && blk.entities && blk.entities.length) rec.status = 'embedded';
        }
        const rec = B.xrefs[idx];
        return { index: idx, db: rec.status === 'loaded' ? rec.db : null };
      };
      post({ type: 'stage', text: '화면 만드는 중…' });
      const opts = { xrefIndex: -1, depth: 0, resolveXref: mkResolver(-1, mainPath) };
      opts.resolveChild = (idx) => mkResolver(idx, B.xrefs[idx]?.filePath || mainPath);
      buildDrawing(B, db, opts);
      for (const x of B.xrefs) delete x.db;
      const { msg, transfer } = finalize(B);
      const units = db.header?.INSUNITS ?? 0;
      post({ type: 'scene', scene: { ...msg, name: m.main.name, path: mainPath, ver, units, ms: Math.round(performance.now() - t0) } }, transfer);
    }
  } catch (e) {
    post({ type: 'error', text: String(e && e.message ? e.message : e) });
  }
};
