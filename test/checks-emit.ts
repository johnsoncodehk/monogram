// checks-emit: the emit option `checks`: an emitted parser's `check` gives the diagnostics the reference evaluator
// (src/shape/checks.ts checkTree) gives, each with its id, message, place and earlier place, on every text of
// test/js-checks.ts and on the ones here (what a port of the evaluator gets wrong and a rule's own near-misses do not show).
//
// What it catches: a term, an arm or a context that src/shape/checks-plan.ts or src/ir/check.algo.ts lowers to
// something else than the reference means; js-checks sees only the reference.
//
// Run: node test/checks-emit.ts            # the texts above
//      node test/checks-emit.ts --test262  # every run of the pinned test262 corpus (CI: it is not on a dev box)
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createParser } from '../src/interpreter/interpreter.ts';
import { checkTree, type Diagnostic } from '../src/checks.ts';
import { checksLeftOut } from '../src/shape/checks-plan.ts';
import { emitParser, goTarget, rustTarget, tsTarget } from '../src/emit.ts';
import grammar from '../javascript.ts';
import checks from '../javascript.checks.ts';
import { isInputError } from './input-error.ts';
import { cases, places } from './js-checks.ts';
import { type Build, buildAll, buildKey, GO_VERSION, judgeEmittedRust, RUSTC_LINTS, RUSTC_PATH, RUSTC_VERSION } from './build-cache.ts';
import { asGoMain } from './go-main.ts';
import { HAS_GO, HAS_RUST, TARGETS_ONLY } from './portable-harness.ts';
import { goBuild, scratchDir } from './scratch.ts';

type Context = { goal?: 'script' | 'module' | 'commonjs'; strict?: boolean };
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

// The native targets: offsets are UTF-8 bytes; a name with half a surrogate pair shows U+FFFD.
const bytes = texts.map(([src], i) => want[i] === '!' ? '!' : JSON.stringify((JSON.parse(want[i]!) as [string, string, number, number, number | null, number | null][]).map(([id, message, ...at]) => [id, message.replace(/\p{Surrogate}/gu, '\ufffd'), ...at.map((x) => (x === null ? -1 : Buffer.byteLength(src.slice(0, x))))])));
const runner = { ...opts, goals: Object.keys(grammar.goals!), slash: true };
const input = texts.map(([src, c = {}, goal]) => `${goal ? `parse=${goal} ` : ''}${Object.entries(c).map(([k, v]) => `${k}=${v}`).join(' ')}\n${src}`).join('\0--\0');
if (input.split('\0--\0').length !== texts.length) throw new Error('checks-emit: a text holds what separates the texts');
const builds: [string, Build][] = [];
const wanted = (t: string): boolean => !TARGETS_ONLY || TARGETS_ONLY.includes(t);
if (HAS_GO && wanted('go')) {
  const files: Record<string, string> = { 'parser.go': asGoMain(emitParser(grammar, goTarget, opts)), 'runner.go': goTarget.emitRunner!(runner), 'go.mod': 'module p\n\ngo 1.21\n' };
  builds.push(['go', { key: buildKey('go', GO_VERSION, ...Object.entries(files).flat()), build: (out) => { for (const [f, text] of Object.entries(files)) writeFileSync(join(out, f), text); goBuild(['-o', join(out, 'p'), '.'], { cwd: out }); } }]);
}
if (HAS_RUST && wanted('rust')) {
  const main = emitParser(grammar, rustTarget, opts) + rustTarget.emitRunner!(runner);
  builds.push(['rust', { key: buildKey('rust', RUSTC_VERSION, RUSTC_PATH, 'checks', main), build: (out) => { writeFileSync(join(out, 'main.rs'), main); judgeEmittedRust(join(out, 'main.rs')); execFileSync('rustc', [...RUSTC_LINTS, join(out, 'main.rs'), '-o', join(out, 'p')], { stdio: ['ignore', 'ignore', 'inherit'] }); } }]);
}
buildAll(builds.map(([, b]) => b)).forEach((out, k) => {
  const [target] = builds[k]!;
  const lines = execFileSync(join(out, 'p'), ['batch-check'], { input, maxBuffer: 1 << 28 }).toString().split('\n');
  compare(target, (i) => (lines[i]!.startsWith('[') ? JSON.stringify(JSON.parse(lines[i]!)) : lines[i]!.startsWith('!') ? '!' : lines[i]!), bytes);
  ran.push(target);
});
for (const t of ['go', 'rust']) if (!ran.includes(t)) console.log(`(checks-emit: ${t} not run: no toolchain, or not asked for)`);
if (bad) { console.log(`✗ checks-emit: ${bad} differences`); process.exit(1); }
console.log(`✓ checks-emit: ${texts.length} texts: check gives the reference's diagnostics in ${ran.join(', ')}`);
