// Gate `random-shapes`: small random grammars, each with a random shape (src/shape/shape2-schema.ts), and texts for them. The
// tree the shape's parser builds must be the evaluator's (src/shape/shape2-eval.ts, by the arms the parse recorded) on every text. What it catches: a slot plan
// (src/shape/shape-plan.ts) that reads the wrong slot, or a proof (slot-proof.ts) that refuses a right one, where lists, options,
// alternations and empty items stand beside each other as in no shape of this repository. Such a tree is wrong without an error.
//   node test/random-shapes.ts [--seeds=<n>] [--from=<seed>] [--rust]     (--rust: the typed Rust parsers too, one rustc a shape)
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as A from '../src/api.ts';
import * as S from '../src/shape/shape2-schema.ts';
import type { Term } from '../src/shape/shape2-schema.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import { isInputError } from './input-error.ts';
import { defineShape, evaluateShape, ShapeSpecError, type Shape } from '../src/shape/shape2-eval.ts';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { rng } from './random-grammar.ts';
import { scratchDir } from './scratch.ts';
import { typedRustLines } from './typed-rust-run.ts';

/** A grammar item as data: a failing one is printed (`show`). f: its name, v: a literal, t: a token or rule, bs: branches. */
type It = { k: 'lit' | 'tok' | 'tmpl' | 'ref' | 'opt' | 'many' | 'many1' | 'sep' | 'alt' | 'lits'; f?: string; v?: string; t?: string; items?: It[]; bs?: [string, It[]][]; trail?: boolean; vs?: string[] };
type Arm = { name: string; items: It[]; led?: boolean };
const PUN = ['(', ')', '[', ']', '{', '}', ':', '=', '?', '@', '#', '%', '&', '^', '~', '|'];

function draw(seed: number): { shape: Shape; texts: string[]; arms: Record<string, Arm[]> } {
  const rnd = rng(seed * 2654435761), int = (n: number): number => Math.floor(rnd() * n), pick = <T>(xs: T[]): T => xs[int(xs.length)]!, P = (p: number): boolean => rnd() < p;
  let fresh = 0;
  const nm = (b: string): string => `${b}${String.fromCharCode(97 + (fresh % 26))}${fresh++ >= 26 ? 'z'.repeat(Math.floor(fresh / 26)) : ''}`;
  const rules = ['A', 'B', 'C'].slice(0, 1 + int(3)), pun = [...PUN];
  for (let i = pun.length - 1; i > 0; i--) { const j = int(i + 1); [pun[i], pun[j]] = [pun[j]!, pun[i]!]; }

  // ── the rules, as data ──
  const lit = (): It => ({ k: 'lit', v: P(0.03) ? '>>' : pick(pun.slice(0, 9)) });
  const tok = (num = 0.3): It => ({ k: 'tok', f: nm('k'), t: P(num) ? 'NUM' : 'ID' });
  const leaf = (): It => (P(0.55) ? { k: 'ref', f: nm('r'), t: pick(rules) } : P(0.12) ? { k: 'tmpl', f: nm('t') } : tok());
  const seq = (d: number, n: number): It[] => Array.from({ length: n }, () => item(d));
  const solid = (d: number): It[] => [P(0.6) ? lit() : leaf(), ...seq(d - 1, int(3))];
  // A repetition's body: one in eight may take nothing.
  const body = (d: number): It[] => (P(0.12) ? Array.from({ length: 1 + int(2) }, (): It => (P(0.5) ? { k: 'opt', items: P(0.5) ? [leaf()] : solid(d - 1) } : { k: 'sep', items: [leaf()] })) : solid(d));
  const item = (d: number): It => {
    const x = d <= 0 ? rnd() * 0.42 : rnd();
    if (x < 0.17) return lit();
    if (x < 0.42) return leaf();
    if (x < 0.55) return { k: 'opt', items: P(0.4) ? [leaf()] : solid(d) };
    if (x < 0.64) return { k: P(0.7) ? 'many' : 'many1', items: P(0.4) ? [leaf()] : body(d) };
    if (x < 0.76) return { k: 'sep', items: P(0.6) ? [leaf()] : [{ k: 'alt', f: nm('e'), bs: branches(d - 1) }], trail: P(0.4) };
    if (x < 0.95) return { k: 'alt', ...(P(0.85) ? { f: nm('w') } : {}), bs: branches(d - 1) };
    return { k: 'lits', f: nm('m'), vs: pun.slice(9, 12) };
  };
  const branches = (d: number): [string, It[]][] => Array.from({ length: 2 + int(2) }, (_, i): [string, It[]] => [`b${'xyz'[i]}`, P(0.3) ? [{ k: 'opt', items: P(0.6) ? [leaf()] : solid(d) }] : P(0.12) ? [item(d)] : [lit(), ...seq(d, int(3))]]);
  // A list of items that are often empty.
  const holes = (more: () => It[]): It => ({ k: 'sep', trail: P(0.1), items: [{ k: 'alt', f: nm('e'), bs: [['bx', [{ k: 'opt', items: P(0.6) ? [tok(0.7)] : [lit(), tok(0.7)] }]], ['by', [lit(), ...more()]]] }] });
  const arms: Record<string, Arm[]> = {};
  for (const r of rules) {
    arms[r] = [{ name: 'id', items: [{ k: 'tok', f: 'name', t: 'ID' }] }];
    const starts = pun.slice(0, 4);
    for (let i = 1 + int(3); i > 0; i--) arms[r]!.unshift({ name: `arm${'pqr'[i - 1]}`, items: [{ k: 'lit', v: pick(starts) }, ...seq(2, 1 + int(4)), ...(P(0.5) ? [lit()] : [])] });
    // An arm that begins with a list, and its first item may be empty.
    if (P(0.3)) arms[r]!.unshift({ name: 'armf', items: [holes(() => (P(0.5) ? [] : [holes(() => [])])), ...(P(0.5) ? [{ k: 'opt', items: [tok(0.7)] } as It] : []), { k: 'lit', v: pick(pun.slice(4, 9)) }, ...seq(1, int(2))] });
  }
  const pratt = P(0.5) ? pick(rules) : null;
  if (pratt !== null && P(0.5)) arms[pratt]!.push({ name: 'led', led: true, items: [{ k: 'lit', v: '!' }, ...seq(2, 1 + int(3)), { k: 'lit', v: pick(pun) }] });

  // ── the grammar ──
  const ID = A.token(A.plus(A.oneOf(A.range('a', 'z'))), { identifier: true }), NUM = A.token(A.plus(A.oneOf(A.range('0', '9')))), WS = A.token(A.plus(A.oneOf(' ')), { skip: true });
  const TPL = A.token(A.seq('`', A.star(A.altPattern(A.noneOf('`', '\\'), A.seq('\\', A.anyChar()))), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });
  const refs: Record<string, any> = {};
  const g1 = (x: It): any[] => {
    const named = (y: any): any[] => [x.f ? A.field(x.f, y) : y], items = (x.items ?? []).flatMap(g1);
    switch (x.k) {
      case 'lit': return [x.v];
      case 'tok': return named(x.t === 'ID' ? ID : NUM);
      case 'tmpl': return named(A.withHoles(TPL, refs[rules[0]!]));
      case 'ref': return named(refs[x.t!]);
      case 'opt': return [A.opt(...items)];
      case 'many': return [A.many(...items)];
      case 'many1': return [A.many1(...items)];
      case 'sep': return [A.sep(items[0], ','), ...(x.trail ? [A.opt(',')] : [])];
      case 'lits': return named(A.alt(...x.vs!));
      case 'alt': return named(A.alt(...x.bs!.map(([n, is]) => A.arm(n, ...is.flatMap(g1)))));
    }
  };
  for (const r of rules) refs[r] = A.rule(($: any): any => {
    const own = arms[r]!.map((a) => A.arm(a.name, ...(a.led ? [$] : []), ...a.items.flatMap(g1)));
    return r === pratt ? [...own, [$, A.op, $], [A.prefix, $], [$, A.postfix]] : own;
  });
  const Entry = A.rule(() => [A.arm('program', A.many(A.field('item', refs[rules[0]!]), ';'))]);
  const g = A.defineGrammar({ name: 'randomshape', tokens: { WS, ID, NUM, TPL }, rules: { ...refs, P: Entry }, entry: Entry, ...(pratt ? { prec: [A.left('+'), A.right('*'), A.right(A.prefix('-')), A.left(A.postfix('$'))] } : {}) });

  // ── the shape: one way to read each child of a scope (opt: it may not be there) ──
  const scope = (is: It[], opt: boolean): [string, Term][] => is.flatMap((x): [string, Term][] => {
    const f = x.f!;
    switch (x.k) {
      case 'tok': case 'lits': case 'ref': {
        const val = x.k === 'ref' ? S.child(f) : S.text(f);
        if (!opt) return [[f, val]];
        return [[f, pick([S.orElse(val, S.c(null)), S.iff(S.present(f), val, S.absent), val])], ...(P(0.4) ? [[`${f}Is`, S.present(f)] as [string, Term]] : [])];
      }
      case 'tmpl': {
        const t = S.branch(f, { noSubstitution: S.node('Tp', { of: S.list() }, { from: f, to: f }), substitution: S.node('Tp', { of: S.child('expr'), parts: S.map('expr', S.branch('part', { middle: S.c('m'), tail: S.c('t') })) }, { from: f, to: f }) });
        return [[f, opt ? S.iff(S.present(f), t, S.c(null)) : t]];
      }
      case 'opt': return scope(x.items!, true);
      case 'alt': {
        if (!x.f) return x.bs!.flatMap(([, b]) => scope(b, true));
        return [[f, S.branch(f, Object.fromEntries(x.bs!.map(([n, b]) => [n, term(`N${f}${n}`, b)])))], ...(!opt && P(0.3) ? [[`${f}Arm`, S.armOf(f)] as [string, Term]] : []),
          ...(opt && P(0.2) ? [[`${f}Is`, S.present(f)] as [string, Term]] : []), ...(P(0.2) ? [[`${f}Tx`, opt && P(0.5) ? S.orElse(S.text(f), S.c(null)) : S.text(f)] as [string, Term]] : [])];
      }
      case 'many': case 'many1': case 'sep': {
        const first = x.items!.find((y) => y.f);
        if (!first) return [];
        const over = first.f!, y = rnd(), body = term(`It${over}`, x.items!);
        return [[`${over}L`, first.k === 'ref' && y < 0.4 ? S.child(over) : y < 0.85 ? S.map(over, body) : S.fold(over, S.list(), 'acc', S.list(S.spread(S.v('acc')), body))], ...(P(0.3) ? [[`${over}Is`, S.present(over)] as [string, Term]] : [])];
      }
      default: return [];
    }
  });
  const sure = (is: It[]): string[] => is.filter((x) => x.k === 'tok' || x.k === 'ref' || x.k === 'lits').map((x) => x.f!);
  const maybe = (is: It[]): string[] => is.flatMap((x) => (x.items ? sure(x.items) : []));
  function term(kind: string, is: It[], extra: Record<string, Term> = {}): Term {
    const fields = { ...extra, ...Object.fromEntries(scope(is, false).filter(() => P(0.92))) }, at = sure(is), more = maybe(is), y = rnd();
    if (y < 0.12 && at.length) { const i = int(at.length); return S.node(kind, fields, { from: at[i]!, to: at[i + int(at.length - i)]! }); }
    if (y < 0.17 && at.length) return S.node(kind, fields, { after: pick(at) });
    if (y < 0.24 && more.length) { const m = pick(more); return S.iff(S.present(m), S.node(kind, fields, { from: m, to: m }), S.node(kind, fields)); }
    return S.node(kind, fields);
  }
  const map: Record<string, Record<string, Term>> = { P: { program: S.node('P', { body: S.child('item') }) } };
  for (const r of rules) {
    map[r] = Object.fromEntries(arms[r]!.map((a) => [a.name, term(`${r}${a.name}`, a.items, a.led ? { left: S.child('left') } : {})]));
    if (r === pratt) Object.assign(map[r]!, { binaryOp: S.node('Bin', { op: S.text('op'), left: S.child('left'), right: S.child('right') }), prefixOp: S.node('Pre', { of: S.child('operand') }), postfixOp: S.node('Post', { of: S.child('operand') }) });
  }
  const shape = defineShape(g, { name: 'randomshape-ast', rules: map });

  // ── texts: drawn from the rules, a third of them then broken ──
  let budget = 0;
  const say = (is: It[], d: number): string[] => is.flatMap((x): string[] => {
    const reps = (lo: number): number => (d <= 0 ? lo : lo + int(3));
    switch (x.k) {
      case 'lit': return [x.v!];
      case 'tok': return [x.t === 'ID' ? pick(['a', 'bc', 'd']) : pick(['1', '22'])];
      case 'lits': return [pick(x.vs!)];
      case 'ref': return one(x.t!, d - 1);
      case 'tmpl': return [P(0.4) || d <= 0 ? '`x`' : `\`x\${${one(rules[0]!, d - 1).join(' ')}}y\${a}\``];
      case 'opt': return P(d <= 0 ? 0.2 : 0.5) ? say(x.items!, d) : [];
      case 'many': case 'many1': return Array.from({ length: reps(x.k === 'many' ? 0 : 1) }).flatMap(() => say(x.items!, d));
      case 'sep': return [...Array.from({ length: reps(0) }).flatMap((_, i) => [...(i ? [','] : []), ...say(x.items!, d)]), ...(x.trail && P(0.3) ? [','] : [])];
      case 'alt': return say(pick(x.bs!)[1], d);
    }
  });
  const one = (r: string, d: number): string[] => {
    if (d <= 0 || budget++ > 60) return ['a'];
    if (r === pratt && P(0.35)) { const y = rnd(); return y < 0.5 ? [...one(r, d - 1), pick(['+', '*']), ...one(r, d - 1)] : y < 0.75 ? ['-', ...one(r, d - 1)] : [...one(r, d - 1), '$']; }
    const a = pick(P(0.8) ? arms[r]!.filter((x) => x.name !== 'id') : arms[r]!);
    return [...(a.led ? ['a'] : []), ...say(a.items, d - 1)];
  };
  const texts = Array.from({ length: 60 }, () => {
    const t = Array.from({ length: 1 + int(3) }).flatMap(() => { budget = 0; return [...one(rules[0]!, 4), ';']; });
    if (P(0.35)) { const i = int(t.length), y = rnd(); if (y < 0.4) t.splice(i, 1); else if (y < 0.7) t.splice(i, 0, pick([...t, 'a', ','])); else t[i] = pick(t); }
    return t.join(' ');
  });
  return { shape, texts, arms };
}

const show = (arms: Record<string, Arm[]>): string => {
  const it = (x: It): string => (x.k === 'lit' ? JSON.stringify(x.v) : `${x.k}${x.f ? `:${x.f}` : ''}${x.t ? `=${x.t}` : ''}${x.trail ? '+' : ''}${x.items ? `(${x.items.map(it).join(' ')})` : ''}${x.bs ? `<${x.bs.map(([n, b]) => `${n}: ${b.map(it).join(' ')}`).join(' | ')}>` : ''}`);
  return Object.entries(arms).flatMap(([r, as]) => as.map((a) => `    ${r}.${a.name}: ${a.led ? '$ ' : ''}${a.items.map(it).join(' ')}`)).join('\n');
};
const canon = (v: any): any => (Array.isArray(v) ? v.map(canon) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const shown = (v: unknown): string => JSON.stringify(canon(JSON.parse(JSON.stringify(v ?? null))));
const flag = (name: string, or: number): number => +(process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? or);
const dir = scratchDir('random-shapes'), from = flag('from', 1), seeds = flag('seeds', 120), rust = process.argv.includes('--rust');
// What a generator may refuse a drawn shape for, each with its message (docs/SHAPE.md); any other error is a failure.
const REFUSED = /no site is reachable from the entry rule|begin alike, and their common start|no typed form/;
const count: Record<string, number> = { shapes: 0, accepted: 0, rejected: 0, outside: 0, refused: 0, unfit: 0, 'rust shapes': 0, 'rust texts': 0 };
let failures = 0;
const fail = (seed: number, what: string, arms: Record<string, Arm[]>): void => { if (failures++ < 5) console.error(`✗ seed ${seed}: ${what}\n${show(arms)}`); };
for (let seed = from; seed < from + seeds; seed++) {
  let drawn: ReturnType<typeof draw>;
  try { drawn = draw(seed); } catch (e) { if (!(e instanceof ShapeSpecError)) throw e; count.unfit!++; continue; }   // (a drawn term the loader refuses: `present` of a required child)
  const { shape, texts, arms } = drawn, file = join(dir, `s${seed}.ts`);
  const emit = (make: () => void): boolean => { try { make(); return true; } catch (e) { if (REFUSED.test(String(e))) count.refused!++; else fail(seed, `no parser: ${String(e).slice(0, 600)}`, arms); return false; } };
  if (!emit(() => writeFileSync(file, emitParser(shape.source, tsTarget, { shape })))) continue;
  const built = await import(pathToFileURL(file).href), read = createParser(shape.source);
  const want = texts.map((t): string => { let cst; try { cst = read.parse(t, { arms: true }); } catch (e) { if (isInputError(e)) return 'rejected'; throw e; } return shown(evaluateShape(shape, cst, t)); });
  const got = texts.map((t): string => {
    try { const v = built.parse(t); return v instanceof built.ShapeMissing ? `missing: ${v.why}` : shown(v); }
    catch (e) { return e instanceof built.ShapeMissing ? `missing: ${(e as any).why}` : /Parse error|Unexpected/i.test(String(e)) ? 'rejected' : `threw ${e}`; }
  });
  const compare = (target: string, got: string[]): void => {
    // (a value the plans do not build is said so: `unsupported`)
    const bad = texts.flatMap((_, i) => (got[i] === want[i] ? [] : /^missing: .*unsupported/.test(got[i]!) ? (count.outside!++, []) : [i])).sort((a, b) => texts[a]!.length - texts[b]!.length);
    if (bad.length) fail(seed, `${target}, ${bad.length} of ${texts.length} texts: ${JSON.stringify(texts[bad[0]!])}\n  built ${got[bad[0]!]!.slice(0, 900)}\n  want  ${want[bad[0]!]!.slice(0, 900)}`, arms);
  };
  compare('TypeScript', got);
  count.shapes!++; for (const w of want) count[w === 'rejected' ? 'rejected' : 'accepted']!++;
  let lines: string[] = [];
  if (rust && emit(() => { lines = typedRustLines(`random${seed}`, shape, texts); })) {
    compare('Rust', lines.map((l) => (l[0] === 'A' ? shown(JSON.parse(l.split('\t')[1]!)) : l[0] === 'R' ? 'rejected' : l[0] === 'M' ? `missing: ${l.slice(2)}` : l.slice(0, 900))));
    count['rust shapes']!++; count['rust texts']! += texts.length;
  }
}
if (seeds >= 20 && (count.shapes! < seeds * 0.4 || count.accepted! < count.shapes! * 10)) { failures++; console.error(`✗ too little compared: ${JSON.stringify(count)}`); }
console.log(`${failures ? '✗' : '✓'} random-shapes: seeds ${from} to ${from + seeds - 1}, ${failures} failures; ${Object.entries(count).map(([k, n]) => `${k} ${n}`).join(', ')}`);
process.exitCode = failures ? 1 : 0;
