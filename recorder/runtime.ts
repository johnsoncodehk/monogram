// @ts-nocheck
// The recorder's run-time, appended to the rewritten module: it sees the module's variables. A frame is a run that a store may keep.
const __st = [], __ent = Object.fromEntries(__STORES.map((s) => [s, new Map()])), __rowsEnt = new WeakMap();
let __ep = 0, __depth = 0, __last = null, __pause = false;
const __CELLS = Array.from({ length: 18 }, (_, k) => `_rm[${k}]`).concat('_rm.bars', '_rm.answers', '_rm.repairs'), __C0 = __N.length; if (__N.includes('_rm')) __N.push(...__CELLS); const __ID = new Map(__N.map((n, i) => [n, i]));
const __wEp = new Int32Array(__N.length), __posI = __N.indexOf('pos'), __budI = __N.indexOf('_bud'), __doorF = 0;
export const __log = { reads: {}, before: {}, beyond: {}, levels: {}, changed: {}, tokens: {}, left: {}, short: {}, source: {}, refused: {}, otherText: {}, relexed: {}, runs: {}, kept: {}, served: {}, unknown: {}, pickLevels: { hits: 0, inRow: 0, short: 0, sample: [] } };
const __note = (t, k, s) => { const e = t[k] ??= { n: 0, s }; e.n++; };
// (the log's ids hold what an undone demand left past the log's length)
const __lgi = __N.indexOf('_lgi');
const __snap = (i) => { const v = i === __lgi ? _lgi.slice(0, _lg.length) : __V[i](); return Array.isArray(v) ? v.length < 64 && v.every((x) => typeof x === 'number') ? v.join() : v : v; };
function __leftOver(i, fn) {
  __wEp[i] = -__ep;   // (told once a call)
  const v = __V[i](), a = __I[i](), same = Object.is(v, a) || (v !== null && typeof v === 'object' && (v.length === 0 || v.size === 0));
  if (!__RESET.has(__N[i])) __note(__log.left, `${__N[i]}: read in ${__F[fn]}, written by an earlier call, not on the reset list`, String(v).slice(0, 40));
  else if (!same) __note(__log.left, `${__N[i]}: read in ${__F[fn]}, not at its first value`, String(v).slice(0, 40));
}
function __r(i, v, fn) { const e = __wEp[i]; if (e !== __ep && e > 0) __leftOver(i, fn); return v; }
function __R(i, v, fn) {
  const e = __wEp[i]; if (e !== __ep && e > 0) __leftOver(i, fn);
  if (!__pause && __st.length > 0) { const f = __st[__st.length - 1], k = i * 4096 + fn; if (!f.w.has(i) && !f.r.has(k)) f.r.set(k, __snap(i)); }
  return v;
}
// A cell of the recovery's record: 18 fields, then the bars, the native answers, the repairs (recovery-family.ts, the layout).
const __cellOf = (k) => __C0 + (k < 18 ? k : k < 50 ? 18 : k < 1074 ? 19 : 20);
function __c(k, fn) {
  const v = _rm[k], i = __cellOf(k), f = __st[__st.length - 1];
  if (f !== undefined && !__pause && !(i === __C0 + 20 && k >= f.len) && !f.w.has(i)) { const q = i * 4096 + fn; if (!f.r.has(q)) f.r.set(q, k < 18 ? v : `${k}: ${v}`); }
  return v;
}
function __wc(k, v) { const f = __st[__st.length - 1]; if (f !== undefined && k < 18) f.w.add(__C0 + k); _rm[k] = v; return v; }
// The source as a run sees it: every character read, as a range of offsets.
let __sf = 0; const __see = (a, b) => { const f = __st[__st.length - 1]; if (f === undefined || __pause) return; const o = f.src.get(__sf); if (o === undefined) f.src.set(__sf, [a, b]); else { if (a < o[0]) o[0] = a; if (b > o[1]) o[1] = b; } };
const __SRC = {
  get length() { return _src.length; }, charCodeAt(i) { __see(i, i + 1); return _src.charCodeAt(i); }, codePointAt(i) { __see(i, i + 1); return _src.codePointAt(i); },
  slice(a, b) { __see(a, b ?? _src.length); return _src.slice(a, b); }, startsWith(x, i) { let k = 0; while (k < x.length && _src[i + k] === x[k]) k++; __see(i, i + Math.min(k + 1, x.length)); return k === x.length; },
  indexOf(x, i) { const k = _src.indexOf(x, i); __see(i ?? 0, k < 0 ? _src.length : k + x.length); return k; }, toString() { __see(0, _src.length); return _src; },
};
function __src(fn) { if (__st.length === 0) return _src; __sf = fn; return __SRC; }
function __W(i, v) { __wEp[i] = __ep; if (__st.length > 0) __st[__st.length - 1].w.add(i); return v; }
function __C(i) { __wEp[i] = __ep; if (__st.length > 0) __st[__st.length - 1].w.add(i); }
function __M(v, ...is) { for (const i of is) __C(i); return v; }
function __T(t, m, fn) { if (t !== null && t !== undefined && !__pause && __st.length > 0) { const k = __st[__st.length - 1].t, o = k.get(t); if (o === undefined) k.set(t, [m, fn]); else o[0] |= m; } return t; }
function __D(down) { if (down) { __depth++; const f = __st[__st.length - 1]; if (f !== undefined && __depth > f.max) f.max = __depth; } else __depth--; }
function __B(s, ...own) { __log.runs[s] = (__log.runs[s] ?? 0) + 1; __st.push({ s, r: new Map(), w: new Set(own.map((n) => __ID.get(n)).filter((i) => i !== undefined)), t: new Map(), src: new Map(), len: typeof _rm === 'undefined' ? 0 : _rm.length, at: pos, d: __depth, max: __depth, gen: toks }); }
function __into(f, r, t, need) {
  for (const [k, v] of r) if (!f.w.has((k / 4096) | 0) && !f.r.has(k)) f.r.set(k, v);
  for (const [k, v] of t) { const o = f.t.get(k); if (o === undefined) f.t.set(k, [v[0], v[1]]); else o[0] |= v[0]; }
  if (__depth + need > f.max) f.max = __depth + need;
}
function __E(s) {
  const f = __st.pop();
  if (f === undefined || f.s !== s) throw new Error(`recorder: ${s} ends, ${f?.s} is open`);
  __last = f; const p = __st[__st.length - 1];
  if (p !== undefined) { __into(p, f.r, f.t, f.max - f.d); for (const [g, [a, b]] of f.src) { __sf = g; __see(a, b); } for (const i of f.w) p.w.add(i); }
}
// The place of a token in the list: several can begin at one offset (zero-width ones).
const __index = (x) => { let a = 0, b = toks.length; while (a < b) { const m = (a + b) >> 1; if (toks[m].off < x.off) a = m + 1; else b = m; } for (let i = a; i < toks.length && toks[i].off === x.off; i++) if (toks[i] === x) return i; for (let i = a; i < toks.length && toks[i].off === x.off; i++) if (toks[i].kid === x.kid && toks[i].lid === x.lid && toks[i].end === x.end) return i; return -1; };
// The tokens an index over the list answered about.
function __range(a, b) { if (__st.length === 0 || __pause) return; const k = __st[__st.length - 1].t, fn = __F.indexOf('slashIn') < 0 ? 0 : __F.indexOf('slashIn'); for (let i = Math.max(0, a); i < b && i < toks.length; i++) { const o = k.get(toks[i]); if (o === undefined) k.set(toks[i], [2, fn]); else o[0] |= 2; } }
const __of = (s, k) => (s === 'rows' ? k !== null && typeof k === 'object' ? __rowsEnt.get(k) : undefined : __ent[s].get(k));
function __K(s, k, at, ext, lv) {
  const f = __last; if (f === null || f.s !== s) throw new Error(`recorder: ${s} keeps, ${f?.s} ended last`);
  __log.kept[s] = (__log.kept[s] ?? 0) + 1;
  const base = at < toks.length ? toks[at].off : _src.length, end = ext >= toks.length ? Infinity : toks[ext].off, need = f.max - f.d, t = [];
  for (const k of f.r.keys()) __note(__log.reads, `${s}\t${__N[(k / 4096) | 0]}\t${__F[k % 4096]}`, _src.slice(0, 60));
  for (const [g, [a, b]] of f.src) if (a < base || b > end) __note(__log.source, `${s}\t${__F[g]}\t${b > end ? 'behind the extent' : 'before the start'}`, `${_src.slice(0, 100)} @${base}..${end} read ${a}..${b}`);
  for (const [x, [m, fn]] of f.t) {
    if ((m & 7) === 0) continue;
    const q = __index(x), at0 = q >= 0 ? q < at : x.off < base, far = q >= 0 ? q >= ext : x.off >= end;
    if (at0) __note(__log.before, `${s}\t${__F[fn]}\t${m & 7}`, _src.slice(Math.max(0, base - 20), base + 12));
    else if (far) __note(__log.beyond, `${s}\t${__F[fn]}`, `${_src.slice(0, 80)} @${base} ext ${ext} read ${x.off}`);
    if (q >= 0) t.push([q - at, x.kid, x.lid, x.nl, m]);
  }
  if (lv >= 0 && lv < need && _deepAt < 0) __note(__log.levels, s, `${lv} levels kept, ${need} used: ${_src.slice(0, 60)}`);
  const e = { r: f.r, t, need, src: _src, at, deep: _deepAt >= 0, relexed: [...f.src.keys()].some((g) => /relexWin|kpLex|rxNone/.test(__F[g])) };
  if (e.relexed) __note(__log.relexed, `${s}\tkept`, _src.slice(0, 60));
  if (s === 'rows') { if (k !== null && typeof k === 'object') __rowsEnt.set(k, e); } else __ent[s].set(k, e);
}
function __S(s, k, at, part = 3) {
  if (part & 1) __log.served[s] = (__log.served[s] ?? 0) + 1;
  const e = __of(s, k);
  if (e === undefined) { __log.unknown[s] = (__log.unknown[s] ?? 0) + 1; return; }
  if (part & 1) {
  if (e.deep) __note(__log.refused, s, _src.slice(0, 80));
  if (e.src !== _src) { if (s !== 'rows') __note(__log.otherText, s, `${e.src.slice(0, 60)} | ${_src.slice(0, 60)}`); }
  if (e.relexed) __note(__log.relexed, `${s}\tserved, ${e.src === _src ? 'same text' : 'another text'}`, `${e.src.slice(0, 80)} | ${_src.slice(0, 80)}`);
  }
  __pause = true;
  const base = at < toks.length ? toks[at].off : _src.length, now = new Map();
  if (part & 1) for (const [k, v] of e.r) {
    const i = (k / 4096) | 0, w = i < __C0 ? __snap(i) : i < __C0 + 18 ? _rm[i - __C0] : v;
    // (the probe, and the frames entered at the entry's token, as the memo's key reads them: recovery-family.ts `probe`, `sd`)
    const j = i - __C0, was = j === 2 ? Math.max(0, v - e.at + 2) : j === 3 ? v === e.at : j === 4 ? (_rm[3] === at ? v : 0) : v, is = j === 2 ? Math.max(0, w - at + 2) : j === 3 ? w === at : j === 4 ? (_rm[3] === at ? w : 0) : w;
    if (!Object.is(was, is)) __note(__log.changed, `${s}\t${__N[i]}\t${__F[k % 4096]}`, `${String(v).slice(0, 30)} -> ${String(w).slice(0, 30)}: ${_src.slice(0, 80)}`);
    now.set(k, w);
  }
  if ((part & 1) && _deepAt < 0 && _bud + _room < e.need) __note(__log.short, s, `${e.need} used, ${_bud + _room} left: ${_src.slice(0, 80)}`);
  const t = new Map();
  if (part & 2) for (const [o, kid, lid, nl, m] of e.t) {
    const x = toks[at + o] ?? null;
    if (x === null || ((m & 1) && x.kid !== kid) || ((m & 2) && x.lid !== lid) || ((m & 4) && x.nl !== nl)) { __note(__log.tokens, `${s}\t${x === null ? 'gone' : (m & 4) && x.nl !== nl ? 'line break' : 'kind'}`, `${_src.slice(0, 80)} token ${at}+${o}`); continue; }
    t.set(x, [m, 0]);
  }
  if (s === 'picks') {
    const L = __log.pickLevels, row = __st.findLast((f) => f.s === 'rows'); L.hits++;
    // (the levels a row round this hit has handed out so far must cover what the entry's run used)
    if (row !== undefined) { L.inRow++; if (_deepAt < 0 && _bud < e.need) { L.short++; if (L.sample.length < 5) L.sample.push(`${e.need} used, ${_bud} left of the handed out: ${_src.slice(0, 80)}`); } }
  }
  if (__st.length > 0) __into(__st[__st.length - 1], now, t, e.need);
  __pause = false;
}
export function __call() { __ep++; __st.length = 0; __depth = 0; __last = null; __pause = false; __poison(); }
// What is left in the buffers a parse uses again is made unusable between two calls: a slot read before it is written shows as another result.
function __poison() { if (typeof _hs !== 'undefined') _hs.fill('left over'); if (typeof _sp !== 'undefined') _sp.fill(0x5a5a5a5); if (typeof _sIv !== 'undefined') _sIv.fill(0x5a5a5a5); if (typeof _rbm !== 'undefined') _rbm.fill(0x5a5a5a5); if (typeof _mm !== 'undefined') _mm.fill(0x5a5a5a5);
  if (typeof _bm !== 'undefined') { const set = new Set(_bmLog); _bm.forEach((v, i) => { if (v !== 0 && !set.has(i)) throw new Error(`recorder: bracket cell ${i} is set and not in the log`); }); } }
