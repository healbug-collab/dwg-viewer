// Converts a parsed DwgDatabase (libredwg-web) into flat, render-ready geometry.
// Runs inside the worker. Everything is in world coordinates (doubles).

const TAU = Math.PI * 2;

export function normName(s) {
  s = String(s || '').normalize('NFC');
  s = s.replace(/\\/g, '/');
  s = s.slice(s.lastIndexOf('/') + 1);
  return s.toLowerCase().replace(/[\s_\-]+/g, '');
}
const stripExt = (s) => s.replace(/\.(dwg|dxf)$/i, '');

// ---------- ACI colour table ----------
const ACI = (() => {
  const t = new Array(256).fill(0xffffff);
  const fixed = [0, 0xff0000, 0xffff00, 0x00ff00, 0x00ffff, 0x0000ff, 0xff00ff, 0xffffff, 0x808080, 0xc0c0c0];
  for (let i = 1; i < 10; i++) t[i] = fixed[i];
  const vals = [1, 1, 0.8, 0.8, 0.6, 0.6, 0.5, 0.5, 0.3, 0.3];
  for (let i = 10; i < 250; i++) {
    const h = Math.floor((i - 10) / 10) * 15, k = (i - 10) % 10;
    const v = vals[k], s = k % 2 ? 0.5 : 1;
    const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
    let r, g, b;
    if (h < 60) [r, g, b] = [c, x, 0]; else if (h < 120) [r, g, b] = [x, c, 0];
    else if (h < 180) [r, g, b] = [0, c, x]; else if (h < 240) [r, g, b] = [0, x, c];
    else if (h < 300) [r, g, b] = [x, 0, c]; else [r, g, b] = [c, 0, x];
    t[i] = (Math.round((r + m) * 255) << 16) | (Math.round((g + m) * 255) << 8) | Math.round((b + m) * 255);
  }
  [0x333333, 0x5b5b5b, 0x848484, 0xadadad, 0xd6d6d6, 0xffffff].forEach((v, j) => (t[250 + j] = v));
  return t;
})();
// colour key: -7 means "ACI 7" (white on dark, black on light); otherwise 0xRRGGBB
const aciKey = (i) => (i === 7 || i === 255 ? -7 : ACI[i] ?? -7);

// ---------- 2D affine ----------
// m = [a,b,c,d,e,f]: x' = a x + c y + e ; y' = b x + d y + f
const I = [1, 0, 0, 1, 0, 0];
const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const T = (x, y) => [1, 0, 0, 1, x, y];
const R = (a) => [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0];
const S = (x, y) => [x, 0, 0, y, 0, 0];
const MIRROR = S(-1, 1);
const ocs = (m, ext) => (ext && ext.z < -0.5 ? mul(m, MIRROR) : m);
const mScale = (m) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
const mRot = (m) => Math.atan2(m[1], m[0]);
const isMirrored = (m) => m[0] * m[3] - m[1] * m[2] < 0;

// ---------- tessellation helpers ----------
function arcPts(cx, cy, r, a0, a1, out) {
  let sweep = a1 - a0;
  while (sweep <= 0) sweep += TAU;
  if (sweep > TAU) sweep = TAU;
  const n = Math.max(4, Math.ceil((sweep / TAU) * 72));
  for (let i = 0; i <= n; i++) {
    const a = a0 + (sweep * i) / n;
    out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
}
// DWG lineweight enum → hundredths of a mm. 29/-1 ByLayer, 30/-2 ByBlock, 31/-3 Default.
const LWT = [0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211];
const LW_DEFAULT = 25;
function lwValue(v) { // → hundredths mm, or -1 ByLayer, -2 ByBlock
  if (v == null || v === 31 || v === -3) return LW_DEFAULT;
  if (v === 29 || v === -1) return -1;
  if (v === 30 || v === -2) return -2;
  if (v >= 0 && v < LWT.length) return LWT[v];
  if (v > 23 && v <= 211) return v; // already in hundredths
  return LW_DEFAULT;
}
function bulgePts(x1, y1, x2, y2, b, out) {
  // appends points AFTER (x1,y1) up to and including (x2,y2)
  if (!b || Math.abs(b) < 1e-9) { out.push(x2, y2); return; }
  const th = 4 * Math.atan(b);
  const dx = x2 - x1, dy = y2 - y1, ch = Math.hypot(dx, dy);
  if (ch < 1e-12) { out.push(x2, y2); return; }
  const r = ch / (2 * Math.sin(th / 2));
  const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
  const h = Math.sqrt(Math.max(0, r * r - (ch / 2) ** 2)) * (Math.abs(th) > Math.PI ? -1 : 1);
  const s = Math.sign(b);
  const cx = mx - (s * h * dy) / ch, cy = my + (s * h * dx) / ch;
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  const n = Math.max(2, Math.ceil((Math.abs(th) / TAU) * 72));
  for (let i = 1; i <= n; i++) {
    const a = a0 + (th * i) / n;
    out.push(cx + Math.abs(r) * Math.cos(a), cy + Math.abs(r) * Math.sin(a));
  }
}

// Wide (thick) polyline → filled quads, one per sampled piece, with mitred joins so neighbours meet.
// v: [{x,y,bulge,w0,w1}], widths in the polyline's own units. Quads are emitted CCW so a nonzero fill unions them.
function widePolyQuads(v, closed, emit) {
  const S = []; // samples: x, y, w, seg
  const n = closed ? v.length : v.length - 1;
  for (let i = 0; i < n; i++) {
    const a = v[i], b = v[(i + 1) % v.length], pts = [];
    bulgePts(a.x, a.y, b.x, b.y, a.bulge, pts);
    const m = pts.length / 2;
    S.push([a.x, a.y, a.w0, i]);
    for (let k = 0; k < m; k++) S.push([pts[2 * k], pts[2 * k + 1], a.w0 + ((a.w1 - a.w0) * (k + 1)) / m, i]);
  }
  const N = S.length; if (N < 2) return;
  const dirAt = (k, step) => { // unit direction to the next distinct sample in that direction
    const p = S[k];
    for (let j = 1; j < N; j++) {
      let q = k + step * j;
      if (closed) q = (q + N) % N; else if (q < 0 || q >= N) return null;
      const dx = S[q][0] - p[0], dy = S[q][1] - p[1], l = Math.hypot(dx, dy);
      if (l > 1e-9) return step > 0 ? [dx / l, dy / l] : [-dx / l, -dy / l];
    }
    return null;
  };
  const off = S.map((p, k) => {
    const din = dirAt(k, -1), dout = dirAt(k, 1), d0 = din || dout, d1 = dout || din;
    if (!d0) return [0, 0];
    let nx = -(d0[1] + d1[1]), ny = d0[0] + d1[0], l = Math.hypot(nx, ny);
    if (l < 1e-9) { nx = -d1[1]; ny = d1[0]; l = 1; }
    nx /= l; ny /= l;
    const c = nx * -d1[1] + ny * d1[0]; // cos(half turn angle)
    return c < 0.5 ? null : [nx / c, ny / c]; // sharp turn: no mitre, each side keeps its own square end
  });
  const sq = (k, d) => { const p = S[k], q = S[k + d], dx = (q[0] - p[0]) * d, dy = (q[1] - p[1]) * d, l = Math.hypot(dx, dy) || 1; return [-dy / l, dx / l]; };
  for (let k = 0; k + 1 < N; k++) {
    const p = S[k], q = S[k + 1];
    if (p[3] !== q[3] || Math.hypot(q[0] - p[0], q[1] - p[1]) < 1e-12) continue;
    const hp = p[2] / 2, hq = q[2] / 2, op = off[k] || sq(k, 1), oq = off[k + 1] || sq(k + 1, -1);
    const Q = [p[0] + op[0] * hp, p[1] + op[1] * hp, q[0] + oq[0] * hq, q[1] + oq[1] * hq, q[0] - oq[0] * hq, q[1] - oq[1] * hq, p[0] - op[0] * hp, p[1] - op[1] * hp];
    let A = 0; for (let i = 0; i < 8; i += 2) { const j = (i + 2) % 8; A += Q[i] * Q[j + 1] - Q[j] * Q[i + 1]; }
    if (Math.abs(A) < 1e-18) continue;
    if (A < 0) emit([Q[6], Q[7], Q[4], Q[5], Q[2], Q[3], Q[0], Q[1]]); else emit(Q);
  }
}
function ellipsePts(c, maj, ratio, t0, t1, out) {
  const mx = maj.x, my = maj.y, nx = -my * ratio, ny = mx * ratio;
  let sweep = t1 - t0;
  while (sweep <= 0) sweep += TAU;
  if (sweep > TAU + 1e-9) sweep = TAU;
  const n = Math.max(8, Math.ceil((sweep / TAU) * 96));
  for (let i = 0; i <= n; i++) {
    const t = t0 + (sweep * i) / n;
    out.push(c.x + mx * Math.cos(t) + nx * Math.sin(t), c.y + my * Math.cos(t) + ny * Math.sin(t));
  }
}
function splinePts(e, out) {
  const P = e.controlPoints || [], K = e.knots || [], p = e.degree || 3;
  if (P.length >= 2 && K.length >= P.length + p + 1) {
    const W = e.weights && e.weights.length === P.length ? e.weights : null;
    const lo = K[p], hi = K[K.length - p - 1];
    const n = Math.min(400, Math.max(16, P.length * 10));
    for (let i = 0; i <= n; i++) {
      let u = lo + ((hi - lo) * i) / n;
      if (i === n) u = hi - 1e-10 * (hi - lo || 1);
      let k = p;
      while (k < P.length - 1 && K[k + 1] <= u) k++;
      const d = [];
      for (let j = 0; j <= p; j++) {
        const q = P[k - p + j] || P[P.length - 1], w = W ? W[k - p + j] : 1;
        d.push([q.x * w, q.y * w, w]);
      }
      for (let r = 1; r <= p; r++)
        for (let j = p; j >= r; j--) {
          const den = K[j + 1 + k - r] - K[j + k - p];
          const a = den ? (u - K[j + k - p]) / den : 0;
          for (let z = 0; z < 3; z++) d[j][z] = (1 - a) * d[j - 1][z] + a * d[j][z];
        }
      out.push(d[p][0] / d[p][2], d[p][1] / d[p][2]);
    }
    return;
  }
  for (const q of e.fitPoints || []) out.push(q.x, q.y);
}

// ---------- text cleanup ----------
function cleanText(s) {
  if (!s) return '';
  return String(s)
    .replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/%%[cC]/g, 'Ø').replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±').replace(/%%%/g, '%')
    .replace(/%%[uUoOkK]/g, '');
}
function cleanMText(s) {
  s = cleanText(s);
  s = s.replace(/\\[Pp]/g, '\n').replace(/\\~/g, ' ')
    .replace(/\\S([^;]*?)[\^#/]([^;]*?);/g, '$1/$2')
    .replace(/\\[ACcFfHhQTWp][^;\\]*;/g, '')
    .replace(/\\[LlOoKkNn]/g, '')
    .replace(/\\\\/g, '\u0001').replace(/\\\{/g, '\u0002').replace(/\\\}/g, '\u0003')
    .replace(/[{}]/g, '')
    .replace(/\u0001/g, '\\').replace(/\u0002/g, '{').replace(/\u0003/g, '}');
  return s;
}
const charW = (ch) => (ch.charCodeAt(0) > 0x2e80 ? 1.0 : ch === ' ' ? 0.4 : 0.62);
const textW = (s) => { let w = 0; for (const ch of s) w += charW(ch); return w; };
function wrapLine(line, maxW) {
  if (!(maxW > 0) || textW(line) <= maxW) return [line];
  const out = []; let cur = '', w = 0;
  for (const word of line.split(/(\s+)/)) {
    const ww = textW(word);
    if (w + ww > maxW && cur.trim()) { out.push(cur.trimEnd()); cur = word.trimStart(); w = textW(cur); }
    else if (ww > maxW) { for (const ch of word) { const cw = charW(ch); if (w + cw > maxW && cur) { out.push(cur); cur = ''; w = 0; } cur += ch; w += cw; } }
    else { cur += word; w += ww; }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

// ---------- growable typed buffers (far less memory than JS number arrays) ----------
class Buf {
  constructor(T, n = 1024) { this.T = T; this.a = new T(n); this.n = 0; }
  grow(k) { if (this.n + k > this.a.length) { const b = new this.T(Math.max(this.a.length * 2, this.n + k)); b.set(this.a.subarray(0, this.n)); this.a = b; } }
  p2(x, y) { this.grow(2); const a = this.a; a[this.n++] = x; a[this.n++] = y; }
  p4(x, y, z, w) { this.grow(4); const a = this.a; a[this.n++] = x; a[this.n++] = y; a[this.n++] = z; a[this.n++] = w; }
  p5(x, y, z, w, v) { this.grow(5); const a = this.a; a[this.n++] = x; a[this.n++] = y; a[this.n++] = z; a[this.n++] = w; a[this.n++] = v; }
  p1(x) { this.grow(1); this.a[this.n++] = x; }
  out() { const r = this.a.slice(0, this.n); this.a = null; return r; }
}
const MAX_SEG_VALUES = 6e6 * 5; // beyond ~6M segments, keep snapping to points only

// ---------- scene builder ----------
export class SceneBuilder {
  constructor(root) {
    this.groups = new Map(); // key -> {layer, color, kind, xref, pts:[], offs:[]}
    this.texts = [];
    this.FA = root ? Float32Array : Float64Array;
    this.snapPts = new Buf(Float64Array); // x, y, type, layer
    this.segs = new Buf(this.FA); // x1,y1,x2,y2,layer
    this.bbox = [Infinity, Infinity, -Infinity, -Infinity];
    this.instances = []; // {def, m, color, layer, xref}
    if (root) {
      this.root = root; this.isDef = true;
      this.layers = root.layers; this.layerIdx = root.layerIdx; this.xrefs = root.xrefs; this.unsupported = root.unsupported;
    } else {
      this.root = this; this.isDef = false;
      this.layers = []; this.layerIdx = new Map();
      this.xrefs = []; // {name, path, file, status}
      this.unsupported = {};
      this.defs = []; this.defCache = new Map();
      this.entityCount = 0;
      this.dbIds = new WeakMap(); this.nextDb = 0;
    }
  }
  dbId(db) { const r = this.root; let v = r.dbIds.get(db); if (v === undefined) { v = r.nextDb++; r.dbIds.set(db, v); } return v; }
  layerId(name, xref, colorKey, on) {
    const key = (xref >= 0 ? xref + '|' : '') + name;
    let id = this.layerIdx.get(key);
    if (id === undefined) {
      id = this.layers.length;
      this.layers.push({ name, xref, color: colorKey, on });
      this.layerIdx.set(key, id);
    }
    return id;
  }
  ext(x, y) {
    const b = this.bbox;
    if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y;
  }
  group(ctx, color, kind) {
    const lw = kind === 'l' ? (ctx.lw ?? LW_DEFAULT) : 0;
    const key = ctx.layer + ':' + color + ':' + kind + ':' + ctx.xref + ':' + lw;
    let g = this.groups.get(key);
    if (!g) { g = { layer: ctx.layer, color, kind, xref: ctx.xref, lw, pts: new Buf(this.FA, 256), offs: new Buf(Uint32Array, 64) }; this.groups.set(key, g); }
    return g;
  }
  // pts: flat local coords; transformed with ctx.m
  poly(ctx, color, local, closed, kind = 'l', snapVerts = true) {
    if (local.length < 4) return;
    const m = ctx.m, g = this.group(ctx, color, kind);
    g.offs.p1(g.pts.n);
    const S = this.segs, segOk = S.n < MAX_SEG_VALUES;
    let px, py, fx, fy, sx, sy;
    for (let i = 0; i < local.length; i += 2) {
      const x = m[0] * local[i] + m[2] * local[i + 1] + m[4];
      const y = m[1] * local[i] + m[3] * local[i + 1] + m[5];
      g.pts.p2(x, y); this.ext(x, y);
      if (!i) { sx = x; sy = y; }
      if (kind === 'l') {
        if (i) { if (segOk) S.p5(px, py, x, y, ctx.layer); }
        else { fx = x; fy = y; }
      }
      px = x; py = y;
    }
    if (closed) {
      g.pts.p2(sx, sy);
      if (kind === 'l' && segOk) S.p5(px, py, fx, fy, ctx.layer);
    }
    if (snapVerts && kind === 'l') {
      this.snap(fx, fy, 0, ctx.layer);
      if (!closed) this.snap(px, py, 0, ctx.layer);
    }
  }
  snap(x, y, type, layer) { this.snapPts.p4(x, y, type, layer); }
  snapLocal(ctx, x, y, type) {
    const m = ctx.m;
    this.snap(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5], type, ctx.layer);
  }
  text(ctx, color, str, x, y, h, rot, ha, va, wf) {
    if (!str || !(h > 0)) return;
    const m = ctx.m, sc = mScale(m);
    const wx = m[0] * x + m[2] * y + m[4], wy = m[1] * x + m[3] * y + m[5];
    let r = rot + mRot(m);
    if (isMirrored(m)) r = Math.PI - rot + mRot(m) - Math.PI; // keep text readable
    const hh = h * sc;
    this.texts.push({ x: wx, y: wy, h: hh, r, s: str, c: color, l: ctx.layer, x2: ctx.xref, ha, va, wf: wf || 1, w: textW(str) * hh * (wf || 1) });
    this.ext(wx, wy);
  }
}

// Resolves colours / layers and walks entities.
export function buildDrawing(B0, db, opts) {
  const { xrefIndex = -1, depth = 0, resolveXref, mainName } = opts;
  const blocks = new Map();
  for (const b of db.tables.BLOCK_RECORD.entries) blocks.set(b.name, b);
  const wMemo = new Map();
  const weight = (blk, guard = 0) => {
    if (!blk || guard > 6) return 0;
    let w = wMemo.get(blk);
    if (w !== undefined) return w;
    w = (blk.entities || []).length;
    for (const c of blk.entities || []) if (c.type === 'INSERT') w += weight(blocks.get(c.name), guard + 1) * Math.max(1, (c.columnCount || 1) * (c.rowCount || 1));
    wMemo.set(blk, w);
    return w;
  };
  // XCLIP: INSERT -> ext dictionary -> ACAD_FILTER -> SPATIAL filter
  const dictBy = new Map(), sfBy = new Map();
  for (const d of db.objects?.DICTIONARY || []) dictBy.set(d.handle, d);
  for (const f of db.objects?.SPATIAL_FILTER || []) sfBy.set(f.handle, f);
  const clipOf = (e, shift) => {
    const ed = dictBy.get(e.ownerDictionaryHardId); const fh = ed?.entries?.ACAD_FILTER; if (!fh) return null;
    const fd = dictBy.get(fh); const sh = fd?.entries?.SPATIAL; const f = sfBy.get(sh); if (!f || !f.vertices || f.vertices.length < 2) return null;
    let v = f.vertices;
    if (v.length === 2) v = [v[0], { x: v[1].x, y: v[0].y }, v[1], { x: v[0].x, y: v[1].y }];
    const A = f.matrix && f.matrix.length >= 12 ? f.matrix : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
    const Bm = f.invertBlockMatrix && f.invertBlockMatrix.length >= 12 ? f.invertBlockMatrix : null;
    if (!Bm) return null;
    const out = [];
    for (const p of v) {
      const x1 = A[0] * p.x + A[1] * p.y + A[3], y1 = A[4] * p.x + A[5] * p.y + A[7];
      out.push(Bm[0] * x1 + Bm[1] * y1 + Bm[3] - shift.x, Bm[4] * x1 + Bm[5] * y1 + Bm[7] - shift.y);
    }
    return out;
  };
  const layerInfo = new Map();
  for (const l of db.tables.LAYER.entries) layerInfo.set(l.name, l);

  const layerCtx = (name, xref) => {
    const l = layerInfo.get(name);
    const ci = l ? Math.abs(l.colorIndex ?? 7) : 7;
    const on = l ? !(l.off || l.frozen || (l.colorIndex ?? 0) < 0) : true;
    let lw = lwValue(l ? l.lineweight : null); if (lw < 0) lw = LW_DEFAULT;
    return { id: B.layerId(name, xref, aciKey(ci || 7), on), color: aciKey(ci || 7), lw };
  };
  const layerCache = new Map();
  const getLayer = (name, xref) => {
    const k = xref + '|' + name;
    let v = layerCache.get(k);
    if (!v) { v = layerCtx(name, xref); layerCache.set(k, v); }
    return v;
  };

  const resolveColor = (e, lay, parentColor) => {
    const ci = e.colorIndex;
    if (ci === 0) return parentColor ?? -7; // BYBLOCK
    if (ci >= 1 && ci <= 255) return aciKey(ci);
    if (ci === 256 || ci === undefined || ci === null) {
      if (typeof e.color === 'number' && ci === undefined && e.color >= 0 && e.color !== 0xffffff) return e.color;
      return lay.color;
    }
    if (typeof e.color === 'number' && e.color >= 0) return e.color;
    return lay.color;
  };

  let B = B0;
  const stack = [];
  const walk = (ents, ctx, nest, target, blkRef) => {
    const prev = B; if (target) B = target;
    if (blkRef) stack.push(blkRef);
    for (const e of ents) {
      if (!e || e.isVisible === false || e.isInPaperSpace) continue;
      try { ent(e, ctx, nest); } catch (err) { B.unsupported['오류:' + e.type] = (B.unsupported['오류:' + e.type] || 0) + 1; if (!B.root.firstErr) B.root.firstErr = e.type + ': ' + (err && err.stack || err); }
    }
    if (blkRef) stack.pop();
    B = prev;
  };

  const ent = (e, pctx, nest) => {
    B.root.entityCount++;
    // layer "0" inside blocks inherits the insert's layer
    let lname = e.layer || '0';
    let lay = (lname === '0' && pctx.parentLayerObj) ? pctx.parentLayerObj : getLayer(lname, pctx.xref);
    const color = resolveColor(e, lay, pctx.parentColor);
    let lw = lwValue(e.lineweight);
    if (lw === -1) lw = lay.lw ?? LW_DEFAULT; else if (lw === -2) lw = pctx.parentLw ?? LW_DEFAULT;
    const ctx = { m: pctx.m, layer: lay.id, xref: pctx.xref, lw };
    const t = e.type;
    const P = [];
    switch (t) {
      case 'LINE': {
        P.push(e.startPoint.x, e.startPoint.y, e.endPoint.x, e.endPoint.y);
        B.poly(ctx, color, P, false);
        B.snapLocal(ctx, (e.startPoint.x + e.endPoint.x) / 2, (e.startPoint.y + e.endPoint.y) / 2, 1);
        break;
      }
      case 'LWPOLYLINE': {
        const c = { ...ctx, m: ocs(ctx.m, e.extrusionDirection) };
        const v = e.vertices || [];
        if (!v.length) break;
        const closed = (e.flag & 1) === 1 || (e.flag & 512) === 512;
        P.push(v[0].x, v[0].y);
        const n = closed ? v.length : v.length - 1;
        for (let i = 0; i < n; i++) {
          const a = v[i], b = v[(i + 1) % v.length];
          bulgePts(a.x, a.y, b.x, b.y, a.bulge, P);
          if (!a.bulge) B.snapLocal(c, (a.x + b.x) / 2, (a.y + b.y) / 2, 1);
        }
        for (let i = 1; i < v.length; i++) B.snapLocal(c, v[i].x, v[i].y, 0);
        B.poly(c, color, P, false);
        const cw = +e.constantWidth || 0;
        if (cw > 0 || v.some((q) => q.startWidth > 0 || q.endWidth > 0)) {
          widePolyQuads(v.map((q) => ({ x: q.x, y: q.y, bulge: q.bulge, w0: q.startWidth > 0 || q.endWidth > 0 ? +q.startWidth || 0 : cw, w1: q.startWidth > 0 || q.endWidth > 0 ? +q.endWidth || 0 : cw })),
            closed, (Q) => B.poly(c, color, Q, true, 'w'));
        }
        break;
      }
      case 'POLYLINE2D': case 'POLYLINE3D': {
        const c = t === 'POLYLINE2D' ? { ...ctx, m: ocs(ctx.m, e.extrusionDirection) } : ctx;
        const v = (e.vertices || []).filter((q) => !(q.flag & 16)); // skip spline frame ctrl pts
        if (!v.length) break;
        const closed = (e.flag & 1) === 1;
        P.push(v[0].x, v[0].y);
        const n = closed ? v.length : v.length - 1;
        for (let i = 0; i < n; i++) {
          const a = v[i], b = v[(i + 1) % v.length];
          bulgePts(a.x, a.y, b.x, b.y, a.bulge, P);
        }
        for (let i = 1; i < v.length; i++) B.snapLocal(c, v[i].x, v[i].y, 0);
        B.poly(c, color, P, false);
        if (t === 'POLYLINE2D') {
          const sw = +e.startWidth || 0, ew = +e.endWidth || 0;
          const W = v.map((q) => { const own = q.startWidth > 0 || q.endWidth > 0; return { x: q.x, y: q.y, bulge: q.bulge, w0: own ? +q.startWidth || 0 : sw, w1: own ? +q.endWidth || 0 : ew }; });
          if (W.some((q) => q.w0 > 0 || q.w1 > 0)) widePolyQuads(W, closed, (Q) => B.poly(c, color, Q, true, 'w'));
        }
        break;
      }
      case 'CIRCLE': {
        const c = { ...ctx, m: ocs(ctx.m, e.extrusionDirection) };
        arcPts(e.center.x, e.center.y, e.radius, 0, TAU, P);
        B.poly(c, color, P, false, 'l', false);
        B.snapLocal(c, e.center.x, e.center.y, 2);
        for (let k = 0; k < 4; k++) B.snapLocal(c, e.center.x + e.radius * Math.cos((k * Math.PI) / 2), e.center.y + e.radius * Math.sin((k * Math.PI) / 2), 3);
        break;
      }
      case 'ARC': {
        const c = { ...ctx, m: ocs(ctx.m, e.extrusionDirection) };
        arcPts(e.center.x, e.center.y, e.radius, e.startAngle, e.endAngle, P);
        B.poly(c, color, P, false);
        B.snapLocal(c, e.center.x, e.center.y, 2);
        let sw = e.endAngle - e.startAngle; while (sw <= 0) sw += TAU;
        const am = e.startAngle + sw / 2;
        B.snapLocal(c, e.center.x + e.radius * Math.cos(am), e.center.y + e.radius * Math.sin(am), 1);
        break;
      }
      case 'ELLIPSE': {
        ellipsePts(e.center, e.majorAxisEndPoint, e.axisRatio, e.startAngle, e.endAngle, P);
        const full = Math.abs(e.endAngle - e.startAngle - TAU) < 1e-6 || Math.abs(e.endAngle - e.startAngle) < 1e-9;
        B.poly(ctx, color, P, false, 'l', !full);
        B.snapLocal(ctx, e.center.x, e.center.y, 2);
        break;
      }
      case 'SPLINE': {
        splinePts(e, P);
        B.poly(ctx, color, P, false);
        break;
      }
      case 'SOLID': case 'TRACE': {
        const c = { ...ctx, m: ocs(ctx.m, e.extrusionDirection) };
        const q = [e.corner1, e.corner2, e.corner4 || e.corner3, e.corner3];
        for (const p of q) P.push(p.x, p.y);
        B.poly(c, color, P, true, 'f');
        break;
      }
      case '3DFACE': {
        const q = [e.corner1, e.corner2, e.corner3, e.corner4 || e.corner3];
        for (const p of q) P.push(p.x, p.y);
        B.poly(ctx, color, P, true);
        break;
      }
      case 'HATCH': {
        const c = { ...ctx, m: ocs(ctx.m, e.extrusionDirection) };
        const solid = e.solidFill === 1 || /^SOLID$/i.test(e.patternName || '');
        const kind = solid ? 'f' : 'h';
        for (const bp of e.boundaryPaths || []) {
          const L = [];
          if (bp.vertices) {
            const v = bp.vertices; if (!v.length) continue;
            L.push(v[0].x, v[0].y);
            for (let i = 0; i < v.length; i++) {
              const a = v[i], b = v[(i + 1) % v.length];
              if (i === v.length - 1 && !bp.isClosed && !(b === v[0])) break;
              bulgePts(a.x, a.y, b.x, b.y, bp.hasBulge ? a.bulge : 0, L);
            }
          } else if (bp.edges) {
            for (const ed of bp.edges) {
              const seg = [];
              if (ed.type === 1) seg.push(ed.start.x, ed.start.y, ed.end.x, ed.end.y);
              else if (ed.type === 2) {
                arcPts(ed.center.x, ed.center.y, ed.radius, ed.startAngle, ed.endAngle, seg);
                if (ed.isCCW === false) for (let i = 1; i < seg.length; i += 2) seg[i] = 2 * ed.center.y - seg[i];
              } else if (ed.type === 3) {
                const maj = ed.end, ratio = ed.lengthOfMinorAxis;
                ellipsePts(ed.center, maj, ed.isCCW === false ? -ratio : ratio, ed.startAngle, ed.endAngle, seg);
              } else if (ed.type === 4) splinePts({ controlPoints: ed.controlPoints, knots: ed.knots, degree: ed.degree, fitPoints: ed.fitDatum, weights: ed.controlPoints?.map((p) => p.weight ?? 1) }, seg);
              L.push(...seg);
            }
          }
          if (L.length >= 6) B.poly(c, color, L, true, kind);
        }
        break;
      }
      case 'TEXT': case 'ATTDEF_SKIP': {
        const c = { ...ctx, m: ocs(ctx.m, e.extrusionDirection) };
        const s = cleanText(e.text);
        let ha = e.halign || 0, va = e.valign || 0;
        let p = (ha === 0 && va === 0) || ha === 3 || ha === 5 ? e.startPoint : e.endPoint;
        if (!p) p = e.startPoint;
        let wf = e.xScale || 1;
        if ((ha === 3 || ha === 5) && e.endPoint) {
          const len = Math.hypot(e.endPoint.x - e.startPoint.x, e.endPoint.y - e.startPoint.y);
          const nat = textW(s) * e.textHeight;
          if (nat > 0 && len > 0) wf = len / nat;
          ha = 0; va = 0;
        }
        if (ha === 4) { ha = 1; va = 2; }
        B.text(c, color, s, p.x, p.y, e.textHeight, e.rotation || 0, Math.min(ha, 2), va, wf);
        B.snapLocal(c, e.startPoint.x, e.startPoint.y, 4);
        break;
      }
      case 'MTEXT': {
        const c = { ...ctx, m: ocs(ctx.m, e.extrusionDirection) };
        mtext(B, c, color, cleanMText(e.text), e.insertionPoint, e.textHeight, e.direction ? Math.atan2(e.direction.y, e.direction.x) : (e.rotation || 0), e.attachmentPoint || 1, e.rectWidth, e.lineSpacing || 1);
        break;
      }
      case 'INSERT': case 'ACAD_TABLE': case 'DIMENSION': {
        let bname = e.name, m;
        if (t === 'DIMENSION') {
          m = ctx.m; // dimension blocks are in WCS (relative to host coordinate system)
        } else if (t === 'ACAD_TABLE') {
          const d = e.directionVector || { x: 1, y: 0 };
          m = mul(ctx.m, mul(T(e.startPoint.x, e.startPoint.y), R(Math.atan2(d.y, d.x))));
        }
        const blk = blocks.get(bname);
        if (blk && (stack.includes(blk) || nest > 8)) { B.unsupported['순환 블록'] = (B.unsupported['순환 블록'] || 0) + 1; break; }
        if (B.root.entityCount > 4e6) { B.root.truncated = true; break; }
        if (!blk) { if (t !== 'DIMENSION') B.unsupported['블록 없음'] = (B.unsupported['블록 없음'] || 0) + 1; break; }
        let ents = blk.entities, xref = ctx.xref, bdb = null;
        const isX = /\.(dwg|dxf)$/i.test(blk.xrefPath || '');
        if (isX) {
          if (depth + nest > 3) break;
          const r = resolveXref(blk, e);
          xref = r.index;
          if (r.db) bdb = r.db;
          else if (!ents || !ents.length) break;
        }
        const base = blk.basePoint || { x: 0, y: 0 };
        const insLay = getLayer(e.layer || '0', pctx.xref);
        const insLayer = lname === '0' && pctx.parentLayerObj ? pctx.parentLayerObj : insLay;
        const childCtx = (mm) => ({ m: mm, xref, parentColor: color, parentLw: ctx.lw, parentLayerObj: isX ? null : insLayer });
        if (t === 'INSERT') {
          const cols = Math.max(1, e.columnCount || 1), rows = Math.max(1, e.rowCount || 1);
          const em = ocs(ctx.m, e.extrusionDirection);
          const shift = bdb ? (bdb.header?.INSBASE || { x: 0, y: 0 }) : base;
          const clip = !B.isDef && (e.columnCount || 1) * (e.rowCount || 1) === 1 ? clipOf(e, shift) : null;
          const heavy = !B.isDef && (clip || (bdb ? bdb.entities.length >= 2000 : weight(blk) >= 2000));
          let def = -1;
          if (heavy) {
            const R0 = B.root, key = B.dbId(bdb || db) + ':' + (bdb ? '*xref*' : bname) + ':' + xref;
            def = R0.defCache.get(key);
            if (def === undefined) {
              const D = new SceneBuilder(R0);
              def = R0.defs.length; R0.defs.push(D); R0.defCache.set(key, def);
              if (bdb) {
                const ib = bdb.header?.INSBASE || { x: 0, y: 0 };
                buildDrawing(D, bdb, { xrefIndex: xref, depth: depth + nest + 1, resolveXref: opts.resolveChild(xref), resolveChild: opts.resolveChild, parentM: T(-ib.x, -ib.y), inherit: true });
              } else {
                walk(ents, { m: T(-base.x, -base.y), xref, parentColor: -1, parentLayerObj: isX ? null : { id: -1, color: -2 } }, nest + 1, D, blk);
              }
            }
          }
          for (let r = 0; r < rows; r++) for (let cI = 0; cI < cols; cI++) {
            let mm = mul(em, T(e.insertionPoint.x, e.insertionPoint.y));
            mm = mul(mm, R(e.rotation || 0));
            mm = mul(mm, T(cI * (e.columnSpacing || 0), r * (e.rowSpacing || 0)));
            mm = mul(mm, S(e.xScale || 1, e.yScale || 1));
            if (def >= 0) {
              const D = B.root.defs[def];
              B.instances.push({ def, m: mm, color, layer: insLayer.id, xref, clip });
              if (clip) { for (let q = 0; q < clip.length; q += 2) B.ext(mm[0] * clip[q] + mm[2] * clip[q + 1] + mm[4], mm[1] * clip[q] + mm[3] * clip[q + 1] + mm[5]); }
              else {
                const [a, b2, c2, d2] = D.bbox;
                if (isFinite(a)) for (const [px, py] of [[a, b2], [c2, b2], [a, d2], [c2, d2]]) B.ext(mm[0] * px + mm[2] * py + mm[4], mm[1] * px + mm[3] * py + mm[5]);
              }
            } else if (bdb) {
              const ib = bdb.header?.INSBASE || { x: 0, y: 0 };
              mm = mul(mm, T(-ib.x, -ib.y));
              buildDrawing(B, bdb, { xrefIndex: xref, depth: depth + nest + 1, resolveXref: opts.resolveChild(xref), resolveChild: opts.resolveChild, parentM: mm });
            } else {
              mm = mul(mm, T(-base.x, -base.y));
              walk(ents, childCtx(mm), nest + 1, null, blk);
            }
          }
          B.snapLocal({ m: em, layer: ctx.layer }, e.insertionPoint.x, e.insertionPoint.y, 5);
          // attributes are stored in world coordinates (of the host)
          for (const a of e.attribs || []) {
            if (a.flags & 1) continue;
            const tb = a.text && typeof a.text === 'object' ? a.text : a;
            const s = cleanText(typeof tb.text === 'string' ? tb.text : a.text);
            if (!s) continue;
            const alay = getLayer(a.layer || e.layer || '0', pctx.xref);
            const acol = resolveColor(a, alay, color);
            let ha = tb.halign || 0, va = tb.valign || 0;
            const p = (ha === 0 && va === 0) || !tb.endPoint ? tb.startPoint : tb.endPoint;
            if (!p) continue;
            if (ha === 4) { ha = 1; va = 2; }
            if (ha > 2) ha = 0;
            B.text({ m: ocs(pctx.m, a.extrusionDirection), layer: alay.id, xref: ctx.xref }, acol, s, p.x, p.y, tb.textHeight, tb.rotation || 0, ha, va, tb.xScale || 1);
          }
        } else {
          walk(ents, childCtx(m), nest + 1, null, blk);
        }
        break;
      }
      case 'LEADER': {
        for (const v of e.vertices || []) P.push(v.x, v.y);
        B.poly(ctx, color, P, false);
        break;
      }
      case 'MULTILEADER': {
        for (const sec of e.leaderSections || []) {
          for (const ll of sec.leaderLines || []) {
            const L = [];
            for (const v of ll.vertices || []) L.push(v.x, v.y);
            if (sec.lastLeaderLinePoint) L.push(sec.lastLeaderLinePoint.x, sec.lastLeaderLinePoint.y);
            if (L.length >= 4) B.poly(ctx, color, L, false);
          }
          if (sec.lastLeaderLinePoint && sec.doglegVector && sec.doglegLength) {
            const p = sec.lastLeaderLinePoint;
            B.poly(ctx, color, [p.x, p.y, p.x + sec.doglegVector.x * sec.doglegLength, p.y + sec.doglegVector.y * sec.doglegLength], false);
          }
        }
        if (e.textContent && e.textAnchor) {
          const d = e.textDirection || { x: 1, y: 0 };
          const tc = typeof e.textColor === 'number' && e.textColor >= 0 && e.textColor !== 0xffffff ? color : color;
          mtext(B, ctx, tc, cleanMText(e.textContent), e.textAnchor, e.textHeight || 2.5, Math.atan2(d.y, d.x), e.textAttachmentPoint || 1, e.textWidth, e.textLineSpacingFactor || 1);
        }
        break;
      }
      case 'POINT': {
        B.snapLocal(ctx, e.position.x, e.position.y, 6);
        break;
      }
      case 'VIEWPORT': case 'ATTDEF': case 'XLINE': case 'RAY': case 'SEQEND': case 'VERTEX_2D': case 'VERTEX_3D':
        break;
      default:
        B.unsupported[t] = (B.unsupported[t] || 0) + 1;
    }
  };

  const rootCtx = opts.inherit
    ? { m: opts.parentM || I, xref: xrefIndex, parentColor: -1, parentLayerObj: { id: -1, color: -2 } }
    : { m: opts.parentM || I, xref: xrefIndex, parentColor: -7, parentLayerObj: null };
  walk(db.entities, rootCtx, 0);
}

function mtext(B, ctx, color, str, ip, h, rot, ap, rectW, spacing) {
  if (!str || !ip || !(h > 0)) return;
  const raw = str.split('\n');
  const lines = [];
  const maxW = rectW > 0 ? (rectW / h) * 1.02 : 0;
  for (const l of raw) lines.push(...wrapLine(l, maxW));
  const lh = h * 1.6667 * (spacing || 1);
  const H = h + (lines.length - 1) * lh;
  const col = (ap - 1) % 3, row = Math.floor((ap - 1) / 3); // row 0 top,1 middle,2 bottom
  const top = row === 0 ? 0 : row === 1 ? H / 2 : H;
  const c = Math.cos(rot), s = Math.sin(rot);
  lines.forEach((line, i) => {
    const dy = top - h - i * lh; // baseline offset in text's local y
    const x = ip.x - s * dy, y = ip.y + c * dy;
    B.text(ctx, color, line, x, y, h, rot, col, 0, 1);
  });
  B.snapLocal(ctx, ip.x, ip.y, 4);
}

// Flatten builder output into transferable typed arrays + spatial grids.
function finalizeOne(B, transfer) {
  const groups = [];
  for (const g of B.groups.values()) {
    const pts = g.pts.out();
    const offs = g.offs.out();
    groups.push({ layer: g.layer, color: g.color, kind: g.kind, xref: g.xref, lw: g.lw, pts, offs });
    transfer.push(pts.buffer, offs.buffer);
  }
  let [x0, y0, x1, y1] = B.bbox;
  if (!isFinite(x0)) { x0 = y0 = 0; x1 = y1 = 1; }
  const snapPts = B.snapPts.out();
  const segs = B.segs.out();
  B.snapPts = B.segs = null; B.groups = null;
  transfer.push(snapPts.buffer, segs.buffer);
  const G = 256, w = Math.max(x1 - x0, 1e-9), hgt = Math.max(y1 - y0, 1e-9);
  const cs = Math.max(w, hgt) / G;
  const gw = Math.max(1, Math.ceil(w / cs) + 1), gh = Math.max(1, Math.ceil(hgt / cs) + 1);
  const cell = (x, y) => {
    const cx = Math.min(gw - 1, Math.max(0, Math.floor((x - x0) / cs)));
    const cy = Math.min(gh - 1, Math.max(0, Math.floor((y - y0) / cs)));
    return cy * gw + cx;
  };
  const csr = (each) => {
    const cnt = new Uint32Array(gw * gh + 1);
    each((c) => cnt[c + 1]++);
    for (let i = 0; i < gw * gh; i++) cnt[i + 1] += cnt[i];
    const items = new Uint32Array(cnt[gw * gh]);
    const fill = cnt.slice();
    each((c, idx) => { items[fill[c]++] = idx; });
    transfer.push(cnt.buffer, items.buffer);
    return { start: cnt, items };
  };
  const pt = csr((f) => { for (let i = 0; i < snapPts.length; i += 4) f(cell(snapPts[i], snapPts[i + 1]), i / 4); });
  const segRange = (i) => {
    const ax = Math.min(segs[i], segs[i + 2]), bx = Math.max(segs[i], segs[i + 2]);
    const ay = Math.min(segs[i + 1], segs[i + 3]), by = Math.max(segs[i + 1], segs[i + 3]);
    return [Math.max(0, Math.floor((ax - x0) / cs)), Math.min(gw - 1, Math.floor((bx - x0) / cs)), Math.max(0, Math.floor((ay - y0) / cs)), Math.min(gh - 1, Math.floor((by - y0) / cs))];
  };
  const seg = csr((f) => {
    for (let i = 0; i < segs.length; i += 5) {
      const [a, b, c, d] = segRange(i);
      if ((b - a + 1) * (d - c + 1) > 48) continue;
      for (let cy = c; cy <= d; cy++) for (let cx = a; cx <= b; cx++) f(cy * gw + cx, i / 5);
    }
  });
  const big = [];
  for (let i = 0; i < segs.length; i += 5) { const [a, b, c, d] = segRange(i); if ((b - a + 1) * (d - c + 1) > 48) big.push(i / 5); }
  const bigArr = new Uint32Array(big); transfer.push(bigArr.buffer);
  return { groups, texts: B.texts, bbox: [x0, y0, x1, y1], snapPts, segs, grid: { x0, y0, cs, gw, gh, pt, seg, big: bigArr }, instances: B.instances };
}

export function finalize(B) {
  const transfer = [];
  const defs = B.defs.map((D) => finalizeOne(D, transfer));
  const main = finalizeOne(B, transfer);
  return {
    msg: { ...main, defs, layers: B.layers, xrefs: B.xrefs, unsupported: B.unsupported, entityCount: B.entityCount, truncated: !!B.truncated },
    transfer,
  };
}

export { stripExt };
