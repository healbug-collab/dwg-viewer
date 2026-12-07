// Copies the DWG engine (LibreDWG, GPL-3.0) and JSZip from node_modules into www/lib
// and applies two small patches: expose XREF paths of block records, and fix the wasm import path.
import fs from 'fs';
const src = 'node_modules/@mlightcad/libredwg-web';
fs.mkdirSync('www/lib', { recursive: true });
fs.copyFileSync(`${src}/wasm/libredwg-web.wasm`, 'www/lib/libredwg-web.wasm');
fs.copyFileSync(`${src}/wasm/libredwg-web.js`, 'www/lib/libredwg-wasm.js');
fs.copyFileSync('node_modules/jszip/dist/jszip.min.js', 'www/lib/jszip.min.js');
let s = fs.readFileSync(`${src}/dist/libredwg-web.js`, 'utf8');
s = s.split('"../wasm/libredwg-web.js"').join('"./libredwg-wasm.js"');
const anchor = s.indexOf('convertBlockRecord(item, obj) {');
if (anchor < 0) throw new Error('patch anchor not found');
const at = s.indexOf('      description,\n', anchor);
if (at < 0) throw new Error('patch point not found');
const add = '      description,\n' +
  '      xrefPath: (() => { try { return libredwg.dwg_dynapi_entity_data(item, "xref_pname") || void 0; } catch (e) { return void 0; } })(),\n';
s = s.slice(0, at) + add + s.slice(at + '      description,\n'.length);
fs.writeFileSync('www/lib/libredwg.js', s);
console.log('libs ready');
