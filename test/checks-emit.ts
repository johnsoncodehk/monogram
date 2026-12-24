// checks-emit: the emit option `checks`: an emitted parser's `check` gives the diagnostics the reference evaluator
// (src/shape/checks.ts checkTree) gives, each with its id, message, place and earlier place, on every text of
// test/js-checks.ts and on the ones here (what a port of the evaluator gets wrong and a rule's own near-misses do not show).
//
// What it catches: a term, an arm or a context that src/shape/checks-plan.ts or src/ir/check.algo.ts lowers to
// something else than the reference means; js-checks sees only the reference.
//
// Run: node test/checks-emit.ts            # the texts above
// (and test/random-checks.ts: random specs over a small grammar, `--specs=<n>` of them)
//      node test/checks-emit.ts --test262  # every run of the pinned test262 corpus (CI: it is not on a dev box)
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createParser } from '../src/interpreter/interpreter.ts';
import { checkTree, type ChecksSpec, defineChecks, type Diagnostic, name, repeated, union } from '../src/checks.ts';
import { defineGrammar, many, opt, plus, range, rule, sep, token } from '../src/api.ts';
import type { Term } from '../src/shape/shape2-schema.ts';
import { checksLeftOut } from '../src/shape/checks-plan.ts';
import { emitParser, type EmitOptions, goTarget, rustTarget, tsTarget } from '../src/emit.ts';
import type { Grammar } from '../src/grammar/types.ts';
import grammar from '../javascript.ts';
import checks from '../javascript.checks.ts';
import { isInputError } from './input-error.ts';
import { cases, places } from './js-checks.ts';
import * as random from './random-checks.ts';
import { type Build, buildAll, buildKey, GO_VERSION, judgeEmittedRust, RUSTC_LINTS, RUSTC_PATH, RUSTC_VERSION } from './build-cache.ts';
import { asGoMain } from './go-main.ts';
import { HAS_GO, HAS_RUST, TARGETS_ONLY } from './portable-harness.ts';
import { goBuild, scratchDir } from './scratch.ts';

type Context = { goal?: 'script' | 'module' | 'commonjs'; strict?: boolean; mode?: string };
type Emitted = { parse(src: string, opts?: { goal?: string }): unknown; check(root: unknown, src: string, context?: Context): Diagnostic[]; cstBuilder?: unknown; parseTotal?(src: string, builder: unknown, opts?: { goal?: string }): { root: unknown } };
const B = String.fromCharCode(92);
// a text, what the check is told of it, and the goal it is parsed for (none: the grammar's own).
const test262 = process.argv.includes('--test262');
const texts: [string, Context?, string?][] = test262 ? (await import('./test262-corpus.ts')).tests.flatMap((t) => t.runs.map((r): [string, Context, string] => [t.runs[0]!.text, r.goal === 'script' && r.strict ? { strict: true } : { goal: r.goal }, r.goal])) : [
  ...places.map(([s]) => [s] as [string]),
  ...cases.map(([s, , c]) => [s, c === 'strict' ? { strict: true } : { goal: c ?? 'script' }, c === 'strict' ? undefined : c] as [string, Context, string?]),
  // offsets after characters of two, three and four bytes, and a name of each
  ['/* é世🌙 */ let é; let é; let 世, 世; let 𝒳; let 𝒳;'],
  // a name written with escapes is the name it spells: of one unit, of a code point, of a pair
  [`let ${B}u0061; let a; let ${B}u{1d4b3}; let 𝒳; let ${B}u{0062}c, bc;`],
  // a bag larger than a pair of names, a name's third and later places, and one found again after another bag
  ['let a, b, c, a, b, a; { let a, b, a; { let c; c; } } let c;'],
  // a context handed on through many nodes, given back and taken again
  // a bag at the place one before it had, marked again
  ['a: { break a; } b: { break a; }'], ['a: { break a; } b: { break b; }'], ['for (let a, b;;); for (let c, c;;);'], ['for (let a, a;;); for (let b, c;;);'], ['{ let a, b; } { let b, b; } { let a, b; }'],
  ['a: { b: { { { break a; } } } c: break b; } class A { #a; m() { class B { #b; n() { this.#a; this.#b; this.#c; } } this.#b; } }'],
];
let bad = 0;
const fail = (what: string): void => { if (++bad <= 20) console.log(`✗ ${what}`); };
const show = (ds: Diagnostic[]): string => JSON.stringify(ds.map((d) => [d.id, d.message, d.offset, d.end, d.related?.offset, d.related?.end]));
const { parse } = createParser(grammar);
// What the emitted `check` says it does not find: exactly the regular expressions (a second parser, src/shape/check-family.ts).
// The reference is asked without those checks; another one left out fails here.
const LEFT_OUT = ['regexp-pattern'];
const missing = checksLeftOut(checks);
if (missing.join() !== LEFT_OUT.join()) fail(`left out of the emitted checks: ${missing.join(', ')}; expected ${LEFT_OUT.join(', ')}`);

// (`!`: the text does not parse, in no target either)
const want = texts.map(([src, c = {}, goal]) => {
  let root;
  try { root = parse(src, { goal, arms: true }); } catch (e) { if (isInputError(e)) return '!'; throw e; }
  return show(checkTree(checks, root, src, c as Record<string, string | boolean>).filter((d) => !LEFT_OUT.includes(d.id)));
});
if (test262) {
  // What a parser emitted with the checks gets right of the suite (docs/TARGETS.md): a test is right when it is in each of its runs.
  const suite = (await import('./test262-corpus.ts')).tests;
  let i = 0, right = 0;
  for (const t of suite) { let ok = true; for (const _ of t.runs) ok = (want[i++] === '[]') === (t.expect === 'accept') && ok; if (ok) right++; }
  console.log(`test262: ${right} of ${suite.length} tests right (${(100 * right / suite.length).toFixed(2)} %), the regular expressions' check left out`);
}
if (want.filter((w) => w.length > 2).length < 100) fail('the texts raise too little to compare');

const compare = (target: string, got: (i: number) => string, expect = want): void => texts.forEach(([src, c = {}], i) => {
  let g: string;
  try { g = got(i); } catch (e) { g = `threw ${(e as Error).stack!.slice(0, 300)}`; }
  if (g !== expect[i]) fail(`${target}: ${JSON.stringify(src)} ${JSON.stringify(c)}:\n  want ${expect[i]}\n  got  ${g}`);
});
// (The corpus is read by parsers emitted with `recovery` too: a text that does not parse has a tree there, and
// `check` must refuse one with a repair in it. The texts above are read by parsers without it.)
const dir = scratchDir('checks-emit'), opts = { checks, ...(test262 ? { recovery: true } : {}) }, ran: string[] = [];
const file = join(dir, 'js.ts');
const lib = emitParser(grammar, tsTarget, opts);
if (LEFT_OUT.some((id) => !lib.slice(0, lib.indexOf('\n\n')).includes(`\`${id}\``))) fail('the head of the emitted parser does not name the checks it leaves out');
writeFileSync(file, lib);
const ts = (await import(pathToFileURL(file).href)) as Emitted;
compare('typescript', (i) => {
  const [src, c = {}, goal] = texts[i]!;
  let root;
  try { root = ts.parse(src, { goal }); } catch (e) {
    if (!(e instanceof SyntaxError && 'offset' in e)) throw e;
    // What the total parse's tree gives has no reference: that a repair in it is refused is held here, the rest
    // (a token in error) is what the other targets must give too.
    const total = ts.parseTotal?.(src, ts.cstBuilder, { goal }).root;
    if (total) {
      const repaired = /"rule":"\$(error|missing)"/.test(JSON.stringify(total));
      let got: string;
      try { got = show(ts.check(total, src, c)); } catch (x) { if (!/has a repair/.test((x as Error).message)) throw x; got = '!'; }
      if (repaired !== (got === '!')) return repaired ? 'a repaired tree was checked' : 'a tree without a repair was refused';
      if (want[i] === '!') want[i] = got;
      return got;
    }
    return '!';
  }
  return show(ts.check(root, src, c));
});
ran.push('typescript');

// Shapes of a spec and a grammar that JavaScript's do not have, lowered by src/shape/checks-plan.ts for all targets alike:
// an arm that has nothing to say where an optional part is left out, a list whose elements may be empty, names joined in
// another order than they stand in, names or another value a child that is not there leaves out, and a spec without a string.
if (!test262) {
  const Id = token(plus(range('a', 'z')), { identifier: true });
  const Bind = rule(() => [[Id, opt('=', Item)]]);
  const Item: any = rule(() => [['let', Bind, ';'], ['[', sep(opt(Item), ','), ']'], ['two', Item, 'then', Item, opt('last', Item)], Id]);
  const File = rule(() => [many(Item)]);
  const small = defineGrammar({ name: 'checkshapes', scopeName: 'source.checkshapes', tokens: { Id }, rules: { File, Item, Bind }, entry: File });
  const word = { word: { type: 'string', default: 'a', rules: {} } } as const;
  const has = (child: string): Term => ({ t: 'present', name: child });
  const names: Term = { t: 'syn', attr: 'names', name: 'item2' }, first: Term = { t: 'syn', attr: 'names', name: 'item' };
  const specs: [string, ChecksSpec, string[]][] = [
    ['an optional part', { name: 'optional', synthesized: word, checks: { Bind: { id: [{ id: 'value', when: has('item'), message: 'a value' }] } } }, ['let a;', 'let a = b;', 'let a; let b = c; let d;']],
    ['empty elements', { name: 'empty', synthesized: word, checks: { Item: { bracket: [{ id: 'element', when: has('item'), message: 'an element' }] } } }, ['[]', '[a]', '[,a]', '[,,a,]', '[,]', '[[,],a]']],
    ['the order of names', { name: 'order', synthesized: { ...word, names: { type: 'names', rules: { Item: { id: name('id') } } } }, checks: { Item: { two: [
      { id: 'joined', each: union(names, first), message: '{name}' }, { id: 'twice', each: repeated(union(names, first, names)), message: 'twice {name}' }] } } }, ['two a then b', 'two a then a']],
    ['names handed from a child that is not there', { name: 'nonames', synthesized: { ...word, names: { type: 'names', rules: { Item: { id: name('id') } } } },
      inherited: { handed: { type: 'names', rules: { Item: { two: { item: { t: 'syn', attr: 'names', name: 'item3' } } } } } },
      checks: { Item: { id: [{ id: 'handed', each: { t: 'orElse', of: { t: 'inh', attr: 'handed' }, else: name('id') }, message: '{name}' }] } } }, ['two a then b', 'two a then b last c']],
    ['no value', { name: 'novalue', synthesized: { told: { type: 'string', default: 'x', rules: { Bind: { id: { t: 'syn', attr: 'told', name: 'item' } } } } }, checks: { Item: { let_: [
      { id: 'told', when: { t: 'match', on: { t: 'orElse', of: { t: 'syn', attr: 'told', name: 'bind' }, else: { t: 'const', value: 'none' } }, cases: { none: { t: 'const', value: true } }, else: { t: 'const', value: false } }, message: 'none' }] } } }, ['let a;', 'let a = b;']],
    ['no string', { name: 'nostring', checks: { Item: { bracket: [{ id: 'element', when: has('item'), message: 'an element' }] } } }, ['[]', '[a]']],
  ];
  for (const [what, spec, srcs] of specs) {
    const own = defineChecks(small, spec), at = join(dir, `${spec.name}.ts`), read = createParser(small).parse;
    try { writeFileSync(at, emitParser(small, tsTarget, { checks: own })); } catch (e) { fail(`${what}: ${(e as Error).message}`); continue; }
    const p = (await import(pathToFileURL(at).href)) as Emitted;
    for (const src of srcs) {
      const said = show(p.check(p.parse(src), src)), meant = show(checkTree(own, read(src, { arms: true }), src));
      if (said !== meant) fail(`${what}: ${JSON.stringify(src)}:\n  want ${meant}\n  got  ${said}`);
    }
  }
}

// Random specs (test/random-checks.ts; `--specs=<n>`, `--from=<seed>`), by the TypeScript target: the plan they try is the one all targets print.
const flag = (name: string, or: number): number => +(process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? or);
let specs = 0, raised = 0;
if (!test262) {
  const own = random.grammar, read = createParser(own).parse, from = flag('from', 1);
  // (and by number: an `if` on the context between two `orElse` of names, which a check then never said)
  for (const seed of [...Array.from({ length: flag('specs', 16) }, (_, i) => from + i), 202612301127]) {
    specs++;
    const spec = random.spec(seed), table = defineChecks(own, spec), at = join(dir, `random${seed}.ts`);
    try { writeFileSync(at, emitParser(own, tsTarget, { checks: table })); } catch (e) { fail(`random spec ${seed}: ${(e as Error).message}`); continue; }
    const p = (await import(pathToFileURL(at).href)) as Emitted;
    for (const src of random.texts(seed, 40)) {
      let root;
      try { root = read(src, { arms: true }); } catch (e) { if (isInputError(e)) continue; throw e; }
      for (const context of [{}, random.given(spec)]) {
        const meant = checkTree(table, root, src, context);
        let said: string;
        try { said = show(p.check(p.parse(src), src, context)); } catch (e) { said = `threw ${(e as Error).message}`; }
        raised += meant.length;
        if (said !== show(meant)) fail(`random spec ${seed}: ${JSON.stringify(src)} ${JSON.stringify(context)}:\n  want ${show(meant).slice(0, 300)}\n  got  ${said.slice(0, 300)}`);
      }
    }
  }
  if (raised < 100 * specs) fail(`the random specs raise too little to compare: ${raised}`);
}

// The native targets: offsets are UTF-8 bytes; a name with half a surrogate pair shows U+FFFD.
const bytes = texts.map(([src], i) => want[i] === '!' ? '!' : JSON.stringify((JSON.parse(want[i]!) as [string, string, number, number, number | null, number | null][]).map(([id, message, ...at]) => [id, message.replace(/\p{Surrogate}/gu, '\ufffd'), ...at.map((x) => (x === null ? -1 : Buffer.byteLength(src.slice(0, x))))])));
const input = texts.map(([src, c = {}, goal]) => `${goal ? `parse=${goal} ` : ''}${Object.entries(c).map(([k, v]) => `${k}=${v}`).join(' ')}\n${src}`).join('\0--\0');
if (input.split('\0--\0').length !== texts.length) throw new Error('checks-emit: a text holds what separates the texts');
type Native = { of: Grammar; opts: EmitOptions; runner: EmitOptions; input: string; judge: (target: string, lines: string[]) => void };
const natives: Native[] = [{ of: grammar, opts, runner: { ...opts, goals: Object.keys(grammar.goals!), slash: true }, input, judge: (target, lines) => {
  compare(target, (i) => (lines[i]!.startsWith('[') ? JSON.stringify(JSON.parse(lines[i]!)) : lines[i]!.startsWith('!') ? '!' : lines[i]!), bytes);
  ran.push(target);
} }];

// What a caller may say of a text, in words that are no names: Go and Rust give each a name of its own (checks-plan.ts valueNames), and
// the value where the caller says nothing need not be one of them.
if (!test262) {
  const Id = token(plus(range('a', 'z')), { identifier: true }), Word = rule(() => [Id]), values = ['', 'a-b', '22', 'self', "it's", '"', '\\'];
  const own = defineGrammar({ name: 'checkvalues', scopeName: 'source.checkvalues', tokens: { Id }, rules: { Word }, entry: Word });
  const no: Term = { t: 'const', value: false }, table = defineChecks(own, { name: 'values', inherited: { mode: { type: 'string', default: 'unsaid', values, copy: true, rules: {} } },
    checks: { Word: { id: [...values, 'unsaid'].map((v, i) => ({ id: `mode${i}`, message: 'said', when: { t: 'match', on: { t: 'inh', attr: 'mode' }, cases: { [v]: { t: 'const', value: true } }, else: no } })) } } });
  const at = join(dir, 'values.ts'), contexts: Context[] = [...values.map((mode) => ({ mode })), {}], root = createParser(own).parse('a', { arms: true });
  writeFileSync(at, emitParser(own, tsTarget, { checks: table }));
  const p = (await import(pathToFileURL(at).href)) as Emitted;
  const judge = (target: string, got: (i: number) => string): void => contexts.forEach((c, i) => {
    const meant = checkTree(table, root, 'a', c).map((d) => d.id).join();
    if (meant !== `mode${i}` || got(i) !== meant) fail(`${target}: said ${JSON.stringify(c)}: want mode${i}, the reference gives ${meant}, the parser ${got(i)}`);
  });
  judge('typescript', (i) => p.check(p.parse('a'), 'a', contexts[i]).map((d) => d.id).join());
  natives.push({ of: own, opts: { checks: table }, runner: { checks: table }, input: contexts.map((c) => `${Object.entries(c).map(([k, v]) => `${k}=${v}`).join(' ')}\na`).join('\0--\0'),
    judge: (target, lines) => judge(target, (i) => (JSON.parse(lines[i]!) as string[][]).map((d) => d[0]).join()) });
}

const builds: [string, Native, Build][] = [];
const wanted = (t: string): boolean => !TARGETS_ONLY || TARGETS_ONLY.includes(t);
for (const n of natives) {
  if (HAS_GO && wanted('go')) {
    const files: Record<string, string> = { 'parser.go': asGoMain(emitParser(n.of, goTarget, n.opts)), 'runner.go': goTarget.emitRunner!(n.runner), 'go.mod': 'module p\n\ngo 1.21\n' };
    builds.push(['go', n, { key: buildKey('go', GO_VERSION, ...Object.entries(files).flat()), build: (out) => { for (const [f, text] of Object.entries(files)) writeFileSync(join(out, f), text); goBuild(['-o', join(out, 'p'), '.'], { cwd: out }); } }]);
  }
  if (HAS_RUST && wanted('rust')) {
    const main = emitParser(n.of, rustTarget, n.opts) + rustTarget.emitRunner!(n.runner);
    builds.push(['rust', n, { key: buildKey('rust', RUSTC_VERSION, RUSTC_PATH, 'checks', main), build: (out) => { writeFileSync(join(out, 'main.rs'), main); judgeEmittedRust(join(out, 'main.rs')); execFileSync('rustc', [...RUSTC_LINTS, join(out, 'main.rs'), '-o', join(out, 'p')], { stdio: ['ignore', 'ignore', 'inherit'] }); } }]);
  }
}
buildAll(builds.map(([, , b]) => b)).forEach((out, k) => {
  const [target, n] = builds[k]!;
  n.judge(target, execFileSync(join(out, 'p'), ['batch-check'], { input: n.input, maxBuffer: 1 << 28 }).toString().split('\n'));
});
for (const t of ['go', 'rust']) if (!ran.includes(t)) console.log(`(checks-emit: ${t} not run: no toolchain, or not asked for)`);
if (bad) { console.log(`✗ checks-emit: ${bad} differences`); process.exit(1); }
console.log(`✓ checks-emit: ${texts.length} texts: check gives the reference's diagnostics in ${ran.join(', ')}${specs ? `; ${specs} random specs in typescript (${raised} diagnostics)` : ''}`);
