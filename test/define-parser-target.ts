// Gate: the shared algorithm core is target-language-agnostic and the portable targets register
// themselves independently.
//
//   1. core modules (algo-ir / relex-family / lex-family / define-parser-target) import no target module, name no
//      target, keep no host switch, and none of their string literals carries punctuation —
//      every operator, delimiter, comment marker and keyword comes from a target's Lowering
//      (point 4 prints the families through a non-C lowering);
//   2. exactly one `defineParserTarget(...)` call per target module (target-ts / target-go /
//      target-rust), each with its own `Lowering`; no target module imports another target
//      module, an algorithm family, or the IR printer — families arrive via `shared`;
//   3. the registry holds exactly those three targets, each the module's exported target,
//      refuses a second registration under the same name, and a target without a Lowering
//      cannot be handed shared algorithms;
//   4. a test-only S-expression target prints the lex-scan / relex / reuse / recovery families with
//      no C-family surface, and every IR construct comes out as its own printed form.
//
//   node test/define-parser-target.ts
import { readFileSync, readdirSync } from 'node:fs';
import { posix, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QUICK } from './check-targets.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { goTarget } from '../src/targets/target-go.ts';
import { rustTarget } from '../src/targets/target-rust.ts';
import { defineParserTarget, registeredTargets } from '../src/targets/define-parser-target.ts';
import { buildArenaIdPlan, buildLexIdPlan, hasAdjacentSteps, hasBoundedArms, hasCappedSeq, hasPrefixCaps, hasOperandsAt, endsLoops, hasFollowSteps, hasNudCuts, hasEntrySites, hasRebind, hasSites, hasUnaryNud, portableIR, recoveryTables, tplCookedKids } from '../src/ir/parser-ir.ts';
import { planShape } from '../src/shape/shape-plan.ts';
import namedcalcShape from './fixtures/shape-namedcalc.ts';
import { estreeExprShape } from './fixtures/shape-v2-estree-expr.ts';
import { rejectFn } from '../src/ir/reject-family.ts';
import { relexFamily, relexFamilyFns, relexMode } from '../src/ir/relex-family.ts';
import { lexScanFamily } from '../src/ir/lex-family.ts';
import { siteFamilyFns } from '../src/ir/reuse-family.ts';
import { diagLabels, mkIdsOf, recoveryFamilyFns } from '../src/ir/recovery-family.ts';
import { ATOM, type BinOp, type Expr, type Fn, type Lowering, type Stmt, UNPACK_INTS, packInts, printFns } from '../src/ir/algo-ir.ts';

let failures = 0;
const fail = (msg: string) => { failures++; console.log(`  ✗ ${msg}`); };

// every src/**/*.ts by its base name (the layer directories do not change a file's name)
const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url));
const SRC_FILES = (readdirSync(SRC_DIR, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => f.split(sep).join('/'));
const srcPath = (f: string) => { const p = SRC_FILES.find((x) => x === f || x.endsWith('/' + f)); if (!p) throw new Error(`no src file ${f}`); return p; };
const src = (f: string) => readFileSync(SRC_DIR + srcPath(f), 'utf8');

// ── 0. the layer rule: src/ is laid out by layer, and a layer imports only the layers below it ──
// grammar: nothing outside itself; interpreter, ir: grammar and themselves; shape: also interpreter and ir;
// targets: also shape; editor: grammar, interpreter and itself; the entry points at the top (api, emit,
// shape, cli) may import anything.
const LAYER_MAY_IMPORT: Record<string, string[]> = {
  grammar: ['grammar'],
  interpreter: ['grammar', 'interpreter'],
  ir: ['grammar', 'ir'],
  shape: ['grammar', 'interpreter', 'ir', 'shape'],
  targets: ['grammar', 'interpreter', 'ir', 'shape', 'targets'],
  editor: ['grammar', 'interpreter', 'editor'],
};
const layerOf = (p: string) => (p.includes('/') ? p.split('/')[0]! : '.');
for (const f of SRC_FILES) {
  const layer = layerOf(f);
  const may = LAYER_MAY_IMPORT[layer];
  if (layer !== '.' && !may) { fail(`src/${f}: a directory that is not a layer (${layer})`); continue; }
  if (!may) continue;
  const text = readFileSync(SRC_DIR + f, 'utf8');
  // every form that names a module: `from '…'`, a bare `import '…'`, `import('…')`; either quote
  for (const m of text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"](\.[^'"]*)['"]/g)) {
    const target = posix.normalize(posix.join(posix.dirname(f), m[1]!));
    if (!may.includes(layerOf(target))) fail(`layer rule: src/${f} -> ${m[1]} (${layer} may not import ${layerOf(target)})`);
  }
}


const CORE = ['algo-ir.ts', 'relex-family.ts', 'lex-family.ts', 'reuse-family.ts', 'define-parser-target.ts'];
const TARGETS = [
  { file: 'target-ts.ts', target: tsTarget, name: 'typescript' },
  { file: 'target-go.ts', target: goTarget, name: 'go' },
  { file: 'target-rust.ts', target: rustTarget, name: 'rust' },
];

const code = (s: string) => s.split('\n').filter((l) => !/^\s*\/\//.test(l)).map((l) => l.replace(/\s\/\/ .*$/, '')).join('\n');
const imports = (s: string) => [...s.matchAll(/^import [^;]*? from '([^']+)'/gms)].map((m) => m[1]);
// String literals with interpolations removed; import paths and error messages skipped.
const literals = (s: string) => [...s.matchAll(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g)]
  .map((m) => { let l = m[0]; while (/\$\{[^{}]*\}/.test(l)) l = l.replace(/\$\{[^{}]*\}/g, ''); return l; })
  .filter((l) => !/^.\.{1,2}\//.test(l) && !/^.(algo-ir|defineParserTarget|relex-family|lex-family):/.test(l));

const TARGET_NAMES = /\b(ts|go|rust|typescript|golang|TS|Go|Rust|TypeScript|Golang)\b/;
const HOST_SWITCH = /\b(host|Host|HOSTS)\b/;
const PUNCT = /[^\w\s]/;
// Line separators, and the parsed language's own `(` and `)` token texts (grammar data), are not target syntax.
const NOT_SYNTAX = new Set(["'\\n'", "'('", "')'"]);
// Doc and comment prose (the lowering decides how comments are written) is not syntax.
const isProse = (body: string) => (body.match(/[A-Za-z]{2,}/g) ?? []).length >= 4;

for (const f of CORE) {
  const s = code(src(f));
  for (const i of imports(s)) if (/target-/.test(i)) fail(`${f}: core imports target module ${i}`);
  if (HOST_SWITCH.test(s)) fail(`${f}: core mentions a host switch (${s.match(HOST_SWITCH)![0]})`);
  for (const l of literals(s)) {
    if (TARGET_NAMES.test(l)) fail(`${f}: literal names a target: ${l.slice(0, 80)}`);
    const body = l.slice(1, -1);
    if (!NOT_SYNTAX.has(l) && !isProse(body) && PUNCT.test(body)) fail(`${f}: literal carries surface syntax (${body.match(PUNCT)![0]}): ${l.slice(0, 80)}`);
  }
}

const defineCalls = new Map<string, number>();
for (const f of ['emit.ts', 'parser-ir.ts', ...CORE, ...TARGETS.map((t) => t.file)]) {
  const n = (code(src(f)).match(/(?<!function )\bdefineParserTarget\(/g) ?? []).length;
  if (n) defineCalls.set(f, n);
}
for (const t of TARGETS) {
  const s = code(src(t.file));
  if (defineCalls.get(t.file) !== 1) fail(`${t.file}: ${defineCalls.get(t.file) ?? 0} defineParserTarget calls, want 1`);
  // (a lowering per receiver, `xLoweringFor = (…): Lowering => ({`, counts: Go spells a method's receiver per engine form)
  if (!/^const \w+Lowering(?:: Lowering = \{|For = \([^)]*\): Lowering => \(\{)/m.test(s)) fail(`${t.file}: defines no Lowering of its own`);
  for (const i of imports(s)) {
    if (/\/target-/.test(i)) fail(`${t.file}: imports another target module ${i}`);
    if (/(relex|lex|reuse)-family/.test(i)) fail(`${t.file}: imports an algorithm family directly (${i}); use shared`);
  }
  if (/\b(printFns|emitRelexFamily|emitLexScan|lexScanFamily)\b/.test(s)) fail(`${t.file}: prints shared algorithms itself; use shared`);
}
for (const [f] of defineCalls) if (!TARGETS.some((t) => t.file === f)) fail(`${f}: defineParserTarget called outside a target module`);

const reg = registeredTargets();
const names = reg.map((t) => t.name).sort();
if (names.join() !== 'go,rust,typescript') fail(`registry holds [${names}], want [go, rust, typescript]`);
for (const t of TARGETS) {
  const r = reg.find((x) => x.name === t.name);
  if (r !== t.target) fail(`${t.name}: registered target is not ${t.file}'s export`);
}
if (new Set(reg.map((t) => t.lowering)).size !== reg.length) fail('targets share a Lowering object');
try {
  defineParserTarget({ name: 'go', ext: 'go', lowering: goTarget.lowering, emitParser: () => '' });
  fail('a second defineParserTarget("go") was accepted');
} catch { /* expected */ }
const bare = defineParserTarget({ name: 'no-lowering-probe', ext: 'txt', emitParser: (_g, shared) => shared.relexFamily({} as never) });
try {
  bare.emitParser({} as never);
  fail('a target without a Lowering was handed shared algorithms');
} catch (e) {
  if (!/supplies no Lowering/.test((e as Error).message)) fail(`unexpected error for a target without a Lowering: ${(e as Error).message}`);
}

// ── 4. the core carries no surface syntax, shown by printing it (formerly syntax-agnostic) ──
// A test-only target registered with `defineParserTarget` (after the registry checks above, which it
// would otherwise join) prints the lex-scan and relex families — with the reuse and recovery
// families — as S-expressions: prefix operators, no braces, semicolons, brackets, infix or C
// comments, for every lexer mode; the printed forms are counted against the IR: every statement,
// operator, index and negation the IR holds reaches the lowering and comes out as its own form.
// Not a supported language; a proof that all syntax lives in the lowering.
const OP: Record<BinOp, string> = { add: '+', sub: '-', shr: 'shr', shl: 'shl', band: 'bit-and', bor: 'bit-or', lt: '<', ult: 'u<', le: '<=', gt: '>', ge: '>=', eq: '=', ne: '/=', and: 'and', or: 'or' };
const form = (...xs: string[]) => `(${xs.join(' ')})`;
const nest = (lines: string[]) => lines.map((l) => '  ' + l);
const kebab = (s: string) => s.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
const at = (c: string) => ({ c, prec: ATOM });

const sexpr: Lowering = {
  units: 'utf8',  // what the lowering got by omission (text-units.ts reads anything but 'utf16' as utf8)
  ident: kebab,
  num: { int: 'int', lid: 'lid', depth: 'int', pos: 'int', idx: 'int', byte: 'int' },
  engine: (f, parse) => form('state', parse ? 'parse' : 'engine', f),
  type: (t) => t,
  cast: (_cx, r, nat) => ({ ...r, c: form('as', nat, r.c), nat, prec: ATOM }),
  owns: false,
  charSet: (name, rs) => form('define-char-set', name, ...rs.map(([lo, hi]) => form(String(lo), String(hi)))),
  runEndFn: form('define-runtime', 'run-end'),
  findFn: form('define-runtime', 'find'),
  findAnyFn: (stops) => form('define-runtime', 'find-any', ...stops.map(String)),
  expr: {
    literal: (v) => at(typeof v === 'string' ? JSON.stringify(v) : typeof v === 'boolean' ? (v ? '#t' : '#f') : String(v)),
    not: (r) => at(form('not', r.c)),
    bin: (op, a, b) => at(form(OP[op], a.c, b.c)),
    call: (name, args, method) => (method ? form('send', 'engine', name, ...args) : form(name, ...args)),
    len: (cx, l) => cx.atom(form('length', l.c), 'int', 'int'),
    own: (_cx, r) => r,
    code: (cx, s, i) => cx.atom(form('char-code', s.c, i.c), 'int', 'int'),
    hasAt: (cx, s, i, lit) => cx.atom(form('starts-at?', s.c, i.c, JSON.stringify(lit)), 'bool', 'bool'),
    inSet: (cx, set, c) => cx.atom(form('in-set?', set, c.c), 'bool', 'bool'),
    runEnd: (cx, set, s, i) => cx.atom(form('run-end', set, s.c, i.c), 'int', 'int'),
    find: (cx, s, i, lit) => cx.atom(form('find', s.c, i.c, JSON.stringify(lit)), 'int', 'int'),
    findAny: (cx, s, i, stops) => cx.atom(form('find-any', s.c, i.c, form('stops', ...stops.map(String))), 'int', 'int'),
    cat: (cx, parts) => cx.atom(form('string-append', ...parts.map((r) => r.c)), 'str', 'str'),
    tab: (cx, name, i) => cx.atom(form('table-ref', name, i.c), 'int', 'int'),
  },
  intTable: (name, packed) => form('define-table', name, JSON.stringify(packed)),
  stmt: {
    comment: (text) => [`;; ${text}`],
    let: (_cx, s) => [form('define', s.id, s.r.c)],
    set: (id, val) => [form('set!', id, val)],
    if: (s) => (s.else
      ? [`(if ${s.c}`, ...nest(['(begin', ...nest(s.then), ')', '(begin', ...nest(s.else), ')']), ')']
      : [`(when ${s.c}`, ...nest(s.then), ')']),
    while: (c, body) => [`(while ${c}`, ...nest(body), ')'],
    break: () => ['(break)'],
    run: (call) => call,
    return: (vals) => [form('return', ...vals)],
    fn: (f) => [
      ...f.doc.map((l) => `;; ${l}`),
      `(${f.method ? 'defmethod' : 'defn'} ${f.name} (${f.params.map((p) => form(p.name, p.type)).join(' ')}) (returns ${f.rets.join(' ')})`,
      ...nest(f.body),
      ')',
    ].join('\n'),
  },
  relex: {
    index: 'int',
    expr: {
      index: (l, i) => at(form('nth', l.c, i.c)),
      metaInt: (cx, m, f) => cx.atom(form(`meta-${f}`, m.c), 'int', 'int'),
      metaFlag: (cx, m, f) => cx.atom(form(`meta-${f}?`, m.c), 'bool', 'bool'),
      tokInt: (cx, t, f) => cx.atom(form(`tok-${f}`, t.c), 'int', f === 'lid' ? 'lid' : 'int'),
      tokNl: (cx, t) => cx.atom(form('tok-nl?', t.c), 'bool', 'bool'),
      editInt: (cx, e, f) => cx.atom(form(`edit-${f}`, e.c), 'int', 'int'),
      editText: (cx, e) => cx.atom(form('edit-text', e.c), 'str', 'str'),
      tokText: (cx, s, t) => cx.atom(form('tok-text', s.c, t.c), 'str', 'str'),
      substr: (cx, s, a, b) => cx.atom(form('substring', s.c, a.c, b.c), 'str', 'str'),
      lidOf: (cx, s) => cx.atom(form('lid-of', s.c), 'lid', 'lid'),
      mkMeta: (cx, fs) => cx.atom(form('make-meta', ...fs.map(([f, r]) => `#:${f} ${r.c}`)), 'meta', 'meta'),
      shiftTok: (cx, t, d) => cx.atom(form('shift-tok', t.c, d.c), 'tok', 'tok'),
      retok: (cx, t, e, k) => cx.atom(form('retok', t.c, e.c, k.c), 'tok', 'tok'),
      metaEq: (cx, a, b) => cx.atom(form('meta=?', a.c, b.c), 'bool', 'bool'),
      tokEq: (cx, a, b) => cx.atom(form('tok=?', a.c, b.c), 'bool', 'bool'),
      splice: (cx, s, a, b, ins) => cx.atom(form('string-splice', s.c, a.c, b.c, ins.c), 'str', 'str'),
      newList: (cx, ty, cap) => cx.atom(form('make-list', ...(cap ? ['#:capacity', cap.c] : [])), ty, ty, { owned: true }),
      falses: (cx, n) => cx.atom(form('make-flags', n.c), 'bools', 'bools', { owned: true }),
      noLog: () => { throw new Error('no log'); },
      zeros: (cx, n) => cx.atom(form('make-zeros', n.c), 'ints', 'ints', { owned: true }),
    },
    stmt: {
      setAt: (id, i, val) => [form('set-nth!', id, i, val)],
      push: (_cx, l, rs) => [form('push!', l, ...rs.map((r) => r.c))],
      truncate: (_cx, l, r) => [form('truncate!', l, r.c)],
      spliceIn: (_cx, l, _ty, a, b, from, n) => [form('splice!', l, a.c, b.c, from.c, n.c)],
      shiftFrom: (_cx, l, from, d) => [form('shift-from!', l, from.c, d.c)],
      carryAt: (_cx, l, i, d, f) => [form('carry-nth!', l, i.c, d.c, f.c)],
      for: (_cx, v, from, to, body) => [`(for (${v} ${from.c} ${to.c})`, ...nest(body), ')'],
      forEach: (v, l, body) => [`(for-each (${v} ${l})`, ...nest(body), ')'],
      destructure: (_cx, s) => [form(s.declare ? 'define-values' : 'set-values!', form(...s.ids), s.call)],
      lexStep: (_cx, s) => [form(s.total ? 'lex-step-total!' : 'lex-step!', s.text.c, s.pos, ...s.state, s.out, s.err)],
      lexAll: (_cx, s) => [form(s.total ? 'lex-all-total!' : 'lex-all!', s.text.c, s.out, s.err)],
    },
  },
  record: {
    field: (cx, r, _rec, f, ty) => cx.atom(form('field', r.c, kebab(f)), ty === 'bool' ? 'bool' : 'int', 'int'),
    setField: (id, f, val) => [form('set-field!', id, kebab(f), val)],
    make: (cx, rec, fs) => cx.atom(form('make-record', kebab(rec), ...fs.map(([f, v]) => `#:${kebab(f)} ${v}`)), `rec_${rec}`, `rec_${rec}`, { owned: true }),
    refType: (rec) => form('ref', kebab(rec)),
    refArg: (r) => r.c,
    extend: (_cx, l, from) => [form('extend!', l, from.c)],
    none: (cx, rec) => cx.atom(form('none', kebab(rec)), `opt_${rec}`, `opt_${rec}`),
    some: (cx, rec, r) => cx.atom(form('some', r.c), `opt_${rec}`, `opt_${rec}`),
    isSome: (_cx, r) => at(form('some?', r.c)),
    unwrap: (cx, rec, r) => cx.atom(form('unwrap', r.c), `rec_${rec}`, `rec_${rec}`),
  },
  shape: {
    vConst: (cx, val) => cx.atom(form('val', val === null ? 'null' : typeof val === 'boolean' ? (val ? '#t' : '#f') : JSON.stringify(val)), 'val_any', 'val_any'),
    vAbsent: (cx) => cx.atom(form('absent'), 'val_any', 'val_any'),
    vText: (cx, r) => cx.atom(form('val-text', r.c), 'val_any', 'val_any'),
    mkNode: (cx, kind, fs, a, b) => cx.atom(form('make-node', kind.c, a.c, b.c, ...fs.map(([n, r]) => form('node-field', JSON.stringify(n), r.c))), 'val_any', 'val_any'),
    mkRecord: (cx, fs) => cx.atom(form('make-value-record', ...fs.map(([n, r]) => form('node-field', JSON.stringify(n), r.c))), 'val_any', 'val_any'),
    vIsKind: (_cx, e, kind) => at(form('kind-is?', e.c, JSON.stringify(kind))),
    vField: (cx, e, f) => cx.atom(form('node-ref', e.c, JSON.stringify(f)), 'val_any', 'val_any'),
    vWith: (cx, e, fs, a, b) => cx.atom(form('node-with', e.c, a.c, b.c, ...fs.map(([n, r]) => form('node-field', JSON.stringify(n), r.c))), 'val_any', 'val_any'),
    vList: (cx, l) => cx.atom(form('list-value', l.c), 'val_any', 'val_any'),
    vNewList: (cx) => cx.atom(form('make-value-list'), 'vals_any', 'vals_any', { owned: true }),
    vPush: (_cx, l, r) => [form('value-push!', l, r.c)],
    vListOn: (cx, base, l) => cx.atom(form('list-append', base.c, l.c), 'val_any', 'val_any'),
    vItems: (cx, r) => cx.atom(form('list-items', r.c), 'vals_any', 'vals_any'),
    vIs: (_cx, r, val) => at(form('value-is?', r.c, val === null ? 'null' : typeof val === 'boolean' ? (val ? '#t' : '#f') : JSON.stringify(val))),
    vPresent: (_cx, r) => at(form('present?', r.c)),
    vNeed: (cx, r) => cx.atom(form('need', r.c), 'val_any', 'val_any'),
    vMissing: (cx, where, why) => cx.atom(form('missing', JSON.stringify(where), JSON.stringify(why)), 'val_any', 'val_any'),
    switch: (_cx, on, cases, dflt) => [`(case-of ${on.c}`, ...nest(cases.flatMap((c) => [`(when-is ${JSON.stringify(c.v)}`, ...nest(c.body), ')'])), '(otherwise', ...nest(dflt), ')', ')'],
  },
};

// The IR of each fixture is built once (portableIR is a pure function of the grammar): the checks
// below and the probe target's printing read the same one.
const irs = new Map<object, ReturnType<typeof portableIR>>();
const irOf = (g: Parameters<typeof portableIR>[0]) => { let ir = irs.get(g); if (!ir) irs.set(g, (ir = portableIR(g))); return ir; };

const target = defineParserTarget({
  name: 'sexpr-syntax-probe',
  ext: 'scm',
  lowering: sexpr,
  emitParser: (grammar, shared) => { const ir = irOf(grammar); return shared.lexScan(ir) + '\n' + shared.relexFamily(ir) + '\n' + (hasSites(ir) || hasEntrySites(ir) ? shared.siteFamily(ir) : '') + '\n' + shared.recoveryFamily(ir); },
});

// IR census: what the printed forms must account for.
const HEAD: Partial<Record<Stmt['k'], string[]>> = {
  let: ['define'], set: ['set!'], setAt: ['set-nth!'], push: ['push!'], truncate: ['truncate!'], setEng: ['set!'], if: ['if', 'when'], while: ['while'], for: ['for'],
  forEach: ['for-each'], break: ['break'], return: ['return'], letCall: ['define-values'], setCall: ['set-values!'],
  lexStep: ['lex-step!'], lexAll: ['lex-all!'], extend: ['extend!'], setField: ['set-field!'], vPush: ['value-push!'],
  spliceIn: ['splice!'], shiftFrom: ['shift-from!'], carryAt: ['carry-nth!'],
};
function census(fns: Fn[]): Map<string, number> {
  const sigs = new Map(fns.map((f) => [f.name, f]));
  const n = new Map<string, number>();
  const bump = (k: string) => n.set(k, (n.get(k) ?? 0) + 1);
  const ex = (e: Expr): void => {
    if (e.k === 'bin') bump(OP[e.op]);
    if (e.k === 'not') bump('not');
    if (e.k === 'at') bump('nth');
    if (e.k === 'field') bump('field');
    if (e.k === 'mkRec') { bump('make-record'); Object.values(e.fields).forEach(ex); }
    if (e.k === 'none') bump('none');
    if (e.k === 'some') bump('some');
    if (e.k === 'isSome') bump('some?');
    if (e.k === 'eng') bump('state');
    if (e.k === 'code') bump('char-code');
    if (e.k === 'hasAt') bump('starts-at?');
    if (e.k === 'inSet') bump('in-set?');
    if (e.k === 'runEnd') bump('run-end');
    if (e.k === 'find') bump('find');
    if (e.k === 'findAny') { bump('find-any'); bump('stops'); }
    if (e.k === 'cat') bump('string-append');
    if (e.k === 'tab') bump('table-ref');
    if (e.k === 'call' && sigs.get(e.fn)?.method) bump('send');
    // Shape values (algo-ir's own section): each its form; a node's / record's fields one each.
    const SHAPE_HEAD: Partial<Record<Expr['k'], string>> = { vConst: 'val', vAbsent: 'absent', vText: 'val-text', mkNode: 'make-node', mkRecord: 'make-value-record', vList: 'list-value', vNewList: 'make-value-list', vListOn: 'list-append', vItems: 'list-items', vIs: 'value-is?', vPresent: 'present?', vNeed: 'need', vMissing: 'missing' };
    if (SHAPE_HEAD[e.k]) bump(SHAPE_HEAD[e.k]!);
    if (e.k === 'mkNode' || e.k === 'mkRecord') for (const f of e.fields) { bump('node-field'); ex(f.e); }
    for (const v of Object.values(e)) {
      if (Array.isArray(v)) v.forEach((y) => y && typeof y === 'object' && 'k' in y && ex(y as Expr));
      else if (v && typeof v === 'object' && 'k' in v) ex(v as Expr);
    }
  };
  const st = (s: Stmt): void => {
    if (s.k === 'switch') { bump('case-of'); ex(s.on); for (const c of s.cases) { bump('when-is'); c.body.forEach(st); } bump('otherwise'); s.else.forEach(st); return; }
    if (s.k === 'setEng' || ((s.k === 'setAt' || s.k === 'push' || s.k === 'truncate') && s.eng)) bump('state');
    if (s.k !== 'run') bump(s.k === 'comment' ? ';;' : HEAD[s.k]!.join('|'));
    for (const [key, v] of Object.entries(s)) {
      if (key === 'then' || key === 'else' || key === 'body') (v as Stmt[] | undefined)?.forEach(st);
      else if (Array.isArray(v)) v.forEach((y) => y && typeof y === 'object' && ex(y as Expr));
      else if (v && typeof v === 'object' && 'k' in v) ex(v as Expr);
    }
  };
  for (const f of fns) {
    if (f.extern) continue;   // a signature only: the target prints it (printFns skips it)
    bump(f.method ? 'defmethod' : 'defn');
    if (f.doc !== '') for (let i = 0; i < f.doc.split('\n').length; i++) bump(';;');
    f.body.forEach(st);
  }
  return n;
}

// Reader: balanced forms with string literals; collects each form's head.
function read(src: string): Map<string, number> {
  const heads = new Map<string, number>();
  const code = src.split('\n').map((l) => (/^\s*;;/.test(l) ? '' : l)).join('\n');
  let depth = 0, i = 0, expectHead = false;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '"') { i++; while (code[i] !== '"') i += code[i] === '\\' ? 2 : 1; i++; expectHead = false; continue; }
    if (ch === '(') { depth++; i++; expectHead = true; continue; }
    if (ch === ')') { if (--depth < 0) throw new Error('unbalanced )'); i++; expectHead = false; continue; }
    if (/\s/.test(ch)) { i++; continue; }
    let j = i;
    while (j < code.length && !/[\s()"]/.test(code[j])) j++;
    const tok = code.slice(i, j);
    if (expectHead) heads.set(tok, (heads.get(tok) ?? 0) + 1);
    else if (Object.values(OP).includes(tok) || tok === 'not' || tok === 'nth') throw new Error(`operator ${tok} outside head position`);
    expectHead = false;
    i = j;
  }
  if (depth !== 0) throw new Error(`unbalanced: depth ${depth}`);
  heads.set(';;', src.split('\n').filter((l) => /^\s*;;/.test(l)).length);
  return heads;
}

// `!` ends Lisp mutator names (`set!`); only a prefix `!` is C negation.
const C_SURFACE = /[{};[\],]|&&|\|\||==|!=|(?<![\w?-])!|\/\/|:=|->|\.\w/;
// The quick tier's sample (CHECK_QUICK=1) leaves out the one real grammar (most of the gate's time):
// the fixtures still reach the regex context, templates and env specs; what only a real grammar's IR
// holds is printed in `--changed` and CI.
const FIXTURES = ['./fixtures/calc.ts', './fixtures/envspec.ts', './fixtures/regexjs.ts', './fixtures/templatejs.ts', ...(QUICK ? [] : ['../javascript.ts']), './fixtures/envtpl.ts'];

for (const path of FIXTURES) {
  const grammar = (await import(path)).default;
  const ir = irOf(grammar);
  const lex = lexScanFamily(ir);
  const ids = buildLexIdPlan(ir);
  const ar = buildArenaIdPlan(ir, ids);
  const rt = recoveryTables(ir, ids, ar);
  const fns = [...lex.fns, ...relexFamilyFns(relexMode(ir)), rejectFn(ir.slash !== undefined, ir.guards !== undefined), ...(hasSites(ir) || hasEntrySites(ir) ? siteFamilyFns(ir, false) : []), ...recoveryFamilyFns(hasRebind(ir), ids, hasCappedSeq(ir), diagLabels(ir, ids, ar), hasUnaryNud(ir), mkIdsOf(ir, ids), rt.whole, rt.emptyEntry, rt.stateKinds, ir.indent !== undefined, rt.picks, false, false, tplCookedKids(ir, ids), hasAdjacentSteps(ir), rt.shares, hasFollowSteps(ir), hasBoundedArms(ir), ir.failMemo.n > 0, hasNudCuts(ir), hasPrefixCaps(ir), hasOperandsAt(ir), ir.goalWhen === true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, endsLoops(ir)).filter((f) => f.name !== 'rbBracket'), UNPACK_INTS];
  const out = target.emitParser(grammar);
  const code = out.split('\n').filter((l) => !/^\s*;;/.test(l)).join('\n').replace(/"(?:[^"\\]|\\.)*"/g, '""');
  const bad = code.match(C_SURFACE);
  if (bad) fail(`${path}: C-family surface ${JSON.stringify(bad[0])} in printed S-expressions`);
  let heads: Map<string, number>;
  try { heads = read(out); } catch (e) { fail(`${path}: ${(e as Error).message}`); continue; }
  const want = census(fns);
  want.set('define-char-set', lex.sets.length + relexFamily(relexMode(ir)).sets.length);
  want.set('define-table', 1);
  want.set('define-runtime', (want.has('run-end') ? 1 : 0) + (want.has('find') ? 1 : 0) + lex.stopSets.length);
  for (const [k, n] of want) {
    const got = k.split('|').reduce((s, h) => s + (heads.get(h) ?? 0), 0);
    if (got !== n) fail(`${path}: ${k} printed ${got}×, IR holds ${n}`);
  }
  if (!lex.fns.length) fail(`${path}: no token scanners printed`);
  console.log(`  ${path}: ${fns.length} functions, ${[...want.values()].reduce((a, b) => a + b, 0)} IR constructs ≡ printed forms`);
}

// Int tables and engine methods (algo-ir `tab`, `ints`, Fn.method): a method reading a packed table
// into an int stack, calling an extern method and the shared decoder's printed form.
{
  const v = (name: string): Expr => ({ k: 'var', name });
  const ext: Fn = { name: 'enginePos', doc: '', params: [], ret: ['int'], body: [], extern: true, method: true };
  const probe: Fn = { name: 'tableProbe', doc: '', params: [{ name: 'i', ty: 'int' }], ret: ['ints'], method: true, body: [
    { k: 'let', name: 'out', ty: 'ints', init: { k: 'newList', ty: 'ints' } },
    { k: 'push', list: 'out', e: { k: 'bin', op: 'add', a: { k: 'tab', t: 'probe', i: v('i') }, b: { k: 'call', fn: 'enginePos', args: [] } } },
    { k: 'return', es: [v('out')] },
  ] };
  const data = [-1, 0, 31, 32, 1023, 1024, 70000];
  const out = printFns(sexpr, [probe, ext], [], [], [{ name: 'probe', data }]);
  const heads = read(out);
  const want = census([probe, ext, UNPACK_INTS]);
  want.set('define-table', 1);
  for (const [k, n] of want) { const got = k.split('|').reduce((s, h) => s + (heads.get(h) ?? 0), 0); if (got !== n) fail(`int table probe: ${k} printed ${got}×, IR holds ${n}`); }
  // The packing round-trips through the decoder's arithmetic.
  const s = packInts(data), dec: number[] = [];
  for (let i = 0, val = 0, sh = 0; i < s.length; i++) { const d = s.charCodeAt(i); if (d >= 93) { val += (d - 93) << sh; sh += 5; } else { dec.push(val + ((d - 35) << sh) - 1); val = 0; sh = 0; } }
  if (dec.join() !== data.join()) fail(`packInts: ${data} decodes as ${dec}`);
  console.log(`  int table probe: ${[...want.values()].reduce((a, b) => a + b, 0)} IR constructs ≡ printed forms`);
}

// A shape's construct plans (src/shape/shape-plan.ts, algo-ir's shape-value section): the namedcalc
// shape and the S1-supported part of the ESTree expression shape, every construct printed once.
for (const [path, shape] of [['./fixtures/shape-namedcalc.ts', namedcalcShape], ['./fixtures/shape-v2-estree-expr.ts', estreeExprShape]] as const) {
  const plan = planShape(shape, portableIR(shape.source));
  const out = printFns(sexpr, plan.fns);
  const code = out.split('\n').filter((l) => !/^\s*;;/.test(l)).join('\n').replace(/"(?:[^"\\]|\\.)*"/g, '""');
  const bad = code.match(C_SURFACE);
  if (bad) fail(`${path} plans: C-family surface ${JSON.stringify(bad[0])} in printed S-expressions`);
  const heads = read(out);
  const want = census(plan.fns);
  for (const [k, n] of want) { const got = k.split('|').reduce((s, h) => s + (heads.get(h) ?? 0), 0); if (got !== n) fail(`${path} plans: ${k} printed ${got}×, IR holds ${n}`); }
  for (const k of ['make-node', 'case-of', 'need']) if (!want.has(k)) fail(`${path} plans: no ${k}: the probe does not reach the shape constructs`);
  console.log(`  ${path} construct plans: ${plan.fns.length} functions, ${[...want.values()].reduce((a, b) => a + b, 0)} IR constructs ≡ printed forms`);
  // Go has no Lowering.shape: it refuses a shape loudly, never guesses a spelling. Rust prints the
  // typed form (src/targets/rust-shape.ts) and refuses what that form does not build yet (the
  // ESTree shape's inherited attributes).
  for (const t of [goTarget, rustTarget]) {
    let msg = '';
    try { t.emitParser(shape.source, { shape }); } catch (e) { msg = (e as Error).message; }
    const want = t === goTarget ? /prints no shape values/ : path.includes('estree') ? /the typed target/ : null;
    if (want ? !want.test(msg) : msg !== '') fail(`${t.name} with ${path}: expected ${want ? 'a refusal' : 'an emission'}, got ${msg ? JSON.stringify(msg.slice(0, 80)) : 'an emission'}`);
  }
}

// A name of the IR that is a keyword of a target's language (a local, parameter or function named `fn`,
// `type`, `new`) is printed as an identifier that language takes, at its definition and every use:
// one function per target (`ident` of its Lowering) makes the identifier. The keyword lists are the
// languages' own (the Rust reference's strict and reserved words, the Go specification's, ECMAScript's
// reserved words and strict-mode ones), written here apart from the targets' sets.
{
  const words = (s: string) => s.split(' ');
  const KW: Record<string, string[]> = {
    typescript: words('arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield'),
    go: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var'),
    rust: words('as break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self static struct super trait true type unsafe use where while async await dyn abstract become box do final macro override priv typeof unsized virtual yield try gen'),
  };
  const NOT_RAW = new Set(['self', 'crate', 'super']);  // (`Self` is not tested: a Rust identifier of the IR is snake_cased first, so it is never `Self`)
  const legal = (lang: string, id: string, kw: string): boolean =>
    lang === 'rust' ? (id.startsWith('r#') ? id.slice(2) === kw && !NOT_RAW.has(kw) : !KW.rust!.includes(id) && id.startsWith(kw)) : !KW[lang]!.includes(id) && id.startsWith(kw);
  for (const t of TARGETS) {
    const kws = KW[t.name]!;
    let bad = 0;
    for (const kw of kws) {
      const id = t.target.lowering!.ident(kw);
      if (!legal(t.name, id, kw)) { fail(`${t.name}: the IR name ${JSON.stringify(kw)} prints as ${JSON.stringify(id)}, which the language does not take as an identifier`); bad++; }
    }
    // a function, its parameter and a local named after keywords: the printed definition and call use the same identifier
    const [fnKw, paramKw, localKw] = [kws[0]!, kws[1]!, kws[2]!];
    const probe: Fn = { name: fnKw, doc: '', params: [{ name: paramKw, ty: 'int' }], ret: ['int'], body: [
      { k: 'let', name: localKw, ty: 'int', init: { k: 'var', name: paramKw } as Expr },
      { k: 'return', es: [{ k: 'var', name: localKw } as Expr] },
    ] };
    const out = printFns(t.target.lowering!, [probe]);
    for (const kw of [fnKw, paramKw, localKw]) {
      const id = t.target.lowering!.ident(kw);
      if (!out.includes(id)) fail(`${t.name}: a function, parameter and local named after keywords: ${JSON.stringify(id)} is not in the printed ${JSON.stringify(out.slice(0, 120))}`);
    }
    console.log(`  ${t.name}: ${kws.length} keywords print as identifiers the language takes${bad ? ` (${bad} do not)` : ''}`);
  }
}

if (failures > 0) {
  console.error(`\n✗ defineParserTarget: ${failures} problem(s)`);
  process.exit(1);
}
console.log('✓ defineParserTarget: target-agnostic core (it prints as S-expressions through a test-only target, every IR construct accounted for); typescript / go / rust each registered once from its own module');
