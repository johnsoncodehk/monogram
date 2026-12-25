// What the random run (test/random-run.ts, every night) and the gates start-sets and checks-emit compare on random grammars and
// specs. Every engine works from the same analysis of a grammar and the same plan of a spec, so an engine beside an engine says
// nothing about those. Each part sets a reading that has less of it beside the ones that ship:
//   sets    the interpreter without start sets, beside the interpreter and the generated TypeScript parser
//   calls   a limit on the rules a parser calls for a text that nests deep, beside the count of the generated TypeScript parser
//   native  the generated TypeScript parser, beside the generated Go and Rust parsers: the trees, and the repairs of broken texts
//   checks  the walk over the tree by the spec itself (checkTree), beside the generated `check`
//   shapes  the tree built by the shape itself (evaluateShape), beside the generated typed parser
// A case is plain data, drawn from its number, so that it can be printed, cut down and tried again.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import type { Grammar } from '../src/grammar/types.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import { checkTree, defineChecks, type ChecksSpec, type Diagnostic } from '../src/checks.ts';
import { evaluateShape, ShapeSpecError } from '../src/shape/shape2-eval.ts';
import { uncountedCycles } from './counted-cycles.ts';
import { emitParser, goTarget, rustTarget, tsTarget } from '../src/emit.ts';
import { slashFormsOf } from '../src/grammar/grammar-analysis.ts';
import { isInputError } from './input-error.ts';
import { asGoMain } from './go-main.ts';
import { canon, type DiagRow, type TsLib, tsTotal } from './portable-harness.ts';
import * as checks from './random-checks.ts';
import { undefinedNames } from './undefined-names.ts';
import { build, make, nests, source, type Spec, texts } from './random-grammar.ts';
import * as typed from './random-shapes.ts';
import { goBuild, scratchDir } from './scratch.ts';
import { readBy, withAndWithoutSets } from './without-sets.ts';

/** A text to read, for a grammar with another entry rule (`entry`) as that, for a check with what is said about it from outside. */
export type Input = { src: string; entry?: string; context?: Record<string, string | boolean> };
/** `like`: whether what it says is what the first reading said; without it, only the same text is. A reading that says NOT_BUILT says nothing. */
export type Reading = { who: string; read: (input: Input) => string; like?: (said: string, first: string) => boolean; };
export const NOT_BUILT = 'the generator says by name that it does not build this';
/** `readings`: the first is the one the others are held against. `left`: a reading left out, and why. */
export type Loaded = { readings: Reading[]; accepted: (said: string) => boolean; left?: string };
/** `limit`: how long a case may say nothing, in ms, where it is not the run's own. `excused`: a fault known and not cured yet: what the
 * other reading says of it, and the share of the cases read that may say so. Past a share, or anything else said, is a failure; it goes out
 * with the cure. `fixed`: what a case being cut down keeps, as paths. `who`: the readings' names, in their order. */
export type Part = { limit?: number; excused?: { said: RegExp; atMost: number }[]; fixed: string[]; who: string[]; draw(n: number): { data: any; inputs: Input[] }; load(data: any): Promise<Loaded>; source(data: any): string };

const emitted = async (g: Grammar, options: object = {}): Promise<any> =>
  import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(emitParser(g, tsTarget, options), { mode: 'transform' })).toString('base64')}`);
/** The text of a generated TypeScript parser, held to define every name it uses, whether or not a text reaches the use. (Half as long as making
 *  the parser: `calls` asks it of each grammar and `native` of the recovering parser; `sets` and `shapes` do not.) */
const whole = (text: string): string => {
  const missing = undefinedNames(text);
  if (missing.length) throw new Error(`the generated TypeScript parser uses ${missing.join(', ')} and does not define it: a fault of the generator`);
  return text;
};
const REFUSED = 'refused';
/** What a reading says of a text: `value`, or that the text is refused (a generated parser throws a SyntaxError with the place);
 * any other error is the reading's own fault. */
const said = (value: () => unknown): string => {
  try { return canon(JSON.parse(JSON.stringify(value() ?? null))); }
  catch (e) { return isInputError(e) || (e instanceof SyntaxError && / at offset \d+/.test(e.message)) ? REFUSED : `throws ${where(e)}`; }
};
/** An error with the first places of its stack, without the text of the module it was thrown in. */
export const where = (e: unknown): string => String((e as Error).stack ?? e).replace(/data:text\/javascript;base64,[\w+/=]*/g, 'generated.js').split('\n').slice(0, 4).join(' ');
/** Faults of the generator that are known and not cured yet: counted by name, not failures. An entry goes out with its cure. */
const KNOWN: [RegExp, string][] = [
  // (`sep(alt(arm('x', '@', opt(C), ID)), ',')`, then `opt('@', …)`, on `@ a , b`: the parser's item fails, as C takes the `a`; the tree does not say so)
  [/the recorded arm \w+ of \w+ does not match the CST node/, 'evaluateShape matches a tree against its arm again, and takes for an item of a list what the parser read after the list'],
];
export const known = (e: unknown): string | undefined => KNOWN.find(([at]) => at.test(where(e)))?.[1];

const GRAMMAR = ['entries', 'entries.0', 'opts', 'prec', 'ledPrec', 'rules', 'rules.S'];
const sets: Part = {
  // (a parser that reads one start twice at each level: `calls` below. Of six seeds one had 1 such case of 5,770 and one 3)
  excused: [{ said: /^does not end/, atMost: 0.001 }],
  fixed: GRAMMAR,
  who: ['interpreter without start sets', 'interpreter', 'generated TypeScript parser'],
  draw: (n) => { const data = make(n); return { data, inputs: [...texts(data, n, 40).map((src) => ({ src })), ...(data.entries ?? []).flatMap((entry) => texts(data, n + 1, 20, entry).map((src) => ({ src, entry })))] }; },
  source,
  async load(data: Spec) {
    const g = build(data), [ships, without] = withAndWithoutSets(g), readings: Reading[] = [
      { who: this.who[0]!, read: (i) => readBy(without, i.src, { entry: i.entry }) }, { who: this.who[1]!, read: (i) => readBy(ships, i.src, { entry: i.entry }) }];
    const accepted = (s: string): boolean => s[0] === '{';
    let lib: any;
    try { lib = await emitted(g, data.entries ? { entries: data.entries } : {}); } catch (e) { if (!isRefusal(e)) throw e; return { readings, accepted, left: `the generator refuses the grammar: ${(e as Error).message.split('\n')[0]}` }; }
    // (it words its errors its own way: its tree, or that it refuses)
    readings.push({ who: this.who[2]!, read: (i) => said(() => (i.entry === undefined ? lib.parse(i.src) : lib.parse(i.src, { entry: i.entry }))), like: (own, first) => own === (accepted(first) ? first : REFUSED) });
    return { readings, accepted };
  },
};

// A count and no clock. A parser that reads one start twice at each level takes a time that doubles with it: seconds for a line. Of the
// random grammars some do (`excused`), in every shape where a call comes twice at one start and what follows it fails, or both succeed (`sep(alt(Pair, Value), ',')`
// with `Pair = Value ':' Value` on `[[[[a]]]]`, `[opt(Value, '<'), Value]`): a generated parser keeps failures and not what it read.
const calls: Part = {
  // (measured over 19,000 grammars: 2.8 to 3.4 % pass the limit, 1.7 to 2.4 % ten times it, where it is stopped. No bound on one grammar would hold: twice at each level has none)
  // (the interpreter keeps what it reads again. 2 grammars of 19,000 pass the limit in it, both with a slash read as a regex and as an
  // operator at one place, and 202612244429, an operand read again under a cap at each level, `$ '>' $ '?' $`, of which it keeps nothing)
  excused: [{ said: /more/, atMost: 0.046 }, { said: /^more than 10 times that$/, atMost: 0.03 }, { said: /^over the limit$/, atMost: 0.001 }],
  fixed: GRAMMAR,
  who: ['the limit', 'interpreter', 'generated TypeScript parser'],
  draw: (n) => { const data = make(n); return { data, inputs: nests(data, n, 6).map((src) => ({ src })) }; },
  source,
  async load(data: Spec) {
    const most = (src: string): number => 1000 + 20 * (src.match(/[a-z]+|\d+|[^\s\w]/gi) ?? []).length ** 2;
    const g = build(data), was = process.env.PROF;
    process.env.PROF = '1';   // (its count of the rules it enters; read when it is made)
    const { parse, profCounts } = createParser(g), enter = profCounts.set.bind(profCounts);
    if (was === undefined) delete process.env.PROF; else process.env.PROF = was;
    let left = 0;
    profCounts.set = (rule, n) => { if (--left < 0) throw new RangeError('over the limit'); return enter(rule, n); };
    const readings: Reading[] = [
      { who: this.who[0]!, read: ({ src }) => `at most ${most(src)} calls of a rule` },
      { who: this.who[1]!, read: ({ src }) => { const max = left = most(src); try { parse(src); } catch { } return left < 0 ? 'over the limit' : `${max - left}`; }, like: (own) => /^\d+$/.test(own) }];
    let text: string;
    try { text = whole(emitParser(g, tsTarget)); } catch (e) { if (!isRefusal(e)) throw e; return { readings, accepted: () => true, left: `the generator refuses the grammar: ${(e as Error).message.split('\n')[0]}` }; }
    const count = 'if (++CALLS.n > CALLS.max) throw new RangeError(CALLS.over);', js = stripTypeScriptTypes(text, { mode: 'transform' }), own = js.replace(/^function (?:parse|\w+_(?:bp|nud))\w*\([^)]*\) \{/gm, `$& ${count}`);
    if (own === js) throw new Error('random-parts: no rule function to count in: a fault of the generator');
    const lib = await import(`data:text/javascript;base64,${Buffer.from(`export const CALLS = { n: 0, max: 0, over: 'over' };\n${own}`).toString('base64')}`);
    return { accepted: () => true, readings: [...readings,
      { who: this.who[2]!, read: ({ src }) => { const max = most(src); Object.assign(lib.CALLS, { n: 0, max: 10 * max }); try { lib.parse(src); } catch (e) { if ((e as Error).message === lib.CALLS.over) return 'more than 10 times that'; } return lib.CALLS.n > max ? `${lib.CALLS.n}: more` : `${lib.CALLS.n}`; }, like: (own) => /^\d+$/.test(own) }] };
  },
};

// Each case is two compilers' work (some seconds), so the run draws few: what Go or Rust reads its own way is in what the generator
// prints for them, which a few hundred grammars reach; the readings of `sets` are the same work for TypeScript.
let builds = '', built = 0, last: [data: string, loaded: Loaded] | undefined;
const native: Part = {
  limit: 90_000,
  fixed: GRAMMAR,
  who: ['generated TypeScript parser', 'generated Go parser', 'generated Rust parser'],
  draw: (n) => sets.draw(n),
  source,
  // (the shorter texts of a case being cut down are read by the same builds)
  async load(data: Spec) { const key = JSON.stringify(data); if (last?.[0] !== key) last = [key, await natively(data, this.who)]; return last[1]; },
};
async function natively(data: Spec, who: string[]): Promise<Loaded> {
  const g = build(data), options = { recovery: true, ...(data.entries ? { entries: data.entries } : {}) }, accepted = (s: string): boolean => s[0] === '{';
  let texts: string[];
  try { texts = [tsTarget, goTarget, rustTarget].map((t) => emitParser(g, t, options)); whole(texts[0]!); } catch (e) { if (!isRefusal(e)) throw e; return { readings: [], accepted, left: `the generator refuses the grammar: ${(e as Error).message.split('\n')[0]}` }; }
  // (a cycle of rule calls past the calls counted for the nesting limit: a nest is read again at every level, with every tree right)
  const { cycles } = uncountedCycles(texts[0]!);
  if (cycles.length) throw new Error(`a fault of the generator: a cycle of rule calls that no counted call is on: ${cycles[0]}`);
  const lib = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(texts[0]!, { mode: 'transform' })).toString('base64')}`) as TsLib;
  // (a case's files go with the next one's: some megabytes each)
  builds ||= scratchDir('random-native'); if (built++) rmSync(join(builds, String(built - 1)), { recursive: true, force: true });
  const dir = join(builds, String(built)), runner = { ...options, slash: slashFormsOf(g) !== null };
  mkdirSync(join(dir, 'go'), { recursive: true });
  for (const [f, text] of Object.entries({ 'go/parser.go': asGoMain(texts[1]!), 'go/runner.go': goTarget.emitRunner!(runner), 'go/go.mod': 'module p\n\ngo 1.21\n', 'main.rs': texts[2]! + rustTarget.emitRunner!(runner) })) writeFileSync(join(dir, f), text);
  try { goBuild(['-o', join(dir, 'p'), '.'], { cwd: join(dir, 'go') }); } catch (e) { throw new Error(`a fault of the generator: ${(e as Error).message.split('\n').slice(0, 5).join(' ')}`); }
  try { execFileSync('rustc', ['main.rs', '-o', 'pr'], { cwd: dir, stdio: 'pipe' }); } catch (e) { throw new Error(`a fault of the generator: rustc: ${String((e as { stderr?: Buffer }).stderr ?? e).split('\n').slice(0, 6).join(' ')}`); }
  // One text a process: one that ends the process, or does not end, is that text's.
  const ask = (bin: string, args: string[], src: string): string => {
    const r = spawnSync(join(dir, bin), args, { input: src, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 10_000 });
    return r.status === 0 ? r.stdout.replace(/\n$/, '') : `throws exit ${r.status ?? r.signal} ${r.stderr.slice(0, 300)}`;
  };
  // The tree or that it is refused, then what is said of a broken text: the repairs, the tree they give, the strict error.
  const repaired = (errors: DiagRow[], cst: unknown, strict: DiagRow | null): string => ` repaired ${canon([errors, cst, strict])}`;
  const by = (bin: string) => ({ src, entry }: Input): string => {
    const tree = ask(bin, entry === undefined ? ['batch'] : ['batch-entry', entry], src);
    if (tree.startsWith('throws')) return tree;
    if (tree[0] !== '!') return canon(JSON.parse(tree));
    if (entry !== undefined) return REFUSED;
    const total = ask(bin, ['batch-total'], src);
    if (total.startsWith('throws')) return total;
    const [root, errors, cst, , , , strict] = JSON.parse(total) as [boolean, DiagRow[], string, number, number, number, DiagRow | null];
    return REFUSED + repaired(errors, root ? JSON.parse(cst) : null, strict ?? null);
  };
  return { accepted, readings: [
    { who: who[0]!, read: ({ src, entry }) => {
      const tree = said(() => lib.parse(src, entry === undefined ? undefined : { entry }));
      if (tree !== REFUSED || entry !== undefined) return tree;
      try { const t = tsTotal(lib, src); return REFUSED + repaired(t.errors, t.cst === undefined ? null : JSON.parse(t.cst), t.strict); } catch (e) { return `throws ${where(e)}`; }
    } },
    { who: who[1]!, read: by('p') }, { who: who[2]!, read: by('pr') }] };
}

const show = (ds: Diagnostic[]): unknown => ds.map((d) => [d.id, d.message, d.offset, d.end, d.related?.offset ?? null, d.related?.end ?? null]);
const checksPart: Part = {
  fixed: ['name', 'synthesized', 'inherited', 'checks'],
  who: ['the spec itself (checkTree)', 'generated TypeScript check'],
  draw: (n) => { const data = checks.spec(n); return { data, inputs: checks.texts(n, 40).flatMap((src) => [{ src }, { src, context: checks.given(data) }]) }; },
  source: (data) => `import { defineChecks } from './src/checks.ts';\nimport { grammar } from './test/random-checks.ts';\nexport default defineChecks(grammar, ${print(data)});\n`,
  async load(data: ChecksSpec) {
    const table = defineChecks(checks.grammar, data), { parse } = createParser(checks.grammar), lib = await emitted(checks.grammar, { checks: table });
    return { accepted: (s) => s !== REFUSED, readings: [
      { who: this.who[0]!, read: (i) => said(() => show(checkTree(table, parse(i.src, { arms: true }), i.src, i.context))) },
      { who: this.who[1]!, read: (i) => said(() => show(lib.check(lib.parse(i.src), i.src, i.context))) }] };
  },
};

// (its own small grammars: a shape names its children, so theirs have a name each, which the grammars of the other two parts have not)
const shapes: Part = {
  fixed: ['delim', 'arms', 'pratt', 'map', 'map.P', 'map.P.program'],
  who: ['the shape itself (evaluateShape)', 'generated typed parser'],
  draw: (n) => { const { texts, ...data } = typed.draw(n); return { data, inputs: texts.map((src) => ({ src })) }; },
  source: (data: typed.Case) => `import { defineShape } from './src/shape/shape2-eval.ts';\n${typed.source(data).replace('export default', 'const grammar =')}export default defineShape(grammar, ${print(typed.spec(data))});\n`,
  async load(data: typed.Case) {
    const shape = typed.build(data), { parse } = createParser(shape.source), lib = await emitted(shape.source, { shape });
    // (a value the plans do not build is said so: `unsupported`)
    const missing = (e: any): string => (/unsupported/.test(e.why) ? NOT_BUILT : `missing: ${e.why}`);
    return { accepted: (s) => s !== REFUSED, readings: [
      { who: this.who[0]!, read: (i) => said(() => evaluateShape(shape, parse(i.src, { arms: true }), i.src)) },
      { who: this.who[1]!, read: (i) => { let none = ''; const tree = said(() => { try { const v = lib.parse(i.src); if (!(v instanceof lib.ShapeMissing)) return v; none = missing(v); } catch (e) { if (!(e instanceof lib.ShapeMissing)) throw e; none = missing(e); } return null; }); return none || tree; } }] };
  },
};
export const PARTS: Record<string, Part> = { sets, checks: checksPart, shapes, calls, native };

/** A refusal is an error with a message of our own; an error the language itself throws, or one that says so, is a fault of the tool. */
export const isRefusal = (e: unknown): boolean => e instanceof ShapeSpecError || e instanceof Error && !/a fault of the generator|^(?:algo-ir|lidOf): /.test(e.message) && !(e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError || e instanceof SyntaxError);

/** Plain data as source, one thing a line where it does not fit on one. */
function print(x: unknown, pad = ''): string {
  const one = JSON.stringify(x);
  if (x === null || typeof x !== 'object' || one.length + pad.length < 110) return one;
  const [open, close] = Array.isArray(x) ? '[]' : '{}', key = (k: string) => (Array.isArray(x) ? '' : `${/^[A-Za-z_]\w*$/.test(k) ? k : JSON.stringify(k)}: `);
  return `${open}\n${Object.entries(x).map(([k, v]) => `${pad}  ${key(k)}${print(v, `${pad}  `)},\n`).join('')}${pad}${close}`;
}
