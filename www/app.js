import { listZip, extractZipEntry, canStream } from './zip.js';
// JG 뷰어 — main thread: UI, rendering, gestures, snapping and measuring.
const $ = (id) => document.getElementById(id);
const stage = $('stage'), cv = $('cv'), ov = $('ov');
const ctx = cv.getContext('2d'), octx = ov.getContext('2d');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = { get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };

// ---------------- state ----------------
let scene = null;          // from worker
let view = { s: 1, tx: 0, ty: 0 };
let lwtOn = store.get('lwt', true);
let W = 1, H = 1, DPR = 1;
let theme = store.get('theme', 'dark');
let mode = 'view';         // 'view' | 'measure'
let snapOn = true;
let xrefOn = [];
let renderVersion = 0;     // bumps when colours/visibility change (impostor caches)
let rafId = 0, needFull = false, gesture = null, idleTimer = 0;
let lastDrawMs = 0;
let toastT = 0;
const pointers = new Map();
let lastPointerType = 'touch';
let pinch = null, panStart = null, touchCursor = null, downInfo = null, lastTap = 0;
const meas = { list: [], a: null, cursor: null, snap: null, kind: 'dist', poly: [], areas: [], wall: [], walls: [], wallH: store.get('wallH', 2.4), pl: [], pls: [], vols: [], volH: store.get('volH', 1) };
const UNITS = { 0: '', 1: 'in', 2: 'ft', 3: 'mi', 4: 'mm', 5: 'cm', 6: 'm', 7: 'km', 14: 'dm' };

// ---------------- worker ----------------
// A fresh worker per drawing: the engine's memory (which never shrinks) is handed back after every open.
let worker = null;
let engineReady = false, pending = null, engineShown = false;
function onWorkerMessage(ev) {
  const m = ev.data;
  if (m.type === 'engine-progress') {
    if (engineShown) return;
    const p = Math.min(100, Math.round((m.got / m.total) * 100));
    $('engineText').textContent = '엔진 받는 중 ' + p + '%';
    $('engineBar').style.width = p + '%';
    $('loadBar').style.width = p + '%';
  } else if (m.type === 'engine-ready') {
    engineReady = true;
    if (!engineShown) { engineShown = true; $('engineText').textContent = '준비 완료 · 오프라인에서도 열려요'; $('engineBar').style.width = '100%'; }
  } else if (m.type === 'stage') {
    $('loadText').textContent = m.text;
  } else if (m.type === 'need') {
    answerXrefRequest(m.list);
  } else if (m.type === 'scene') {
    pending?.resolve(m.scene); pending = null;
    setTimeout(recycleWorker, 0);
  } else if (m.type === 'error') {
    if (pending) { pending.reject(new Error(m.text)); pending = null; }
    else if (!engineShown) { $('engineText').textContent = '엔진 오류: ' + m.text; }
    setTimeout(recycleWorker, 0);
  }
}
function spawnWorker() {
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = onWorkerMessage;
  worker.onerror = (e) => {
    if (!engineShown) $('engineText').textContent = '엔진을 시작하지 못했어요';
    if (pending) { pending.reject(new Error(e.message || '도면을 여는 중에 메모리가 부족했어요')); pending = null; setTimeout(recycleWorker, 0); }
  };
  worker.postMessage({ type: 'init' });
}
function recycleWorker() { try { worker?.terminate(); } catch {} spawnWorker(); }
spawnWorker();

// ---------------- files & library (도면함) ----------------
const normSeg = (s) => String(s || '').normalize('NFC').toLowerCase().replace(/[\s_\-]+/g, '');
function normName(s) {
  s = String(s || '').replace(/\\/g, '/');
  return normSeg(s.slice(s.lastIndexOf('/') + 1));
}
const segs = (p) => String(p || '').replace(/\\/g, '/').split('/').filter((x) => x && x !== '.');
const pathKey = (p) => segs(p).map(normSeg).join('/');
const isCad = (n) => /\.(dwg|dxf)$/i.test(n);
let jszipP = null;
function loadJSZip() {
  if (window.JSZip) return Promise.resolve(window.JSZip);
  if (!jszipP) jszipP = new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = 'lib/jszip.min.js';
    s.onload = () => res(window.JSZip); s.onerror = () => rej(new Error('ZIP 도구를 불러오지 못했어요'));
    document.head.appendChild(s);
  });
  return jszipP;
}
const decodeName = (bytes) => {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('euc-kr').decode(bytes); }
};
// library = { id, title, entries: [{ name, path, size, get() }], sources: [File] }
let library = null;
let currentEntry = null;
const SKIP = (p) => /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db|desktop\.ini)(\/|$)/i.test(p) || /(^|\/)\._/.test(p);
const KIND = [
  ['cad', /\.(dwg|dxf)$/i], ['pdf', /\.pdf$/i], ['img', /\.(jpe?g|png|gif|webp|bmp)$/i],
  ['xls', /\.(xlsx?|xlsm|csv)$/i], ['hwp', /\.(hwpx?)$/i], ['doc', /\.(docx?|pptx?|txt)$/i], ['zip', /\.(zip|7z|rar)$/i],
];
const kindOf = (n) => (KIND.find(([, r]) => r.test(n)) || ['etc'])[0];
const KIND_LABEL = { cad: '도면', pdf: 'PDF', img: '사진', xls: '엑셀', hwp: '한글', doc: '문서', zip: '압축', etc: '파일' };
const MIME = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12', csv: 'text/csv',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', txt: 'text/plain', hwp: 'application/x-hwp', hwpx: 'application/haansofthwpx',
  zip: 'application/zip', dwg: 'image/vnd.dwg', dxf: 'image/vnd.dxf' };
const mimeOf = (n) => MIME[(n.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
async function entriesFrom(files, multiZip) {
  const out = [];
  for (const f of files) {
    if (/\.zip$/i.test(f.name)) {
      const prefix = multiZip ? f.name.replace(/\.zip$/i, '') + '/' : '';
      if (canStream) {
        for (const ent of await listZip(f)) {
          if (SKIP(ent.name)) continue;
          const name = ent.name.slice(ent.name.lastIndexOf('/') + 1);
          out.push({ name, path: prefix + ent.name, size: ent.usize, kind: kindOf(name),
            blob: () => extractZipEntry(f, ent), get: async () => (await extractZipEntry(f, ent)).arrayBuffer() });
        }
      } else {
        const JSZip = await loadJSZip();
        const zip = await JSZip.loadAsync(f, { decodeFileName: decodeName });
        zip.forEach((path, entry) => {
          if (entry.dir || SKIP(path)) return;
          const name = path.slice(path.lastIndexOf('/') + 1);
          out.push({ name, path: prefix + path, size: entry._data?.uncompressedSize || 0, kind: kindOf(name),
            blob: () => entry.async('blob'), get: () => entry.async('arraybuffer') });
        });
      }
    } else {
      out.push({ name: f.name, path: f.webkitRelativePath || f.name, size: f.size, kind: kindOf(f.name), blob: async () => f, get: () => f.arrayBuffer() });
    }
  }
  return out;
}
function libTitle(files) {
  const zips = files.filter((f) => /\.zip$/i.test(f.name));
  if (zips.length === 1 && files.length === 1) return zips[0].name.replace(/\.zip$/i, '');
  if (zips.length) return zips[0].name.replace(/\.zip$/i, '') + (files.length > 1 ? ' 외 ' + (files.length - 1) + '개' : '');
  if (files.length === 1) return files[0].name.replace(/\.(dwg|dxf)$/i, '');
  return '고른 파일 ' + files.length + '개';
}
async function openLibrary(files, { id = null, title = null, save = true, openPath = null } = {}) {
  const multiZip = files.filter((f) => /\.zip$/i.test(f.name)).length > 1;
  const entries = await entriesFrom(files, multiZip);
  if (!entries.length) { toast('열 수 있는 파일이 없어요'); return; }
  entries.sort((a, b) => a.path.localeCompare(b.path, 'ko', { numeric: true }));
  library = { id: id || 'lib-' + Date.now(), title: title || libTitle(files), entries, sources: files };
  libDir = [];
  if (save) saveLibrary(library).then(renderSaved);
  const target = openPath && entries.find((e) => e.path === openPath);
  if (target) { closeLibrary(); return openAny(target); }
  if (entries.length === 1) { closeLibrary(); return openAny(entries[0]); }
  showLibrary();
}
async function addToLibrary(files) {
  if (!library) return openLibrary(files);
  const more = await entriesFrom(files, false);
  if (!more.length) { toast('추가할 파일이 없어요'); return false; }
  const seen = new Set(library.entries.map((e) => pathKey(e.path)));
  for (const e of more) if (!seen.has(pathKey(e.path))) library.entries.push(e);
  library.entries.sort((a, b) => a.path.localeCompare(b.path, 'ko', { numeric: true }));
  library.sources = [...library.sources, ...files];
  if (!library.tree) saveLibrary(library).then(renderSaved);
  return true;
}

// ---- whole phone folder (Android app only) ----
const nativeCall = (m, o = {}) => window.Capacitor.nativePromise('FileOpener', m, o);
function entriesFromTree(r) {
  const src = (u) => window.Capacitor.convertFileSrc(u);
  const fetchOk = async (u) => { const x = await fetch(src(u)); if (!x.ok) throw new Error('파일을 읽지 못했어요 (' + x.status + ')'); return x; };
  return (r.files || []).filter((f) => !SKIP(f.path)).map((f) => ({
    name: f.name, path: f.path, size: f.size || 0, kind: kindOf(f.name), uri: f.uri,
    blob: async () => (await fetchOk(f.uri)).blob(), get: async () => (await fetchOk(f.uri)).arrayBuffer(),
  }));
}
async function openTree(r, { id = null, save = true, openPath = null } = {}) {
  const entries = entriesFromTree(r);
  if (!entries.length) { toast('이 폴더에는 파일이 없어요'); return; }
  entries.sort((a, b) => a.path.localeCompare(b.path, 'ko', { numeric: true }));
  library = { id: id || 'tree-' + r.uri, title: r.name, entries, sources: [], tree: r.uri };
  libDir = [];
  if (save) saveLibrary(library).then(renderSaved);
  const target = openPath && entries.find((e) => e.path === openPath);
  if (target) { closeLibrary(); return openAny(target); }
  showLibrary();
}
async function pickPhoneFolder() {
  if (!isNative()) return toast('폴더 열기는 휴대폰 앱(APK)에서 돼요');
  try {
    $('loading').classList.add('show'); $('loadText').textContent = '폴더를 골라 주세요…';
    const r = await nativeCall('pickFolder');
    $('loadText').textContent = '폴더 읽는 중…';
    await openTree(r);
  } catch (e) {
    if (!/cancel/i.test(String(e?.message || e))) toast('폴더를 열지 못했어요: ' + (e.message || e));
  } finally { $('loading').classList.remove('show'); }
}

// XREF lookup: relative path from the drawing that references it first, then by file name
function findXrefEntry(req) {
  if (!library) return null;
  const fromDir = segs(req.from).slice(0, -1);
  const xp = String(req.xrefPath || '').replace(/\\/g, '/');
  const absolute = /^[a-z]:\//i.test(xp) || xp.startsWith('/') || xp.startsWith('//');
  const cadEntries = library.entries.filter((e) => e.kind === 'cad');
  const byKey = new Map(cadEntries.map((e) => [pathKey(e.path), e]));
  if (!absolute) {
    const out = [...fromDir];
    for (const s of segs(xp)) { if (s === '..') out.pop(); else out.push(s); }
    const hit = byKey.get(out.map(normSeg).join('/'));
    if (hit) return hit;
  }
  const names = new Set([normName(xp), normSeg(req.blockName + '.dwg'), normSeg(req.blockName + '.dxf')]);
  const cands = cadEntries.filter((e) => names.has(normSeg(e.name)));
  if (!cands.length) return null;
  const fromKey = fromDir.map(normSeg);
  const common = (e) => { const d = segs(e.path).slice(0, -1).map(normSeg); let n = 0; while (n < d.length && n < fromKey.length && d[n] === fromKey[n]) n++; return n; };
  cands.sort((a, b) => common(b) - common(a));
  return cands[0];
}
async function answerXrefRequest(list) {
  const files = [];
  for (const req of list) {
    const e = findXrefEntry(req);
    if (!e) { files.push({ id: req.id }); continue; }
    try { files.push({ id: req.id, name: e.name, path: e.path, buf: await e.get() }); }
    catch { files.push({ id: req.id }); }
  }
  worker.postMessage({ type: 'files', files });
}

// ---- saved libraries (kept on this device) ----
const IDB = {
  open() {
    return new Promise((res, rej) => {
      try {
        const r = indexedDB.open('jg-viewer', 2);
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains('libs')) d.createObjectStore('libs', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('recent')) d.createObjectStore('recent', { keyPath: 'key' });
        };
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      } catch (e) { rej(e); }
    });
  },
  async tx(mode, fn, store = 'libs') {
    const db = await IDB.open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode), st = t.objectStore(store);
      const out = fn(st);
      t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
      t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  },
};
async function saveLibrary(lib) {
  if (lib.tree) {
    try {
      await IDB.tx('readwrite', (st) => st.put({ id: lib.id, title: lib.title, savedAt: Date.now(), kind: 'tree', treeUri: lib.tree, size: lib.entries.reduce((a, e) => a + (e.size || 0), 0), count: lib.entries.length, cad: lib.entries.filter((e) => e.kind === 'cad').length, files: [] }));
    } catch {}
    return;
  }
  try {
    const files = lib.sources.map((f) => ({ name: f.name, path: f.webkitRelativePath || '', blob: f }));
    const size = files.reduce((a, f) => a + (f.blob.size || 0), 0);
    await IDB.tx('readwrite', (st) => st.put({ id: lib.id, title: lib.title, savedAt: Date.now(), size, count: lib.entries.length, cad: lib.entries.filter((e) => e.kind === 'cad').length, files }));
  } catch (e) {
    if (lib.sources.reduce((a, f) => a + f.size, 0) > 50 * 1048576) toast('기기 저장공간이 부족해서 이 도면함은 저장하지 못했어요. 지금은 그대로 볼 수 있어요.', 6000);
  }
}
async function listSaved() {
  try { return (await IDB.tx('readonly', (st) => st.getAll())) || []; } catch { return []; }
}
async function openSaved(id, openPath) {
  try {
    const rec = await IDB.tx('readonly', (st) => st.get(id));
    if (!rec) return toast('저장된 도면함을 찾지 못했어요');
    if (rec.kind === 'tree') {
      if (!isNative()) return toast('휴대폰 폴더 도면함은 앱(APK)에서만 열 수 있어요');
      $('loading').classList.add('show'); $('loadText').textContent = '폴더 다시 읽는 중… (' + rec.title + ')';
      try {
        const r = await nativeCall('listFolder', { uri: rec.treeUri });
        await openTree(r, { id: rec.id, save: false, openPath });
      } catch (e) {
        toast(/no_permission/.test(String(e?.message || e)) ? '폴더 접근 권한이 사라졌어요. 폴더를 다시 골라 주세요.' : '폴더를 읽지 못했어요: ' + (e.message || e), 6000);
      } finally { $('loading').classList.remove('show'); }
      IDB.tx('readwrite', (st) => { rec.savedAt = Date.now(); st.put(rec); }).catch(() => {});
      return;
    }
    const files = rec.files.map((f) => new File([f.blob], f.name));
    await openLibrary(files, { id: rec.id, title: rec.title, save: false, openPath });
    IDB.tx('readwrite', (st) => { rec.savedAt = Date.now(); st.put(rec); }).catch(() => {});
  } catch (e) { toast('도면함을 열지 못했어요: ' + (e.message || e)); }
}
async function deleteSaved(id) {
  try {
    await IDB.tx('readwrite', (st) => st.delete(id));
    const rs = await listRecent();
    await IDB.tx('readwrite', (st) => { for (const r of rs) if (r.libId === id) st.delete(r.key); }, 'recent');
  } catch {}
  renderSaved();
}
// ---- recently opened files ----
async function addRecent(e) {
  if (!library) return;
  try {
    await IDB.tx('readwrite', (st) => st.put({ key: library.id + '|' + e.path, libId: library.id, libTitle: library.title, path: e.path, name: e.name, kind: e.kind, at: Date.now() }), 'recent');
    const all = (await listRecent()).sort((a, b) => b.at - a.at);
    if (all.length > 40) await IDB.tx('readwrite', (st) => { for (const r of all.slice(40)) st.delete(r.key); }, 'recent');
  } catch {}
  renderSaved();
}
async function listRecent() {
  try { return (await IDB.tx('readonly', (st) => st.getAll(), 'recent')) || []; } catch { return []; }
}
function whenText(t) {
  const d = (Date.now() - t) / 1000;
  if (d < 60) return '방금';
  if (d < 3600) return Math.floor(d / 60) + '분 전';
  if (d < 86400) return Math.floor(d / 3600) + '시간 전';
  const dt = new Date(t); return dt.getMonth() + 1 + '월 ' + dt.getDate() + '일';
}
async function openRecent(r) {
  if (library && library.id === r.libId) {
    const e = library.entries.find((x) => x.path === r.path);
    if (e) { closeLibrary(); return openAny(e); }
  }
  return openSaved(r.libId, r.path);
}
const fmtSize = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');
async function renderSaved() {
  const box = $('saved'); if (!box) return;
  const list = (await listSaved()).sort((a, b) => b.savedAt - a.savedAt);
  const libIds = new Set(list.map((l) => l.id));
  const recent = (await listRecent()).filter((r) => libIds.has(r.libId)).sort((a, b) => b.at - a.at).slice(0, 6);
  if (!list.length) { box.innerHTML = ''; box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = (recent.length ? '<h3>최근 열어본 파일</h3>' + recent.map((r, i) =>
    '<button class="rc" data-i="' + i + '">' + ICONS[r.kind || 'cad'] + '<span><b>' + esc(r.name) + '</b><small>' + esc(r.libTitle) + ' · ' + whenText(r.at) + '</small></span></button>').join('') : '') +
    '<h3>저장된 도면함</h3>' + list.map((r) =>
    '<div class="sv" data-id="' + esc(r.id) + '"><button class="sv-open">' + ICONS.dir + '<span><b>' + esc(r.title) + '</b><small>' + (r.kind === 'tree' ? '휴대폰 폴더 · ' : '') + '파일 ' + (r.count || 0) + '개' + (r.cad != null ? ' · 도면 ' + r.cad + '개' : '') + ' · ' + fmtSize(r.size || 0) + '</small></span></button><button class="sv-del" aria-label="' + esc(r.title) + ' 지우기">지우기</button></div>').join('');
  box.querySelectorAll('.rc').forEach((el) => (el.onclick = () => openRecent(recent[+el.dataset.i])));
  box.querySelectorAll('.sv').forEach((el) => {
    el.querySelector('.sv-open').onclick = () => openSaved(el.dataset.id);
    const del = el.querySelector('.sv-del');
    del.onclick = () => {
      if (del.dataset.armed) return deleteSaved(el.dataset.id);
      del.dataset.armed = '1'; del.textContent = '정말 지울까요?'; del.classList.add('armed');
      setTimeout(() => { if (del.isConnected) { delete del.dataset.armed; del.textContent = '지우기'; del.classList.remove('armed'); } }, 3000);
    };
  });
}

// ---- library panel (explorer) ----
let libDir = [];
function treeAt(dir) {
  const folders = new Map(), files = [];
  const depth = dir.length, key = dir.map(normSeg).join('/');
  for (const e of library.entries) {
    const p = segs(e.path), d = p.slice(0, -1);
    if (d.slice(0, depth).map(normSeg).join('/') !== key) continue;
    if (d.length === depth) files.push(e);
    else { const f = d[depth]; const r = folders.get(f) || { name: f, count: 0, cad: 0 }; r.count++; if (e.kind === 'cad') r.cad++; folders.set(f, r); }
  }
  const cmp = (a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true });
  const order = { cad: 0, pdf: 1, img: 2 };
  return { folders: [...folders.values()].sort(cmp), files: files.sort((a, b) => (order[a.kind] ?? 3) - (order[b.kind] ?? 3) || cmp(a, b)) };
}
const svgI = (d, c) => '<svg viewBox="0 0 24 24" style="stroke:' + c + '">' + d + '</svg>';
const PAGE = '<path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4"/>';
const ICONS = {
  dir: svgI('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>', '#ffb066'),
  cad: svgI(PAGE + '<path d="M9 17v-5h3v2h3v3z"/>', '#8fb8e8'),
  pdf: svgI(PAGE + '<path d="M9 15h6M9 18h4"/>', '#ff7a7a'),
  img: svgI('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 16 5-5 4 4 3-3 6 6"/><circle cx="16" cy="9" r="1.5"/>', '#5fd38d'),
  xls: svgI(PAGE + '<path d="M9 12h6M9 15h6M9 18h6M12 12v6"/>', '#3fbf7f'),
  hwp: svgI(PAGE + '<path d="M9 13h6M9 16h6"/>', '#6aa8ff'),
  doc: svgI(PAGE + '<path d="M9 13h6M9 16h6M9 19h3"/>', '#9aa6b4'),
  zip: svgI(PAGE + '<path d="M11 6h2M11 9h2M11 12h2v3h-2z"/>', '#c9a86a'),
  etc: svgI(PAGE, '#9aa6b4'),
};
function fileRow(e, showPath, extra) {
  const cur = currentEntry === e;
  const dir = segs(e.path).slice(0, -1).join(' › ');
  const label = e.kind === 'cad' ? (/\.dxf$/i.test(e.name) ? 'DXF' : 'DWG') : KIND_LABEL[e.kind];
  return '<button class="lr file' + (cur ? ' cur' : '') + '" data-p="' + esc(e.path) + '">' + ICONS[e.kind] + '<span class="nm">' + esc(e.name.replace(/\.(dwg|dxf)$/i, '')) +
    '<small>' + (extra ? esc(extra) + ' · ' : '') + (showPath && dir ? esc(dir) + ' · ' : '') + label + (e.size ? ' · ' + fmtSize(e.size) : '') + (cur ? ' · 지금 보는 도면' : '') + '</small></span>' +
    (/xref/i.test(e.name) ? '<span class="st em">XREF</span>' : '') + '</button>';
}
async function renderLibrary() {
  if (!library) return;
  const q = $('libQ').value.trim().toLowerCase();
  $('libTitle').textContent = library.title;
  const nCad = library.entries.filter((e) => e.kind === 'cad').length;
  $('libCount').textContent = '파일 ' + library.entries.length + '개 · 도면 ' + nCad + '개';
  const crumbs = ['<button class="cr" data-d="0">' + esc(library.title) + '</button>'].concat(libDir.map((d, i) => '<button class="cr" data-d="' + (i + 1) + '">' + esc(d) + '</button>'));
  $('libCrumb').innerHTML = crumbs.join('<span class="sep">›</span>');
  $('libCrumb').hidden = !!q;
  $('libUp').disabled = !libDir.length && !q;
  let html = '';
  if (q) {
    const hits = library.entries.filter((e) => e.path.toLowerCase().includes(q) || normSeg(e.path).includes(normSeg(q)));
    html = hits.length ? hits.slice(0, 300).map((e) => fileRow(e, true)).join('') : '<div class="note">"' + esc(q) + '"이(가) 들어간 파일이 없어요</div>';
  } else {
    const { folders, files } = treeAt(libDir);
    if (!libDir.length) {
      const rs = (await listRecent()).filter((r) => r.libId === library.id).sort((a, b) => b.at - a.at).slice(0, 5);
      const items = rs.map((r) => [r, library.entries.find((e) => e.path === r.path)]).filter(([, e]) => e);
      if (items.length) html += '<div class="grp">최근 열어본 파일</div>' + items.map(([r, e]) => fileRow(e, true, whenText(r.at))).join('') + '<div class="grp">폴더</div>';
    }
    html += folders.map((f) => '<button class="lr dir" data-f="' + esc(f.name) + '">' + ICONS.dir + '<span class="nm">' + esc(f.name) + '<small>파일 ' + f.count + '개' + (f.cad ? ' · 도면 ' + f.cad + '개' : '') + '</small></span><svg class="chev" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg></button>').join('') +
      files.map((e) => fileRow(e, false)).join('');
    if (!folders.length && !files.length) html += '<div class="note">이 폴더는 비어 있어요</div>';
  }
  const body = $('libBody');
  body.innerHTML = html;
  body.scrollTop = 0;
  body.querySelectorAll('.dir').forEach((el) => (el.onclick = () => { libDir = [...libDir, el.dataset.f]; renderLibrary(); }));
  body.querySelectorAll('.file').forEach((el) => (el.onclick = () => {
    const e = library.entries.find((x) => x.path === el.dataset.p);
    if (e) { if (e.kind === 'cad' || e.kind === 'img') closeLibrary(); openAny(e); }
  }));
  $('libCrumb').querySelectorAll('.cr').forEach((el) => (el.onclick = () => { libDir = libDir.slice(0, +el.dataset.d); renderLibrary(); }));
}
function showLibrary() {
  if (!library) return pickFiles();
  closeSheet();
  if (currentEntry) libDir = segs(currentEntry.path).slice(0, -1);
  $('libQ').value = '';
  $('lib').classList.add('show');
  $('tOpen').classList.add('on');
  renderLibrary();
}
function closeLibrary() { $('lib').classList.remove('show'); $('tOpen').classList.remove('on'); }
$('libUp').onclick = () => { if ($('libQ').value) { $('libQ').value = ''; } else libDir = libDir.slice(0, -1); renderLibrary(); };
$('libClose').onclick = () => { closeLibrary(); if (!scene) $('empty').style.display = ''; };
$('libQ').oninput = renderLibrary;
$('libOpenNew').onclick = () => $('file').click();
$('libAdd').onclick = () => $('fileAdd').click();
$('libFolder').onclick = () => pickPhoneFolder();
$('btnFolder').onclick = () => pickPhoneFolder();
if (window.Capacitor?.isNativePlatform?.()) document.body.classList.add('native');

$('file').addEventListener('change', async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length) return;
  try { await openLibrary(files); } catch (err) { toast(err.message || String(err)); }
});
$('fileAdd').addEventListener('change', async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length) return;
  try {
    const ok = await addToLibrary(files);
    if (!ok) return;
    closeSheet();
    if ($('lib').classList.contains('show')) renderLibrary();
    else if (currentEntry) await openEntry(currentEntry, true);
  } catch (err) { toast(err.message || String(err)); }
});
const pickFiles = () => $('file').click();
$('btnOpen').onclick = pickFiles;
$('btnOpen2').onclick = () => (library ? showLibrary() : pickFiles());
$('tOpen').onclick = () => ($('lib').classList.contains('show') ? closeLibrary() : library ? showLibrary() : pickFiles());

// drag & drop for desktop
stage.addEventListener('dragover', (e) => { e.preventDefault(); stage.classList.add('drop'); });
stage.addEventListener('dragleave', () => stage.classList.remove('drop'));
stage.addEventListener('drop', async (e) => {
  e.preventDefault(); stage.classList.remove('drop');
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) openLibrary(files).catch((err) => toast(err.message));
});

async function openEntry(rec, keepView = false, preferExternal = false) {
  $('loading').classList.add('show');
  $('loadText').textContent = engineReady ? '도면 여는 중…' : '엔진 준비 중… (처음 한 번만)';
  try {
    if (!keepView && scene) { scene = null; ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height); } // free the old drawing first
    const buf = await rec.get();
    const sc = await new Promise((resolve, reject) => {
      pending = { resolve, reject };
      worker.postMessage({ type: 'open', main: { name: rec.name, path: rec.path, buf }, preferExternal });
    });
    sc.preferExternal = preferExternal;
    currentEntry = rec;
    const prevView = keepView && scene ? { ...view } : null;
    setScene(sc);
    if (prevView) view = prevView; else fitView();
    requestRender(true);
    addRecent(rec);
    updateSibBar();
  } catch (err) {
    toast(err.message || String(err), 6000);
  } finally {
    $('loading').classList.remove('show');
  }
}
// open any file from the library: drawings here, photos in the photo viewer, the rest in the phone's own apps
async function openAny(e) {
  if (e.kind === 'cad') return openEntry(e);
  if (e.kind === 'img') { addRecent(e); return showImage(e); }
  return openExternal(e);
}
const isNative = () => !!window.Capacitor?.isNativePlatform?.() && !!window.Capacitor?.nativePromise;
async function openExternal(e) {
  if (!isNative()) { toast(KIND_LABEL[e.kind] + ' 파일은 휴대폰 앱(APK)에서 다른 앱으로 열 수 있어요'); return; }
  if (e.uri) {
    try { await nativeCall('openUri', { uri: e.uri, mime: mimeOf(e.name) }); addRecent(e); }
    catch (err) { const m = String(err?.message || err); toast(/no_app/i.test(m) ? '이 파일을 열 수 있는 앱이 휴대폰에 없어요 (' + KIND_LABEL[e.kind] + ')' : '파일을 열지 못했어요: ' + m, 6000); }
    return;
  }
  $('loading').classList.add('show'); $('loadText').textContent = '파일 꺼내는 중… (' + e.name + ')';
  try {
    const blob = await e.blob();
    const cap = window.Capacitor;
    const { path } = await cap.nativePromise('FileOpener', 'begin', { name: e.name });
    const CH = 3 * 1024 * 1024; // multiple of 3 keeps base64 chunks independent
    for (let o = 0; o < blob.size; o += CH) {
      const b = new Uint8Array(await blob.slice(o, o + CH).arrayBuffer());
      let bin = '';
      for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
      await cap.nativePromise('FileOpener', 'append', { path, data: btoa(bin) });
      $('loadText').textContent = '파일 꺼내는 중… ' + Math.min(100, Math.round(((o + CH) / blob.size) * 100)) + '%';
    }
    await cap.nativePromise('FileOpener', 'open', { path, mime: mimeOf(e.name) });
    addRecent(e);
  } catch (err) {
    const m = String(err?.message || err);
    toast(/no_app|No Activity/i.test(m) ? '이 파일을 열 수 있는 앱이 휴대폰에 없어요 (' + KIND_LABEL[e.kind] + ')' : '파일을 열지 못했어요: ' + m, 6000);
  } finally { $('loading').classList.remove('show'); }
}

// ---- photo viewer ----
let imgUrl = null, imgT = { s: 1, x: 0, y: 0 };
const imgPtr = new Map(); let imgPinch = null;
async function showImage(e) {
  $('loading').classList.add('show'); $('loadText').textContent = '사진 여는 중…';
  try {
    const blob = await e.blob();
    if (imgUrl) URL.revokeObjectURL(imgUrl);
    imgUrl = URL.createObjectURL(new Blob([blob], { type: mimeOf(e.name) }));
    $('imgEl').src = imgUrl; $('imgName').textContent = e.name;
    imgT = { s: 1, x: 0, y: 0 }; applyImgT();
    $('imgv').classList.add('show');
  } catch (err) { toast('사진을 열지 못했어요: ' + (err.message || err)); }
  finally { $('loading').classList.remove('show'); }
}
function applyImgT() { $('imgEl').style.transform = 'translate(' + imgT.x + 'px,' + imgT.y + 'px) scale(' + imgT.s + ')'; }
$('imgClose').onclick = () => { $('imgv').classList.remove('show'); $('imgEl').src = ''; if (imgUrl) { URL.revokeObjectURL(imgUrl); imgUrl = null; } };
{
  const box = $('imgBox');
  box.addEventListener('pointerdown', (e) => { box.setPointerCapture(e.pointerId); imgPtr.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (imgPtr.size === 2) { const [a, b] = [...imgPtr.values()]; imgPinch = { d: Math.hypot(a.x - b.x, a.y - b.y), s: imgT.s }; } });
  box.addEventListener('pointermove', (e) => {
    const p = imgPtr.get(e.pointerId); if (!p) return;
    if (imgPtr.size === 2 && imgPinch) { imgPtr.set(e.pointerId, { x: e.clientX, y: e.clientY }); const [a, b] = [...imgPtr.values()]; imgT.s = Math.min(12, Math.max(0.5, imgPinch.s * Math.hypot(a.x - b.x, a.y - b.y) / imgPinch.d)); }
    else { imgT.x += e.clientX - p.x; imgT.y += e.clientY - p.y; imgPtr.set(e.pointerId, { x: e.clientX, y: e.clientY }); }
    applyImgT();
  });
  const up = (e) => { imgPtr.delete(e.pointerId); if (imgPtr.size < 2) imgPinch = null; };
  box.addEventListener('pointerup', up); box.addEventListener('pointercancel', up);
  box.addEventListener('wheel', (e) => { e.preventDefault(); imgT.s = Math.min(12, Math.max(0.5, imgT.s * Math.exp(-e.deltaY * 0.0015))); applyImgT(); }, { passive: false });
  box.addEventListener('dblclick', () => { imgT = imgT.s > 1.5 ? { s: 1, x: 0, y: 0 } : { s: 2.5, x: imgT.x, y: imgT.y }; applyImgT(); });
}

// ---- same-folder bar: flip through drawings in the folder of the one on screen ----
function siblings() {
  if (!library || !currentEntry) return [];
  const dir = pathKey(segs(currentEntry.path).slice(0, -1).join('/'));
  return library.entries.filter((e) => pathKey(segs(e.path).slice(0, -1).join('/')) === dir)
    .sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));
}
function updateSibBar() {
  const all = siblings(), cads = all.filter((e) => e.kind === 'cad');
  const bar = $('sib');
  if (all.length < 2) { bar.hidden = true; document.body.classList.remove('has-sib'); return; }
  const i = cads.indexOf(currentEntry);
  const folder = segs(currentEntry.path).slice(-2, -1)[0] || library.title;
  $('sibName').textContent = folder;
  $('sibPos').textContent = cads.length > 1 ? (i + 1) + ' / ' + cads.length + ' 도면' : '같은 폴더 파일 ' + all.length + '개';
  $('sibPrev').disabled = i <= 0; $('sibNext').disabled = i < 0 || i >= cads.length - 1;
  bar.hidden = false; document.body.classList.add('has-sib');
}
$('sibPrev').onclick = () => { const c = siblings().filter((e) => e.kind === 'cad'), i = c.indexOf(currentEntry); if (i > 0) openEntry(c[i - 1]); };
$('sibNext').onclick = () => { const c = siblings().filter((e) => e.kind === 'cad'), i = c.indexOf(currentEntry); if (i >= 0 && i < c.length - 1) openEntry(c[i + 1]); };
$('sibMid').onclick = () => {
  const all = siblings();
  const folder = segs(currentEntry.path).slice(-2, -1)[0] || library.title;
  openSheet(folder + ' · ' + all.length + '개', '<div class="note">같은 폴더에 있는 파일이에요. 눌러서 바로 바꿔 볼 수 있어요.</div>', all.map((e) => fileRow(e, false)).join(''));
  $('shBody').querySelectorAll('.file').forEach((el) => (el.onclick = () => {
    const e = all.find((x) => x.path === el.dataset.p);
    if (e) { closeSheet(); openAny(e); }
  }));
};
const openMain = openEntry;
renderSaved();

// ---------------- scene preparation ----------------
function prepGeom(g, ox, oy, tilesPerSide) {
  const [x0, y0, x1, y1] = g.bbox;
  const tw = Math.max((x1 - x0) / tilesPerSide, 1e-9), th = Math.max((y1 - y0) / tilesPerSide, 1e-9);
  g.ox = ox; g.oy = oy;
  let npts = 0;
  for (const gr of g.groups) {
    const tiles = new Map();
    const P = gr.pts, O = gr.offs, n = O.length, fill = gr.kind !== 'l';
    for (let k = 0; k < n; k++) {
      const s = O[k], e = k + 1 < n ? O[k + 1] : P.length;
      if (e - s < 4) continue;
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (let i = s; i < e; i += 2) {
        const x = P[i], y = P[i + 1];
        if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
      }
      const cx = Math.min(tilesPerSide - 1, Math.max(0, Math.floor(((bx0 + bx1) / 2 - x0) / tw)));
      const cy = Math.min(tilesPerSide - 1, Math.max(0, Math.floor(((by0 + by1) / 2 - y0) / th)));
      const id = cy * tilesPerSide + cx;
      let t = tiles.get(id);
      if (!t) { t = { p: new Path2D(), b: [Infinity, Infinity, -Infinity, -Infinity] }; tiles.set(id, t); }
      t.p.moveTo(P[s] - ox, P[s + 1] - oy);
      for (let i = s + 2; i < e; i += 2) t.p.lineTo(P[i] - ox, P[i + 1] - oy);
      if (fill) t.p.closePath();
      if (bx0 < t.b[0]) t.b[0] = bx0; if (by0 < t.b[1]) t.b[1] = by0; if (bx1 > t.b[2]) t.b[2] = bx1; if (by1 > t.b[3]) t.b[3] = by1;
      npts += (e - s) / 2;
    }
    gr.tiles = [...tiles.values()];
    gr.pts = null; // free
  }
  g.npts = npts;
}
const amul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const ainv = (m) => { const d = m[0] * m[3] - m[1] * m[2] || 1e-30; return [m[3] / d, -m[1] / d, -m[2] / d, m[0] / d, (m[2] * m[5] - m[3] * m[4]) / d, (m[1] * m[4] - m[0] * m[5]) / d]; };
const aapply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const ascale = (m) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;

function setScene(sc) {
  scene = sc;
  const [x0, y0, x1, y1] = sc.bbox;
  sc.ox = (x0 + x1) / 2; sc.oy = (y0 + y1) / 2;
  prepGeom(sc, sc.ox, sc.oy, 24);
  for (const d of sc.defs) { prepGeom(d, 0, 0, 12); d.imp = new Map(); d.vbbox = robustBBox(d); }
  for (const it of sc.instances) {
    const d = sc.defs[it.def], [a, b, c, e] = d.bbox;
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    const corners = [];
    if (it.clip) {
      it.clipPath = new Path2D();
      for (let q = 0; q < it.clip.length; q += 2) { corners.push([it.clip[q], it.clip[q + 1]]); it.clipPath[q ? 'lineTo' : 'moveTo'](it.clip[q], it.clip[q + 1]); }
      it.clipPath.closePath();
    } else corners.push([a, b], [c, b], [a, e], [c, e]);
    for (const [px, py] of corners) {
      const [x, y] = aapply(it.m, px, py);
      if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
    }
    it.wb = [bx0, by0, bx1, by1];
    it.k = ascale(it.m);
    it.inv = ainv(it.m);
  }
  xrefOn = sc.xrefs.map(() => true);
  renderVersion++;
  meas.list = []; meas.a = null; meas.poly = []; meas.areas = []; meas.wall = []; meas.walls = []; meas.pl = []; meas.pls = []; meas.vols = []; updateMeasureCard();
  // UI
  $('empty').style.display = 'none';
  const u = UNITS[sc.units] ?? '';
  $('title').innerHTML = esc(sc.name.replace(/\.(dwg|dxf)$/i, '')) + '<small>' + esc([sc.ver, u ? '단위 ' + u : '단위 없음'].filter(Boolean).join(' · ')) + '</small>';
  for (const id of ['tFit', 'tMeasure', 'tLayers', 'tXref']) $(id).disabled = false;
  const missing = sc.xrefs.filter((x) => x.status === 'missing' || x.status === 'error').length;
  $('xbadge').hidden = !missing; $('xbadge').textContent = missing;
  $('xwarn').classList.toggle('show', !!missing);
  $('xwarnText').textContent = missing ? 'XREF ' + missing + '개를 찾지 못했어요. 그 부분은 비어 보여요.' : '';
  if (sc.truncated) toast('도면이 너무 커서 일부만 표시했어요', 6000);
}
// bbox from tile extents, trimming far outliers (for impostor resolution)
function robustBBox(d) {
  const xs = [], ys = [];
  for (const gr of d.groups) for (const t of gr.tiles) { xs.push(t.b[0], t.b[2]); ys.push(t.b[1], t.b[3]); }
  if (!xs.length) return d.bbox;
  xs.sort((a, b) => a - b); ys.sort((a, b) => a - b);
  const q = (arr, p) => arr[Math.min(arr.length - 1, Math.max(0, Math.round(p * (arr.length - 1))))];
  return [q(xs, 0.01), q(ys, 0.01), q(xs, 0.99), q(ys, 0.99)];
}

// ---------------- view ----------------
function resize() {
  const r = stage.getBoundingClientRect();
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  W = Math.max(1, r.width); H = Math.max(1, r.height);
  for (const c of [cv, ov]) { c.width = Math.round(W * DPR); c.height = Math.round(H * DPR); }
  requestRender(true);
}
new ResizeObserver(resize).observe(stage);
function fitView() {
  if (!scene) return;
  const [x0, y0, x1, y1] = scene.bbox;
  const w = Math.max(x1 - x0, 1e-9), h = Math.max(y1 - y0, 1e-9);
  const pad = 24, topPad = 20;
  view.s = Math.min((W - pad * 2) / w, (H - pad * 2 - topPad) / h);
  view.tx = W / 2 - ((x0 + x1) / 2 - scene.ox) * view.s;
  view.ty = (H + topPad) / 2 + ((y0 + y1) / 2 - scene.oy) * view.s;
}
const w2s = (x, y) => [(x - scene.ox) * view.s + view.tx, -(y - scene.oy) * view.s + view.ty];
const s2w = (sx, sy) => [(sx - view.tx) / view.s + scene.ox, -(sy - view.ty) / view.s + scene.oy];
function zoomAt(sx, sy, f) {
  const ns = Math.min(Math.max(view.s * f, 1e-9), 1e6);
  f = ns / view.s;
  view.tx = sx - (sx - view.tx) * f; view.ty = sy - (sy - view.ty) * f; view.s = ns;
}
$('tFit').onclick = () => { fitView(); requestRender(true); };

// ---------------- colours ----------------
const cssCache = new Map();
function css(key) {
  const ck = theme + key;
  let v = cssCache.get(ck);
  if (v) return v;
  if (key === -7 || key < 0) v = theme === 'dark' ? '#f2f4f7' : '#111418';
  else {
    let r = (key >> 16) & 255, g = (key >> 8) & 255, b = key & 255;
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    if (theme === 'light' && lum > 0.55) { const f = 0.55 / lum; r *= f; g *= f; b *= f; }
    if (theme === 'dark' && lum < 0.18) { const f = 0.3 / Math.max(lum, 0.05); r = Math.min(255, r * f + 30); g = Math.min(255, g * f + 30); b = Math.min(255, b * f + 30); }
    v = 'rgb(' + (r | 0) + ',' + (g | 0) + ',' + (b | 0) + ')';
  }
  cssCache.set(ck, v);
  return v;
}
function colorOf(key, inst) {
  if (key === -1) return inst ? colorOf(inst.color, null) : css(-7);
  if (key === -2) return inst ? colorOf(scene.layers[inst.layer]?.color ?? -7, null) : css(-7);
  return css(key);
}
const layerVisible = (l, inst) => {
  if (l === -1) return inst ? scene.layers[inst.layer]?.on !== false : true;
  return scene.layers[l]?.on !== false;
};
const xrefVisible = (x) => x < 0 || (xrefOn[x] !== false && (scene.xrefs[x]?.parent < 0 || xrefVisible(scene.xrefs[x].parent)));
function applyTheme() {
  document.documentElement.style.setProperty('--cv', theme === 'dark' ? '#0d1014' : '#ffffff');
  renderVersion++;
  requestRender(true);
}
$('btnTheme').onclick = () => { theme = theme === 'dark' ? 'light' : 'dark'; store.set('theme', theme); applyTheme(); };
applyTheme();

// ---------------- rendering ----------------
function requestRender(full) {
  if (full) needFull = true;
  if (!rafId) rafId = requestAnimationFrame(frame);
}
function frame() {
  rafId = 0;
  if (!scene) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height); drawOverlay(); return; }
  if (gesture && gesture.snap) drawFromSnapshot();
  else if (needFull) { needFull = false; drawScene(ctx, cv.width, cv.height); }
  drawOverlay();
  drawScaleBar();
}
function vMatrix() { const a = DPR * view.s; return [a, 0, 0, -a, DPR * view.tx, DPR * view.ty]; }
function instMatrix(V, it) {
  const m = it.m;
  return amul(V, [m[0], m[1], m[2], m[3], m[4] - scene.ox, m[5] - scene.oy]);
}
function drawGroups(c, g, M, inst, viewRect, lwScale, minPx) {
  // M: device matrix for geometry local coords (already origin-adjusted for main)
  c.setTransform(M[0], M[1], M[2], M[3], M[4], M[5]);
  const lw = 1 / lwScale;
  for (const gr of g.groups) {
    if (!layerVisible(gr.layer, inst) || !xrefVisible(gr.xref)) continue;
    const col = colorOf(gr.color, inst);
    // lineweight (1/100 mm) shown like AutoCAD's LWT: ≤0.25 mm stays 1 px, thicker ones at ~96 dpi
    if (gr.kind === 'l') { c.strokeStyle = col; c.lineWidth = lwtOn && gr.lw > 25 ? lw * (gr.lw / 100) * (96 / 25.4) : lw; }
    else { c.fillStyle = col; c.globalAlpha = gr.kind === 'h' ? 0.22 : 1; }
    for (const t of gr.tiles) {
      const b = t.b;
      if (viewRect && (b[2] < viewRect[0] || b[0] > viewRect[2] || b[3] < viewRect[1] || b[1] > viewRect[3])) continue;
      if (minPx && (b[2] - b[0]) * minPx < 0.5 && (b[3] - b[1]) * minPx < 0.5 && gr.kind !== 'l') continue;
      if (gr.kind === 'l') c.stroke(t.p); else c.fill(t.p, gr.kind === 'w' ? 'nonzero' : 'evenodd');
    }
    c.globalAlpha = 1;
  }
}
const fontCache = new Map();
const fontOf = (px) => { let f = fontCache.get(px); if (!f) { f = px + 'px system-ui,"Malgun Gothic","Apple SD Gothic Neo","Noto Sans KR",sans-serif'; fontCache.set(px, f); } return f; };
const VA = ['alphabetic', 'bottom', 'middle', 'top'], HA = ['left', 'center', 'right'];
// texts drawn in device px space; worldToDev maps text anchor -> device coords
function drawTexts(c, texts, Mdev, k, rotAdd, inst, devW, devH, scalePx) {
  c.setTransform(1, 0, 0, 1, 0, 0);
  let lastFont = '', lastCol = '';
  for (const t of texts) {
    const px = t.h * scalePx * 1.18;
    if (px < 3.2) continue;
    if (!layerVisible(t.l, inst) || !xrefVisible(t.x2)) continue;
    const x = Mdev[0] * t.x + Mdev[2] * t.y + Mdev[4], y = Mdev[1] * t.x + Mdev[3] * t.y + Mdev[5];
    const ext = (t.w * scalePx + px) * 1.2;
    if (x < -ext || y < -ext || x > devW + ext || y > devH + ext) continue;
    const f = fontOf(Math.round(px));
    if (f !== lastFont) { c.font = f; lastFont = f; }
    const col = colorOf(t.c, inst);
    if (col !== lastCol) { c.fillStyle = col; lastCol = col; }
    c.textAlign = HA[t.ha] || 'left'; c.textBaseline = VA[t.va] || 'alphabetic';
    const r = t.r + rotAdd;
    if (r || t.wf !== 1) {
      c.setTransform(Math.cos(-r) * t.wf, Math.sin(-r) * t.wf, -Math.sin(-r), Math.cos(-r), x, y);
      c.fillText(t.s, 0, 0);
      c.setTransform(1, 0, 0, 1, 0, 0);
    } else c.fillText(t.s, x, y);
  }
}
function viewRectWorld(pad = 0) {
  const [ax, ay] = s2w(-pad, -pad), [bx, by] = s2w(W + pad, H + pad);
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}
function drawScene(c, dw, dh) {
  const t0 = performance.now();
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, dw, dh);
  c.lineJoin = 'round'; c.lineCap = 'round';
  const V = vMatrix();
  const vr = viewRectWorld(2);
  // main geometry
  drawGroups(c, scene, V, null, vr, view.s, view.s);
  // instances
  for (const it of scene.instances) {
    if (!layerVisible(it.layer, null) || !xrefVisible(it.xref)) continue;
    const b = it.wb;
    if (b[2] < vr[0] || b[0] > vr[2] || b[3] < vr[1] || b[1] > vr[3]) continue;
    const d = scene.defs[it.def];
    const M = instMatrix(V, it);
    const sizeDev = Math.max(d.vbbox[2] - d.vbbox[0], d.vbbox[3] - d.vbbox[1]) * it.k * view.s * DPR;
    if (Math.max(b[2] - b[0], b[3] - b[1]) * view.s * DPR < 2) continue;
    if (it.clipPath) { c.save(); c.setTransform(M[0], M[1], M[2], M[3], M[4], M[5]); c.clip(it.clipPath); }
    if (sizeDev < IMP_MAX * 0.9 && !it.clipPath) drawImpostor(c, d, it, M);
    else {
      // vector: cull in def-local coordinates
      const lr = localRect(it, vr);
      drawGroups(c, d, M, it, lr, view.s * it.k, view.s * it.k);
      drawTexts(c, d.texts, M, it.k, Math.atan2(it.m[1], it.m[0]), it, dw, dh, DPR * view.s * it.k);
    }
    if (it.clipPath) c.restore();
  }
  drawTexts(c, scene.texts, [V[0], 0, 0, V[3], V[4] - V[0] * scene.ox, V[5] - V[3] * scene.oy], 1, 0, null, dw, dh, DPR * view.s);
  lastDrawMs = performance.now() - t0;
}
function localRect(it, vr) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of [[vr[0], vr[1]], [vr[2], vr[1]], [vr[0], vr[3]], [vr[2], vr[3]]]) {
    const [lx, ly] = aapply(it.inv, x, y);
    if (lx < x0) x0 = lx; if (lx > x1) x1 = lx; if (ly < y0) y0 = ly; if (ly > y1) y1 = ly;
  }
  return [x0, y0, x1, y1];
}
// ---- impostors: a def pre-drawn to a bitmap, reused for every small instance ----
const IMP_MAX = 1400;
function drawImpostor(c, d, it, M) {
  const key = it.color + '|' + it.layer;
  let im = d.imp.get(key);
  if (!im || im.ver !== renderVersion) {
    const [x0, y0, x1, y1] = d.vbbox;
    const w = Math.max(x1 - x0, 1e-9), h = Math.max(y1 - y0, 1e-9);
    const ps = IMP_MAX / Math.max(w, h);
    const cw = Math.max(1, Math.ceil(w * ps)), ch = Math.max(1, Math.ceil(h * ps));
    const can = im?.can || document.createElement('canvas');
    can.width = cw; can.height = ch;
    const ic = can.getContext('2d');
    ic.lineJoin = 'round'; ic.lineCap = 'round';
    const Mi = [ps, 0, 0, -ps, -x0 * ps, y1 * ps];
    drawGroups(ic, d, Mi, it, null, ps * 0.9, ps);
    drawTexts(ic, d.texts, Mi, 1, 0, it, cw, ch, ps);
    im = { can, ver: renderVersion, x0, y1, ps };
    d.imp.set(key, im);
  }
  const P = amul(M, [1 / im.ps, 0, 0, -1 / im.ps, im.x0, im.y1]);
  c.setTransform(P[0], P[1], P[2], P[3], P[4], P[5]);
  c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'medium';
  c.drawImage(im.can, 0, 0);
}

// gesture snapshot: while the finger moves we transform a bitmap of the last full frame
const snapC = document.createElement('canvas');
function beginGesture() {
  if (!scene) return;
  if (!gesture) gesture = {};
  if (!gesture.snap) {
    if (needFull) { needFull = false; drawScene(ctx, cv.width, cv.height); }
    snapC.width = cv.width; snapC.height = cv.height;
    snapC.getContext('2d').drawImage(cv, 0, 0);
    gesture.snap = { ...view };
  }
  clearTimeout(idleTimer);
}
function endGestureSoon(ms = 160) {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (pointers.size) return; gesture = null; requestRender(true); }, ms);
}
function drawFromSnapshot() {
  const v0 = gesture.snap, k = view.s / v0.s;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.setTransform(k, 0, 0, k, DPR * (view.tx - v0.tx * k), DPR * (view.ty - v0.ty * k));
  ctx.imageSmoothingEnabled = k < 1;
  ctx.drawImage(snapC, 0, 0);
  needFull = true;
}

function drawScaleBar() {
  if (!scene) { $('scalebar').textContent = ''; return; }
  const target = 90 / view.s;
  const p = Math.pow(10, Math.floor(Math.log10(target)));
  const n = [1, 2, 5, 10].map((m) => m * p).reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a));
  const u = UNITS[scene.units] ?? '';
  $('scalebar').innerHTML = '<i style="width:' + (n * view.s).toFixed(1) + 'px"></i>' + fmtLen(n);
}

// ---------------- snapping ----------------
const SNAP_PX = 22;
const SNAP_NAME = ['끝점', '중간점', '중심', '사분점', '문자', '삽입점', '점', '교차점', '근처점'];
const SNAP_RANK = [0, 2, 1, 3, 6, 5, 4, 0, 9];
function querySnap(wx, wy) {
  if (!scene || !snapOn) return null;
  const r = SNAP_PX / view.s;
  let best = null;
  const consider = (x, y, type) => {
    const d = Math.hypot(x - wx, y - wy);
    if (d > r) return;
    const score = d / r + SNAP_RANK[type] * 0.08;
    if (!best || score < best.score) best = { x, y, type, score };
  };
  const nearSegs = [];
  const searchGeom = (g, M, inst, lx, ly, lr) => {
    const G = g.grid;
    const c0x = Math.floor((lx - lr - G.x0) / G.cs), c1x = Math.floor((lx + lr - G.x0) / G.cs);
    const c0y = Math.floor((ly - lr - G.y0) / G.cs), c1y = Math.floor((ly + lr - G.y0) / G.cs);
    if ((c1x - c0x + 1) * (c1y - c0y + 1) > 900) return;
    const SP = g.snapPts, SG = g.segs;
    const vis = (l) => layerVisible(l, inst);
    for (let cy = Math.max(0, c0y); cy <= Math.min(G.gh - 1, c1y); cy++) {
      for (let cx = Math.max(0, c0x); cx <= Math.min(G.gw - 1, c1x); cx++) {
        const cell = cy * G.gw + cx;
        for (let q = G.pt.start[cell]; q < G.pt.start[cell + 1]; q++) {
          const i = G.pt.items[q] * 4;
          if (!vis(SP[i + 3])) continue;
          let x = SP[i], y = SP[i + 1];
          if (M) [x, y] = aapply(M, x, y);
          consider(x, y, SP[i + 2]);
        }
        for (let q = G.seg.start[cell]; q < G.seg.start[cell + 1]; q++) addSeg(G.seg.items[q]);
      }
    }
    for (const id of G.big) addSeg(id);
    function addSeg(id) {
      const i = id * 5;
      if (!vis(SG[i + 4])) return;
      let ax = SG[i], ay = SG[i + 1], bx = SG[i + 2], by = SG[i + 3];
      // quick reject in local space
      const minx = Math.min(ax, bx) - lr, maxx = Math.max(ax, bx) + lr, miny = Math.min(ay, by) - lr, maxy = Math.max(ay, by) + lr;
      if (lx < minx || lx > maxx || ly < miny || ly > maxy) return;
      if (M) { [ax, ay] = aapply(M, ax, ay); [bx, by] = aapply(M, bx, by); }
      if (nearSegs.length < 400) nearSegs.push([ax, ay, bx, by]);
    }
  };
  const xv = (g) => true;
  searchGeom(scene, null, null, wx, wy, r);
  for (const it of scene.instances) {
    const b = it.wb;
    if (wx < b[0] - r || wx > b[2] + r || wy < b[1] - r || wy > b[3] + r) continue;
    if (!layerVisible(it.layer, null) || !xrefVisible(it.xref)) continue;
    const [lx, ly] = aapply(it.inv, wx, wy);
    if (it.clip && !inPoly(it.clip, lx, ly)) continue;
    searchGeom(scene.defs[it.def], it.m, it, lx, ly, r / it.k);
  }
  // segment-derived snaps: intersections and nearest point
  const segs = nearSegs.filter((s) => distSeg(wx, wy, s) <= r);
  for (let i = 0; i < segs.length && i < 120; i++) {
    for (let j = i + 1; j < segs.length && j < 120; j++) {
      const p = intersect(segs[i], segs[j]);
      if (p) consider(p[0], p[1], 7);
    }
  }
  if (!best || best.type === 8) {
    let nb = null;
    for (const s of segs) { const p = nearestOnSeg(wx, wy, s), d = Math.hypot(p[0] - wx, p[1] - wy); if (!nb || d < nb.d) nb = { x: p[0], y: p[1], d }; }
    if (nb && !best) best = { x: nb.x, y: nb.y, type: 8, score: 9 };
  }
  return best;
}
function inPoly(P, x, y) {
  let ins = false;
  for (let i = 0, j = P.length - 2; i < P.length; j = i, i += 2) {
    const xi = P[i], yi = P[i + 1], xj = P[j], yj = P[j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}
function nearestOnSeg(px, py, s) {
  const [ax, ay, bx, by] = s, dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  let t = L ? ((px - ax) * dx + (py - ay) * dy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  return [ax + t * dx, ay + t * dy];
}
const distSeg = (px, py, s) => { const p = nearestOnSeg(px, py, s); return Math.hypot(p[0] - px, p[1] - py); };
function intersect(a, b) {
  const [x1, y1, x2, y2] = a, [x3, y3, x4, y4] = b;
  const d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (Math.abs(d) < 1e-12) return null;
  const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / d;
  const u = -((x1 - x2) * (y1 - y3) - (y1 - y2) * (x1 - x3)) / d;
  const e = 1e-6;
  if (t < -e || t > 1 + e || u < -e || u > 1 + e) return null;
  return [x1 + t * (x2 - x1), y1 + t * (y2 - y1)];
}

// ---------------- measuring ----------------
function fmtNum(v, dec) { return v.toLocaleString('ko-KR', { minimumFractionDigits: dec, maximumFractionDigits: dec }); }
function fmtLen(d) {
  const u = UNITS[scene?.units] ?? '';
  const a = Math.abs(d);
  if (u === 'mm') return a >= 100 || a < 0.05 ? fmtNum(d, 0) + ' mm' : fmtNum(d, 1) + ' mm';
  const dec = a >= 1000 ? 0 : a >= 10 ? 2 : 3;
  return fmtNum(d, dec) + (u ? ' ' + u : '');
}
// drawing units -> square metres (unitless drawings are assumed to be in mm, as almost all Korean site drawings are)
function areaFactor() {
  const u = scene?.units ?? 0;
  return { 1: 0.00064516, 2: 0.09290304, 4: 1e-6, 5: 1e-4, 6: 1, 7: 1e6, 14: 0.01 }[u] ?? 1e-6;
}
const lenToM = () => Math.sqrt(areaFactor());
function polyArea(pts) {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j].x + pts[i].x) * (pts[j].y - pts[i].y);
  return Math.abs(a / 2);
}
function polyPerim(pts, closed) {
  let p = 0;
  for (let i = 1; i < pts.length; i++) p += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  if (closed && pts.length > 2) p += Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y);
  return p;
}
function polyCentroid(pts) {
  let A = 0, cx = 0, cy = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const f = pts[j].x * pts[i].y - pts[i].x * pts[j].y;
    A += f; cx += (pts[j].x + pts[i].x) * f; cy += (pts[j].y + pts[i].y) * f;
  }
  if (Math.abs(A) < 1e-12) return { x: pts.reduce((a, p) => a + p.x, 0) / pts.length, y: pts.reduce((a, p) => a + p.y, 0) / pts.length };
  return { x: cx / (3 * A), y: cy / (3 * A) };
}
const fmtM2 = (m2) => fmtNum(m2, m2 >= 1000 ? 1 : m2 >= 10 ? 2 : 3) + ' m²';
function updateMeasureCard() {
  const card = $('meas');
  const on = mode === 'measure';
  card.classList.toggle('show', on);
  $('tMeasure').classList.toggle('on', on);
  $('tMeasureLabel').textContent = !on ? '치수' : { area: '면적', wall: '벽 면적', pline: '길이', vol: '부피' }[meas.kind] || '치수';
  const vol = meas.kind === 'vol', area = meas.kind === 'area' || vol, wall = meas.kind === 'wall', pline = meas.kind === 'pline';
  $('areaRow').hidden = !area && !wall && !pline;
  $('wallRow').hidden = !wall && !vol;
  $('hLabel').textContent = vol ? '높이(두께)' : '벽 높이';
  const hv = String(vol ? meas.volH : meas.wallH);
  if (document.activeElement !== $('wallH') && $('wallH').value !== hv) $('wallH').value = hv;
  $('mKind').textContent = vol ? '부피 (면적 × 높이)' : area ? '면적' : wall ? '벽 면적 (길이 × 높이)' : pline ? '폴리선 길이' : '거리';
  const touch = lastPointerType !== 'mouse';
  // horizontal (area) + wall total, whenever both kinds have been measured
  const hA = meas.areas.reduce((a, r) => a + polyArea(r.pts), 0) * areaFactor();
  const wA = meas.walls.reduce((a, w) => a + polyPerim(w.pts, false) * lenToM() * w.h, 0);
  const tot = $('mTotal');
  tot.hidden = !(meas.areas.length && meas.walls.length) || (!area && !wall) || vol;
  if (!tot.hidden) tot.innerHTML = '합산 <b>' + esc(fmtM2(hA + wA)) + '</b><span>수평 ' + esc(fmtM2(hA)) + ' + 벽 ' + esc(fmtM2(wA)) + '</span>';
  if (pline) {
    const cp = meas.snap || meas.cursor;
    const live = meas.pl.length ? [...meas.pl, ...(cp ? [cp] : [])] : null;
    const shown = live && live.length >= 2 ? { pts: live, live: true } : meas.pls[meas.pls.length - 1];
    if (shown) {
      const L = polyPerim(shown.pts, false), n = shown.pts.length;
      const segL = Math.hypot(shown.pts[n - 1].x - shown.pts[n - 2].x, shown.pts[n - 1].y - shown.pts[n - 2].y);
      const u = UNITS[scene?.units] ?? '';
      $('mDist').innerHTML = esc(fmtLen(L)) + (u === 'mm' && L >= 1000 ? '<small>' + esc(fmtNum(L / 1000, 3)) + ' m</small>' : '');
      const all = meas.pls.reduce((a, p) => a + polyPerim(p.pts, false), 0);
      $('mSub').innerHTML = '<span>구간 ' + (n - 1) + '개</span><span>마지막 구간 ' + esc(fmtLen(segL)) + '</span>' + (meas.pls.length > 1 && !shown.live ? '<span>합계 ' + esc(fmtLen(all)) + '</span>' : '');
    } else { $('mDist').textContent = '—'; $('mSub').textContent = ''; }
    $('btnUndo').disabled = !meas.pl.length; $('btnDone').disabled = meas.pl.length < 2;
    $('mHint').textContent = meas.pl.length >= 2 ? '계속 찍거나, 마지막 점을 한 번 더 찍거나 [완료]를 누르세요' : meas.pl.length ? '다음 점을 찍어 주세요' : '시작점을 찍고 꺾이는 점을 차례로 찍어 주세요';
    if (!scene?.units) $('mHint').textContent += ' (단위 정보 없음)';
    return;
  }
  if (wall) {
    const cp = meas.snap || meas.cursor;
    const live = meas.wall.length ? [...meas.wall, ...(cp ? [cp] : [])] : null;
    const shown = live && live.length >= 2 ? { pts: live, h: meas.wallH, live: true } : meas.walls[meas.walls.length - 1];
    if (shown) {
      const L = polyPerim(shown.pts, false) * lenToM(), A = L * shown.h;
      $('mDist').innerHTML = esc(fmtM2(A)) + '<small>' + esc(fmtNum(A / 3.305785, 2)) + ' 평</small>';
      const tot = meas.walls.reduce((a, w) => a + polyPerim(w.pts, false) * lenToM() * w.h, 0);
      $('mSub').innerHTML = '<span>길이 ' + esc(fmtNum(L, 2)) + ' m</span><span>× 높이 ' + esc(fmtNum(shown.h, 2)) + ' m</span><span>구간 ' + (shown.pts.length - 1) + '개</span>' + (meas.walls.length > 1 && !shown.live ? '<span>합계 ' + esc(fmtM2(tot)) + '</span>' : '');
    } else { $('mDist').textContent = '—'; $('mSub').textContent = ''; }
    $('btnUndo').disabled = !meas.wall.length; $('btnDone').disabled = meas.wall.length < 2;
    $('mHint').textContent = meas.wall.length >= 3 ? '계속 찍거나, 마지막 점을 한 번 더 찍거나 [완료]. 첫 점을 찍으면 한 바퀴 닫혀요' : meas.wall.length >= 2 ? '벽을 따라 계속 찍거나, 마지막 점을 한 번 더 찍거나 [완료]를 누르세요' : meas.wall.length ? '벽을 따라 다음 점을 찍어 주세요' : '벽 시작점을 찍고 벽을 따라 꺾이는 점을 차례로 찍어 주세요. 높이는 아래에서 넣어요.';
    if (!scene?.units) $('mHint').textContent += ' (단위 정보 없음: mm로 계산)';
    return;
  }
  if (area) {
    const cp = meas.snap || meas.cursor, same = (a, b) => a && b && Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9;
    const live = meas.poly.length ? [...meas.poly, ...(cp && !same(cp, meas.poly[0]) && !same(cp, meas.poly[meas.poly.length - 1]) ? [cp] : [])] : null;
    const shown = live && live.length >= 3 ? { pts: live, h: meas.volH, live: true } : vol ? meas.vols[meas.vols.length - 1] : meas.areas[meas.areas.length - 1];
    if (shown && vol) {
      const m2 = polyArea(shown.pts) * areaFactor(), m3 = m2 * shown.h;
      $('mDist').innerHTML = esc(fmtNum(m3, 3)) + ' m³';
      const sum = meas.vols.reduce((a, v) => a + polyArea(v.pts) * areaFactor() * v.h, 0);
      $('mSub').innerHTML = '<span>면적 ' + esc(fmtM2(m2)) + '</span><span>× 높이 ' + esc(fmtNum(shown.h, 2)) + ' m</span>' + (meas.vols.length > 1 && !shown.live ? '<span>합계 ' + esc(fmtNum(sum, 3)) + ' m³</span>' : '');
    } else if (shown) {
      const m2 = polyArea(shown.pts) * areaFactor();
      $('mDist').innerHTML = esc(fmtM2(m2)) + '<small>' + esc(fmtNum(m2 / 3.305785, 2)) + ' 평</small>';
      $('mSub').innerHTML = '<span>둘레 ' + esc(fmtNum(polyPerim(shown.pts, true) * lenToM(), 2)) + ' m</span><span>꼭짓점 ' + shown.pts.length + '개</span>' + (meas.areas.length > 1 && !shown.live ? '<span>합계 ' + esc(fmtM2(meas.areas.reduce((a, r) => a + polyArea(r.pts), 0) * areaFactor())) + '</span>' : '');
    } else { $('mDist').textContent = '—'; $('mSub').textContent = ''; }
    $('btnUndo').disabled = !meas.poly.length; $('btnDone').disabled = meas.poly.length < 3;
    $('mHint').textContent = meas.poly.length >= 3 ? '첫 점을 다시 찍거나 [완료]를 누르면 ' + (vol ? '부피가' : '면적이') + ' 확정돼요' : vol && !meas.poly.length ? '바닥 꼭짓점을 차례로 찍어 주세요. 높이는 아래에서 넣어요.' : meas.poly.length ? '다음 꼭짓점을 찍어 주세요' : touch ? '꼭짓점을 차례로 찍어 주세요. 한 손가락으로 끌면 위쪽 십자선이 따라와요.' : '꼭짓점을 차례로 클릭하세요';
    if (!scene?.units) $('mHint').textContent += ' (단위 정보 없음: mm로 계산)';
    return;
  }
  const last = meas.a && meas.cursor ? { a: meas.a, b: meas.snap || meas.cursor, live: true } : meas.list[meas.list.length - 1];
  if (last) {
    const dx = last.b.x - last.a.x, dy = last.b.y - last.a.y, d = Math.hypot(dx, dy);
    let ang = (Math.atan2(dy, dx) * 180) / Math.PI; if (ang < 0) ang += 360;
    const u = UNITS[scene?.units] ?? '';
    $('mDist').innerHTML = esc(fmtLen(d)) + (u === 'mm' && d >= 1000 ? '<small>' + esc(fmtNum(d / 1000, 3)) + ' m</small>' : '');
    $('mSub').innerHTML = '<span>가로 ' + esc(fmtLen(Math.abs(dx))) + '</span><span>세로 ' + esc(fmtLen(Math.abs(dy))) + '</span><span>각도 ' + fmtNum(ang, 1) + '°</span>';
  } else { $('mDist').textContent = '—'; $('mSub').textContent = ''; }
  $('mHint').textContent = meas.a ? '두 번째 점을 찍어 주세요' : touch ? '한 손가락으로 끌면 위쪽 십자선이 따라와요. 떼면 점이 찍혀요. 이동은 두 손가락.' : '첫 번째 점을 클릭하세요';
  if (!scene?.units) $('mHint').textContent += ' (단위 정보 없음)';
}
function setMeasure(kind) {
  closeMeasureMenu();
  if (!kind) { mode = 'view'; }
  else { mode = 'measure'; meas.kind = kind; }
  meas.a = null; meas.poly = []; meas.wall = []; meas.pl = []; meas.cursor = null; meas.snap = null;
  updateMeasureCard(); requestRender();
}
function closeMeasureMenu() { $('mmenu').hidden = true; }
$('tMeasure').onclick = (e) => {
  e.stopPropagation();
  const m = $('mmenu');
  if (!m.hidden) return closeMeasureMenu();
  const r = $('tMeasure').getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(window.innerWidth - 200, r.left + r.width / 2 - 96)) + 'px';
  m.style.bottom = (window.innerHeight - r.top + 8) + 'px';
  m.querySelectorAll('[data-k]').forEach((b) => b.classList.toggle('on', mode === 'measure' && meas.kind === b.dataset.k));
  $('mOff').hidden = mode !== 'measure';
  m.hidden = false;
};
$('mmenu').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setMeasure(b.dataset.k || null); });
document.addEventListener('pointerdown', (e) => { if (!$('mmenu').hidden && !e.target.closest('#mmenu, #tMeasure')) closeMeasureMenu(); });
$('btnClear').onclick = () => { meas.list = []; meas.a = null; meas.poly = []; meas.areas = []; meas.wall = []; meas.walls = []; meas.pl = []; meas.pls = []; meas.vols = []; updateMeasureCard(); requestRender(); };
$('btnUndo').onclick = () => { (meas.kind === 'wall' ? meas.wall : meas.kind === 'pline' ? meas.pl : meas.poly).pop(); updateMeasureCard(); requestRender(); };
$('btnDone').onclick = () => (meas.kind === 'wall' ? finishWall() : meas.kind === 'pline' ? finishPline() : finishArea());
function finishPline() {
  if (meas.pl.length >= 2) { meas.pls.push({ pts: meas.pl }); if (meas.pls.length > 40) meas.pls.shift(); }
  meas.pl = [];
  updateMeasureCard(); requestRender();
}
$('wallH').value = meas.wallH;
$('wallH').addEventListener('input', () => {
  const v = parseFloat(String($('wallH').value).replace(',', '.'));
  if (v > 0 && v < 1000) {
    if (meas.kind === 'vol') { meas.volH = v; store.set('volH', v); } else { meas.wallH = v; store.set('wallH', v); }
    updateMeasureCard(); requestRender();
  }
});
function finishWall() {
  if (meas.wall.length >= 2) { meas.walls.push({ pts: meas.wall, h: meas.wallH }); if (meas.walls.length > 40) meas.walls.shift(); }
  meas.wall = [];
  updateMeasureCard(); requestRender();
}
$('btnSnap').onclick = () => { snapOn = !snapOn; $('btnSnap').classList.toggle('on', snapOn); $('btnSnap').textContent = snapOn ? '스냅 켬' : '스냅 끔'; };
function finishArea() {
  if (meas.poly.length >= 3) {
    if (meas.kind === 'vol') { meas.vols.push({ pts: meas.poly, h: meas.volH }); if (meas.vols.length > 30) meas.vols.shift(); }
    else { meas.areas.push({ pts: meas.poly }); if (meas.areas.length > 30) meas.areas.shift(); }
  }
  meas.poly = [];
  updateMeasureCard(); requestRender();
}
function placePoint(p) {
  if (meas.kind === 'pline') {
    const last = meas.pl[meas.pl.length - 1];
    if (last && meas.pl.length >= 2) {
      const [lx, ly] = w2s(last.x, last.y), [px, py] = w2s(p.x, p.y);
      if (Math.hypot(lx - px, ly - py) < 14) return finishPline();
    }
    if (!last || last.x !== p.x || last.y !== p.y) meas.pl.push({ x: p.x, y: p.y });
    updateMeasureCard();
    return;
  }
  if (meas.kind === 'wall') {
    const last = meas.wall[meas.wall.length - 1];
    if (last && meas.wall.length >= 2) {
      const [lx, ly] = w2s(last.x, last.y), [px, py] = w2s(p.x, p.y);
      if (Math.hypot(lx - px, ly - py) < 14) return finishWall();
    }
    if (meas.wall.length >= 3) { // tap on the first point closes the loop (room perimeter)
      const f = meas.wall[0], [fx, fy] = w2s(f.x, f.y), [px, py] = w2s(p.x, p.y);
      if (Math.hypot(fx - px, fy - py) < 18) { meas.wall.push({ x: f.x, y: f.y }); return finishWall(); }
    }
    if (!last || last.x !== p.x || last.y !== p.y) meas.wall.push({ x: p.x, y: p.y });
    updateMeasureCard();
    return;
  }
  if (meas.kind === 'area' || meas.kind === 'vol') {
    if (meas.poly.length >= 3) {
      const [fx, fy] = w2s(meas.poly[0].x, meas.poly[0].y), [px, py] = w2s(p.x, p.y);
      if (Math.hypot(fx - px, fy - py) < 18) return finishArea();
    }
    const last = meas.poly[meas.poly.length - 1];
    if (!last || last.x !== p.x || last.y !== p.y) meas.poly.push({ x: p.x, y: p.y });
    updateMeasureCard();
    return;
  }
  if (!meas.a) { meas.a = { x: p.x, y: p.y }; }
  else { meas.list.push({ a: meas.a, b: { x: p.x, y: p.y } }); meas.a = null; if (meas.list.length > 30) meas.list.shift(); }
  updateMeasureCard();
}

function drawOverlay() {
  octx.setTransform(1, 0, 0, 1, 0, 0);
  octx.clearRect(0, 0, ov.width, ov.height);
  if (!scene) return;
  octx.setTransform(DPR, 0, 0, DPR, 0, 0);
  const acc = '#ff8a1f';
  const drawM = (a, b, live) => {
    const [ax, ay] = w2s(a.x, a.y), [bx, by] = w2s(b.x, b.y);
    octx.strokeStyle = acc; octx.lineWidth = 2; octx.setLineDash(live ? [6, 4] : []);
    octx.beginPath(); octx.moveTo(ax, ay); octx.lineTo(bx, by); octx.stroke(); octx.setLineDash([]);
    for (const [x, y] of [[ax, ay], [bx, by]]) { octx.fillStyle = acc; octx.beginPath(); octx.arc(x, y, 3.5, 0, 7); octx.fill(); }
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    if (Math.hypot(bx - ax, by - ay) > 40) {
      const txt = fmtLen(d);
      octx.font = '600 13px system-ui,"Malgun Gothic",sans-serif';
      const tw = octx.measureText(txt).width + 12, mx = (ax + bx) / 2, my = (ay + by) / 2;
      octx.fillStyle = 'rgba(20,24,30,.9)'; roundRect(octx, mx - tw / 2, my - 12, tw, 24, 8); octx.fill();
      octx.fillStyle = '#ffd2a6'; octx.textAlign = 'center'; octx.textBaseline = 'middle'; octx.fillText(txt, mx, my + 0.5);
    }
  };
  const drawPoly = (pts, live, h) => {
    const V = h !== undefined, col = V ? '#c08cff' : '#3ee0a0', rgb = V ? '192,140,255' : '62,224,160';
    if (pts.length < 2) return;
    octx.beginPath();
    pts.forEach((p, i) => { const [x, y] = w2s(p.x, p.y); i ? octx.lineTo(x, y) : octx.moveTo(x, y); });
    octx.closePath();
    octx.fillStyle = 'rgba(' + rgb + (live ? ',.22)' : ',.30)');
    if (pts.length >= 3) octx.fill('evenodd');
    octx.strokeStyle = col; octx.lineWidth = 2; octx.setLineDash(live ? [6, 4] : []); octx.stroke(); octx.setLineDash([]);
    for (const p of pts) { const [x, y] = w2s(p.x, p.y); octx.fillStyle = col; octx.beginPath(); octx.arc(x, y, 3.5, 0, 7); octx.fill(); }
    if (pts.length >= 3) {
      const c = polyCentroid(pts), [cx, cy] = w2s(c.x, c.y);
      const a = polyArea(pts) * areaFactor(), txt = V ? fmtNum(a * h, 3) + ' m³' : fmtM2(a);
      octx.font = '700 14px system-ui,"Malgun Gothic",sans-serif';
      const tw = octx.measureText(txt).width + 14;
      octx.fillStyle = V ? 'rgba(30,14,44,.92)' : 'rgba(10,30,22,.9)'; roundRect(octx, cx - tw / 2, cy - 13, tw, 26, 8); octx.fill();
      octx.fillStyle = V ? '#e6d4ff' : '#b9f5dc'; octx.textAlign = 'center'; octx.textBaseline = 'middle'; octx.fillText(txt, cx, cy + 0.5);
    }
  };
  const drawWall = (pts, h, live) => {
    if (pts.length < 2) return;
    const sp = pts.map((p) => w2s(p.x, p.y));
    octx.lineJoin = 'round'; octx.lineCap = 'round';
    octx.strokeStyle = live ? 'rgba(106,168,255,.30)' : 'rgba(106,168,255,.40)'; octx.lineWidth = 16;
    octx.beginPath(); sp.forEach(([x, y], i) => (i ? octx.lineTo(x, y) : octx.moveTo(x, y))); octx.stroke();
    octx.strokeStyle = '#6aa8ff'; octx.lineWidth = 2; octx.setLineDash(live ? [6, 4] : []);
    octx.beginPath(); sp.forEach(([x, y], i) => (i ? octx.lineTo(x, y) : octx.moveTo(x, y))); octx.stroke(); octx.setLineDash([]);
    for (const [x, y] of sp) { octx.fillStyle = '#6aa8ff'; octx.beginPath(); octx.arc(x, y, 3.5, 0, 7); octx.fill(); }
    octx.font = '600 11px system-ui,"Malgun Gothic",sans-serif'; octx.textAlign = 'center'; octx.textBaseline = 'middle';
    for (let i = 1; i < sp.length; i++) { // each segment's length, small, just below the band
      const l = Math.hypot(sp[i][0] - sp[i - 1][0], sp[i][1] - sp[i - 1][1]); if (l < 60) continue;
      const t = fmtLen(Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)), mx = (sp[i][0] + sp[i - 1][0]) / 2, my = (sp[i][1] + sp[i - 1][1]) / 2 + 16;
      const tw = octx.measureText(t).width + 8; octx.fillStyle = 'rgba(10,20,40,.8)'; roundRect(octx, mx - tw / 2, my - 9, tw, 18, 6); octx.fill(); octx.fillStyle = '#cfe1ff'; octx.fillText(t, mx, my + 0.5);
    }
    // label at the middle of the longest segment
    let bi = 0, bl = -1;
    for (let i = 1; i < sp.length; i++) { const l = Math.hypot(sp[i][0] - sp[i - 1][0], sp[i][1] - sp[i - 1][1]); if (l > bl) { bl = l; bi = i; } }
    if (bl < 30) return;
    const L = polyPerim(pts, false) * lenToM();
    const txt = fmtNum(L, 2) + 'm × ' + fmtNum(h, 2) + 'm = ' + fmtM2(L * h);
    const mx = (sp[bi][0] + sp[bi - 1][0]) / 2, my = (sp[bi][1] + sp[bi - 1][1]) / 2;
    octx.font = '700 13px system-ui,"Malgun Gothic",sans-serif';
    const tw = octx.measureText(txt).width + 14;
    octx.fillStyle = 'rgba(10,20,40,.92)'; roundRect(octx, mx - tw / 2, my - 26, tw, 24, 8); octx.fill();
    octx.fillStyle = '#cfe1ff'; octx.textAlign = 'center'; octx.textBaseline = 'middle'; octx.fillText(txt, mx, my - 13.5);
  };
  for (const r of meas.areas) drawPoly(r.pts, false);
  for (const v of meas.vols) drawPoly(v.pts, false, v.h);
  for (const w of meas.walls) drawWall(w.pts, w.h, false);
  const drawPline = (pts, live) => {
    if (pts.length < 2) return;
    const sp = pts.map((p) => w2s(p.x, p.y));
    octx.lineJoin = 'round'; octx.lineCap = 'round';
    octx.strokeStyle = acc; octx.lineWidth = 2.5; octx.setLineDash(live ? [6, 4] : []);
    octx.beginPath(); sp.forEach(([x, y], i) => (i ? octx.lineTo(x, y) : octx.moveTo(x, y))); octx.stroke(); octx.setLineDash([]);
    for (const [x, y] of sp) { octx.fillStyle = acc; octx.beginPath(); octx.arc(x, y, 3.5, 0, 7); octx.fill(); }
    octx.font = '600 11px system-ui,"Malgun Gothic",sans-serif'; octx.textAlign = 'center'; octx.textBaseline = 'middle';
    for (let i = 1; i < sp.length; i++) { // each segment's length, small
      const l = Math.hypot(sp[i][0] - sp[i - 1][0], sp[i][1] - sp[i - 1][1]); if (l < 60) continue;
      const t = fmtLen(Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)), mx = (sp[i][0] + sp[i - 1][0]) / 2, my = (sp[i][1] + sp[i - 1][1]) / 2;
      const tw = octx.measureText(t).width + 8; octx.fillStyle = 'rgba(20,24,30,.8)'; roundRect(octx, mx - tw / 2, my - 9, tw, 18, 6); octx.fill(); octx.fillStyle = '#ffd2a6'; octx.fillText(t, mx, my + 0.5);
    }
    const [ex, ey] = sp[sp.length - 1], txt = '합계 ' + fmtLen(polyPerim(pts, false));
    octx.font = '700 13px system-ui,"Malgun Gothic",sans-serif';
    const tw = octx.measureText(txt).width + 14;
    const lx = Math.max(4, Math.min(W - tw - 4, ex + 8)), ly = Math.max(4, ey - 32);
    octx.fillStyle = 'rgba(40,22,6,.92)'; roundRect(octx, lx, ly, tw, 24, 8); octx.fill();
    octx.fillStyle = '#ffd2a6'; octx.textAlign = 'center'; octx.fillText(txt, lx + tw / 2, ly + 12.5);
  };
  for (const pl of meas.pls) drawPline(pl.pts, false);
  for (const m of meas.list) drawM(m.a, m.b, false);
  if (mode !== 'measure') return;
  const cur = meas.snap || meas.cursor;
  if (meas.kind === 'wall' && meas.wall.length) {
    drawWall(cur ? [...meas.wall, cur] : meas.wall, meas.wallH, true);
    if (meas.wall.length >= 3) { const [fx, fy] = w2s(meas.wall[0].x, meas.wall[0].y); octx.strokeStyle = '#6aa8ff'; octx.lineWidth = 2; octx.beginPath(); octx.arc(fx, fy, 9, 0, 7); octx.stroke(); }
  }
  if (meas.kind === 'pline' && meas.pl.length) drawPline(cur ? [...meas.pl, cur] : meas.pl, true);
  if ((meas.kind === 'area' || meas.kind === 'vol') && meas.poly.length) {
    const V = meas.kind === 'vol';
    drawPoly(cur ? [...meas.poly, cur] : meas.poly, true, V ? meas.volH : undefined);
    if (meas.poly.length >= 3) { const [fx, fy] = w2s(meas.poly[0].x, meas.poly[0].y); octx.strokeStyle = V ? '#c08cff' : '#3ee0a0'; octx.lineWidth = 2; octx.beginPath(); octx.arc(fx, fy, 9, 0, 7); octx.stroke(); }
  }
  if (meas.a && cur) drawM(meas.a, cur, true);
  else if (meas.a) { const [x, y] = w2s(meas.a.x, meas.a.y); octx.fillStyle = acc; octx.beginPath(); octx.arc(x, y, 4, 0, 7); octx.fill(); }
  if (meas.cursor) {
    const [cx, cy] = w2s(meas.cursor.x, meas.cursor.y);
    octx.strokeStyle = theme === 'dark' ? 'rgba(255,255,255,.75)' : 'rgba(0,0,0,.7)'; octx.lineWidth = 1;
    octx.beginPath(); octx.moveTo(cx - 26, cy); octx.lineTo(cx - 6, cy); octx.moveTo(cx + 6, cy); octx.lineTo(cx + 26, cy);
    octx.moveTo(cx, cy - 26); octx.lineTo(cx, cy - 6); octx.moveTo(cx, cy + 6); octx.lineTo(cx, cy + 26); octx.stroke();
    if (touchCursor && touchCursor.fx !== undefined) { octx.strokeStyle = 'rgba(255,138,31,.35)'; octx.beginPath(); octx.moveTo(cx, cy + 8); octx.lineTo(touchCursor.fx, touchCursor.fy); octx.stroke(); }
  }
  if (meas.snap) {
    const [sx, sy] = w2s(meas.snap.x, meas.snap.y), t = meas.snap.type, z = 7;
    octx.strokeStyle = '#3ee0a0'; octx.lineWidth = 2;
    octx.beginPath();
    if (t === 0 || t === 5 || t === 6) octx.rect(sx - z, sy - z, 2 * z, 2 * z);
    else if (t === 1) { octx.moveTo(sx, sy - z); octx.lineTo(sx + z, sy + z * 0.8); octx.lineTo(sx - z, sy + z * 0.8); octx.closePath(); }
    else if (t === 2) octx.arc(sx, sy, z, 0, 7);
    else if (t === 3) { octx.moveTo(sx, sy - z); octx.lineTo(sx + z, sy); octx.lineTo(sx, sy + z); octx.lineTo(sx - z, sy); octx.closePath(); }
    else if (t === 7) { octx.moveTo(sx - z, sy - z); octx.lineTo(sx + z, sy + z); octx.moveTo(sx + z, sy - z); octx.lineTo(sx - z, sy + z); }
    else { octx.moveTo(sx - z, sy - z); octx.lineTo(sx + z, sy - z); octx.lineTo(sx - z, sy + z); octx.lineTo(sx + z, sy + z); octx.closePath(); }
    octx.stroke();
    octx.font = '600 12px system-ui,"Malgun Gothic",sans-serif'; octx.fillStyle = '#3ee0a0'; octx.textAlign = 'left'; octx.textBaseline = 'bottom';
    octx.fillText(SNAP_NAME[t] || '', sx + 10, sy - 8);
  }
}
function roundRect(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }

// ---------------- pointer input ----------------
const TOUCH_OFFSET = 80;
function localXY(e) { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
function setCursorFromScreen(sx, sy) {
  const [wx, wy] = s2w(sx, sy);
  meas.cursor = { x: wx, y: wy };
  meas.snap = querySnap(wx, wy);
  updateMeasureCard();
  requestRender();
}
stage.addEventListener('pointerdown', (e) => {
  if (!scene || e.target.closest('.hud, .sib')) return;
  stage.setPointerCapture(e.pointerId);
  lastPointerType = e.pointerType;
  const [x, y] = localXY(e);
  pointers.set(e.pointerId, { x, y });
  downInfo = { x, y, t: performance.now(), moved: false };
  if (pointers.size === 2) {
    touchCursor = null; meas.cursor = null; meas.snap = null;
    const [p1, p2] = [...pointers.values()];
    pinch = { d: Math.hypot(p1.x - p2.x, p1.y - p2.y), cx: (p1.x + p2.x) / 2, cy: (p1.y + p2.y) / 2 };
    panStart = null;
    beginGesture();
    return;
  }
  if (pointers.size > 2) return;
  if (mode === 'measure' && e.pointerType !== 'mouse') {
    touchCursor = { fx: x, fy: y };
    setCursorFromScreen(x, y - TOUCH_OFFSET);
    return;
  }
  panStart = { x, y, tx: view.tx, ty: view.ty };
});
stage.addEventListener('pointermove', (e) => {
  if (!scene) return;
  const [x, y] = localXY(e);
  if (!pointers.has(e.pointerId)) {
    if (e.pointerType === 'mouse' && mode === 'measure') setCursorFromScreen(x, y);
    return;
  }
  pointers.set(e.pointerId, { x, y });
  if (downInfo && Math.hypot(x - downInfo.x, y - downInfo.y) > 6) downInfo.moved = true;
  if (pinch && pointers.size >= 2) {
    const [p1, p2] = [...pointers.values()];
    const d = Math.hypot(p1.x - p2.x, p1.y - p2.y), cx = (p1.x + p2.x) / 2, cy = (p1.y + p2.y) / 2;
    view.tx += cx - pinch.cx; view.ty += cy - pinch.cy;
    if (pinch.d > 0) zoomAt(cx, cy, d / pinch.d);
    pinch = { d, cx, cy };
    requestRender();
    return;
  }
  if (touchCursor) { touchCursor.fx = x; touchCursor.fy = y; setCursorFromScreen(x, y - TOUCH_OFFSET); return; }
  if (panStart && downInfo?.moved) {
    beginGesture();
    view.tx = panStart.tx + (x - panStart.x); view.ty = panStart.ty + (y - panStart.y);
    if (e.pointerType === 'mouse' && mode === 'measure') { meas.cursor = null; meas.snap = null; }
    requestRender();
  }
});
function pointerEnd(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  const [x, y] = localXY(e);
  if (pinch) {
    if (pointers.size < 2) { pinch = null; panStart = null; if (pointers.size === 1) { const p = [...pointers.values()][0]; panStart = { x: p.x, y: p.y, tx: view.tx, ty: view.ty }; downInfo = { ...p, t: 0, moved: true }; } }
    endGestureSoon();
    return;
  }
  if (touchCursor) {
    const p = meas.snap || meas.cursor;
    if (p && e.type === 'pointerup') placePoint(p);
    touchCursor = null; meas.cursor = null; meas.snap = null;
    requestRender();
    return;
  }
  if (panStart) {
    const tap = downInfo && !downInfo.moved;
    panStart = null;
    if (tap && e.type === 'pointerup') {
      if (mode === 'measure' && e.pointerType === 'mouse') {
        const [wx, wy] = s2w(x, y);
        placePoint(querySnap(wx, wy) || { x: wx, y: wy });
        setCursorFromScreen(x, y);
      } else if (mode === 'view') {
        const now = performance.now();
        if (now - lastTap < 300) { beginGesture(); zoomAt(x, y, 2); requestRender(); endGestureSoon(250); lastTap = 0; }
        else lastTap = now;
      }
    } else endGestureSoon();
  }
}
stage.addEventListener('pointerup', pointerEnd);
stage.addEventListener('pointercancel', pointerEnd);
stage.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && mode === 'measure' && !pointers.size) { meas.cursor = null; meas.snap = null; requestRender(); } });
stage.addEventListener('wheel', (e) => {
  if (!scene) return;
  e.preventDefault();
  const [x, y] = localXY(e);
  beginGesture();
  zoomAt(x, y, Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015)));
  requestRender();
  endGestureSoon(220);
}, { passive: false });
// Android back button / Escape: step back one screen; returns false when there is nothing left (then the app closes)
window.__onBack = () => {
  if (!$('mmenu').hidden) { closeMeasureMenu(); return true; }
  if ($('sheet').classList.contains('show')) { closeSheet(); return true; }
  if ($('imgv').classList.contains('show')) { $('imgClose').click(); return true; }
  if ($('lib').classList.contains('show')) {
    if ($('libQ').value) { $('libQ').value = ''; renderLibrary(); return true; }
    if (libDir.length) { libDir = libDir.slice(0, -1); renderLibrary(); return true; }
    closeLibrary();
    $('empty').style.display = ''; renderSaved(); // top of the library -> start screen
    return true;
  }
  if ($('empty').style.display !== 'none') return false; // start screen -> leave the app
  if (mode === 'measure') {
    if (meas.a || meas.poly.length || meas.wall.length || meas.pl.length) { meas.a = null; meas.poly = []; meas.wall = []; meas.pl = []; updateMeasureCard(); requestRender(); return true; }
    setMeasure(null); return true;
  }
  if (scene && library) { showLibrary(); return true; }
  return false;
};
window.__crashNotice = () => toast('메모리가 부족해서 앱을 다시 시작했어요. 아주 큰 도면은 XREF 파일을 빼고 열거나, 캐드에서 필요한 부분만 나눠 저장해 보세요.', 9000);
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.__onBack(); });

// ---------------- sheets ----------------
function openSheet(title, toolsHtml, bodyHtml) {
  $('shTitle').textContent = title;
  $('shTools').innerHTML = toolsHtml || '';
  $('shBody').innerHTML = bodyHtml;
  $('sheet').classList.add('show'); $('sheetBg').classList.add('show');
}
function closeSheet() { $('sheet').classList.remove('show'); $('sheetBg').classList.remove('show'); }
$('shClose').onclick = closeSheet; $('sheetBg').onclick = closeSheet;
const swatch = (key) => '<span class="sw" style="background:' + (key === -7 ? (theme === 'dark' ? '#f2f4f7' : '#111') : css(key)) + '"></span>';

function showLayers() {
  const L = scene.layers.map((l, i) => ({ ...l, i, label: l.xref >= 0 ? (scene.xrefs[l.xref]?.name || 'XREF') + ' ▸ ' + l.name : l.name }))
    .sort((a, b) => (a.xref >= 0) - (b.xref >= 0) || a.label.localeCompare(b.label, 'ko'));
  const render = (q) => {
    const f = q ? L.filter((l) => l.label.toLowerCase().includes(q.toLowerCase())) : L;
    $('shBody').innerHTML = f.map((l) => '<div class="li" data-i="' + l.i + '">' + swatch(l.color) + '<span class="nm">' + esc(l.label) + '</span><button class="tg' + (l.on ? ' on' : '') + '" aria-label="' + esc(l.label) + ' 켜기/끄기" aria-pressed="' + l.on + '"></button></div>').join('') || '<div class="note">맞는 레이어가 없어요</div>';
    $('shBody').querySelectorAll('.li').forEach((el) => {
      el.onclick = () => {
        const l = scene.layers[+el.dataset.i]; l.on = !l.on;
        L.find((x) => x.i === +el.dataset.i).on = l.on;
        el.querySelector('.tg').classList.toggle('on', l.on);
        renderVersion++; requestRender(true);
      };
    });
  };
  openSheet('레이어 ' + scene.layers.length + '개', '<div class="sh-tools"><input class="search" id="lq" placeholder="레이어 이름 찾기" enterkeyhint="search"><button class="chip" id="lAll">모두 켜기</button><button class="chip" id="lNone">모두 끄기</button><button class="chip' + (lwtOn ? ' on' : '') + '" id="lLwt">선 가중치 ' + (lwtOn ? '켬' : '끔') + '</button></div>', '');
  render('');
  $('lq').oninput = (e) => render(e.target.value);
  const setAll = (on) => { const q = $('lq').value.toLowerCase(); for (const l of L) if (!q || l.label.toLowerCase().includes(q)) { scene.layers[l.i].on = on; l.on = on; } render($('lq').value); renderVersion++; requestRender(true); };
  $('lAll').onclick = () => setAll(true); $('lNone').onclick = () => setAll(false);
  $('lLwt').onclick = () => { lwtOn = !lwtOn; store.set('lwt', lwtOn); $('lLwt').classList.toggle('on', lwtOn); $('lLwt').textContent = '선 가중치 ' + (lwtOn ? '켬' : '끔'); renderVersion++; requestRender(true); };
}
$('tLayers').onclick = showLayers;

function showXrefs() {
  const X = scene.xrefs;
  const label = { loaded: ['불러옴', 'ok'], embedded: ['도면에 포함', 'em'], missing: ['파일 없음', 'no'], error: ['읽기 실패', 'no'] };
  const missing = X.filter((x) => x.status === 'missing' || x.status === 'error').length;
  const body = X.length
    ? X.map((x, i) => {
        const [t, c] = label[x.status] || ['?', 'em'];
        const fname = (x.path || '').replace(/\\/g, '/').split('/').pop();
        return '<div class="li" data-i="' + i + '"><span class="nm">' + (x.parent >= 0 ? '↳ ' : '') + esc(x.name) + '<small>' + esc(x.file || fname || '') + (x.error ? ' · ' + esc(x.error) : '') + '</small></span><span class="st ' + c + '">' + t + '</span><button class="tg' + (xrefOn[i] ? ' on' : '') + '" aria-label="' + esc(x.name) + ' 보이기"></button></div>';
      }).join('')
    : '<div class="note">이 도면에는 XREF가 없어요.</div>';
  const embedded = X.some((x) => x.status === 'embedded');
  const tools = '<div class="sh-tools"><button class="chip on" id="xAdd">' + (missing ? '없는 XREF 파일 추가' : 'XREF 파일 추가') + '</button>' +
    (embedded && library ? '<button class="chip" id="xFresh">최신 XREF 파일로 다시 열기</button>' : '') + '</div>' +
    '<div class="note"><b>도면에 포함</b>은 메인 도면 안에 저장돼 있던 XREF 내용이에요. 메모리를 아끼려고 이걸 먼저 써요. 도면함에 있는 최신 XREF 파일로 보고 싶으면 [최신 XREF 파일로 다시 열기]를 누르세요(큰 도면은 메모리가 많이 들어요). <b>불러옴</b>은 도면함의 파일을 쓴 거예요.</div>';
  openSheet('XREF ' + X.length + '개', tools, body);
  $('xAdd').onclick = () => $('fileAdd').click();
  if ($('xFresh')) $('xFresh').onclick = () => { closeSheet(); if (currentEntry) openEntry(currentEntry, true, true); };
  $('shBody').querySelectorAll('.li').forEach((el) => {
    el.onclick = () => { const i = +el.dataset.i; xrefOn[i] = !xrefOn[i]; el.querySelector('.tg').classList.toggle('on', xrefOn[i]); renderVersion++; requestRender(true); };
  });
}
$('tXref').onclick = showXrefs; $('xwarnBtn').onclick = showXrefs;

$('btnInfo').onclick = () => {
  if (!scene) {
    openSheet('JG 뷰어', '', '<div class="note">DWG·DXF 도면을 광고 없이 보고 치수를 재는 도구예요. 도면은 기기 밖으로 나가지 않아요.<br><br>도면 엔진: LibreDWG (GPL-3.0 오픈소스)</div>');
    return;
  }
  const u = UNITS[scene.units] ?? '';
  const uns = Object.entries(scene.unsupported).map(([k, v]) => esc(k === 'OLE2FRAME' ? 'OLE 개체(엑셀·그림)' : k) + ' ' + v + '개').join(', ');
  const npts = scene.npts + scene.defs.reduce((a, d) => a + d.npts, 0);
  openSheet('도면 정보', '', '<dl class="kv"><dt>파일</dt><dd>' + esc(scene.name) + '</dd><dt>버전</dt><dd>' + esc(scene.ver || '-') + '</dd><dt>단위</dt><dd>' + (u || '정보 없음 (도면 숫자 그대로 표시)') + '</dd><dt>객체 수</dt><dd class="num">' + scene.entityCount.toLocaleString() + '</dd><dt>여는 시간</dt><dd class="num">' + (scene.ms / 1000).toFixed(1) + '초</dd><dt>그리기</dt><dd class="num">' + Math.round(lastDrawMs) + 'ms · 점 ' + npts.toLocaleString() + '개</dd>' + (uns ? '<dt>표시 안 됨</dt><dd>' + uns + '</dd>' : '') + '</dl>' +
    '<div class="note">모델 공간만 보여요(배치 탭 제외). 글꼴은 기기 기본 글꼴로 바꿔 보여서 글자 폭이 캐드와 조금 다를 수 있어요. 선 종류(점선 등)와 선 두께는 실선 한 가지로 보여요.<br><br>도면 엔진: LibreDWG (GPL-3.0 오픈소스)</div>');
};

function toast(msg, ms = 3500) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms); }

// ---------------- Android app: files handed over by "Open with" / "Share" ----------------
window.__nativeOpen = async () => {
  const list = window.__nativePending; window.__nativePending = null;
  if (!list || !list.length || !window.Capacitor?.convertFileSrc) return;
  closeSheet();
  $('loading').classList.add('show'); $('loadText').textContent = '받은 파일 여는 중…';
  try {
    const files = [];
    for (const f of list) {
      const blob = await fetch(window.Capacitor.convertFileSrc(f.path)).then((r) => r.blob());
      let name = f.name || 'drawing.dwg';
      if (!isCad(name) && !/\.zip$/i.test(name)) {
        const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
        if (head[0] === 0x41 && head[1] === 0x43 && head[2] === 0x31) name += '.dwg';
        else if (head[0] === 0x50 && head[1] === 0x4b) name += '.zip';
        else if (/^\s*0\s*$/m.test(await blob.slice(0, 64).text())) name += '.dxf';
      }
      files.push(new File([blob], name));
    }
    $('loading').classList.remove('show');
    await openLibrary(files);
  } catch (err) { $('loading').classList.remove('show'); toast(err.message || String(err)); }
};
if (window.__nativePending) window.__nativeOpen();

// ---------------- install (PWA) ----------------
try {
  if (!window.Capacitor?.isNativePlatform?.() && 'serviceWorker' in navigator && window.top === window.self && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
} catch {}
window.__viewer = { drawScene: () => drawScene(ctx, cv.width, cv.height),  get scene() { return scene; }, get view() { return view; }, openEntry, get library() { return library; }, showLibrary, requestRender, fitView, querySnap, w2s, s2w, get lastDrawMs() { return lastDrawMs; } };
