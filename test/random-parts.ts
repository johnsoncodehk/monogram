// What the random run (test/random-run.ts, every night) and the gates start-sets and checks-emit compare on random grammars and
// specs. Every engine works from the same analysis of a grammar and the same plan of a spec, so an engine beside an engine says
// nothing about those. Each part sets a reading that has less of it beside the ones that ship:
//   sets    the interpreter without start sets, beside the interpreter and the generated TypeScript parser
//   checks  the walk over the tree by the spec itself (checkTree), beside the generated `check`
//   shapes  the tree built by the shape itself (evaluateShape), beside the generated typed parser
// A case is plain data, drawn from its number, so that it can be printed, cut down and tried again.
import { stripTypeScriptTypes } from 'node:module';
import type { Grammar } from '../src/grammar/types.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import { checkTree, defineChecks, type ChecksSpec, type Diagnostic } from '../src/checks.ts';
import { evaluateShape, ShapeSpecError } from '../src/shape/shape2-eval.ts';
import { emitParser, tsTarget } from '../src/emit.ts';
import { isInputError } from './input-error.ts';
import { canon } from './portable-harness.ts';
import * as checks from './random-checks.ts';
import { build, make, source, type Spec, texts } from './random-grammar.ts';
import * as typed from './random-shapes.ts';
import { readBy, withAndWithoutSets } from './without-sets.ts';

/** A text to read, for a check with what is said about it from outside. */
export type Input = { src: string; context?: Record<string, string | boolean> };
/** `like`: whether what it says is what the first reading said; without it, only the same text is. A reading that says NOT_BUILT says nothing. */
export type Reading = { who: string; read: (input: Input) => string; like?: (said: string, first: string) => boolean; };
export const NOT_BUILT = 'the generator says by name that it does not build this';
/** `readings`: the first is the one the others are held against. `left`: a reading left out, and why. */
export type Loaded = { readings: Reading[]; accepted: (said: string) => boolean; left?: string };
/** `fixed`: what a case being cut down keeps, as paths. `who`: the readings' names, in their order. */
export type Part = { fixed: string[]; who: string[]; draw(n: number): { data: any; inputs: Input[] }; load(data: any): Promise<Loaded>; source(data: any): string };

const emitted = async (g: Grammar, options: object = {}): Promise<any> =>
  import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(emitParser(g, tsTarget, options), { mode: 'transform' })).toString('base64')}`);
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
  [/cfmIn is not defined/, 'a template with holes that is only looked at (`not(withHoles(…))`): the generated parser lacks a function it calls'],
  // (`sep(alt(arm('x', '@', opt(C), ID)), ',')`, then `opt('@', …)`, on `@ a , b`: the parser's item fails, as C takes the `a`; the tree does not say so)
  [/the recorded arm \w+ of \w+ does not match the CST node/, 'evaluateShape matches a tree against its arm again, and takes for an item of a list what the parser read after the list'],
];
export const known = (e: unknown): string | undefined => KNOWN.find(([at]) => at.test(where(e)))?.[1];

const GRAMMAR = ['opts', 'prec', 'ledPrec', 'rules', 'rules.S'];
const sets: Part = {
  fixed: GRAMMAR,
  who: ['interpreter without start sets', 'interpreter', 'generated TypeScript parser'],
  draw: (n) => { const data = make(n); return { data, inputs: texts(data, n, 40).map((src) => ({ src })) }; },
  source,
  async load(data: Spec) {
    const g = build(data), [ships, without] = withAndWithoutSets(g), readings: Reading[] = [
      { who: this.who[0]!, read: (i) => readBy(without, i.src) }, { who: this.who[1]!, read: (i) => readBy(ships, i.src) }];
    const accepted = (s: string): boolean => s[0] === '{';
    let lib: any;
    try { lib = await emitted(g); } catch (e) { if (!isRefusal(e)) throw e; return { readings, accepted, left: `the generator refuses the grammar: ${(e as Error).message.split('\n')[0]}` }; }
    // (it words its errors its own way: its tree, or that it refuses)
    readings.push({ who: this.who[2]!, read: (i) => said(() => lib.parse(i.src)), like: (own, first) => own === (accepted(first) ? first : REFUSED) });
    return { readings, accepted };
  },
};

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
  fixed: ['arms', 'pratt', 'map', 'map.P', 'map.P.program'],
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
export const PARTS: Record<string, Part> = { sets, checks: checksPart, shapes };

/** A refusal is an error with a message of our own; an error the language itself throws, or one that says so, is a fault of the tool. */
export const isRefusal = (e: unknown): boolean => e instanceof ShapeSpecError || e instanceof Error && !/a fault of the generator/.test(e.message) && !(e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError || e instanceof SyntaxError);

/** Plain data as source, one thing a line where it does not fit on one. */
function print(x: unknown, pad = ''): string {
  const one = JSON.stringify(x);
  if (x === null || typeof x !== 'object' || one.length + pad.length < 110) return one;
  const [open, close] = Array.isArray(x) ? '[]' : '{}', key = (k: string) => (Array.isArray(x) ? '' : `${/^[A-Za-z_]\w*$/.test(k) ? k : JSON.stringify(k)}: `);
  return `${open}\n${Object.entries(x).map(([k, v]) => `${pad}  ${key(k)}${print(v, `${pad}  `)},\n`).join('')}${pad}${close}`;
}
