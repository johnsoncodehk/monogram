// Gate: a start set lacks nothing. The interpreter and every emitted parser skip a rule or an alternative that cannot
// begin at the token before them, by sets worked out once for all of them (src/grammar/grammar-analysis.ts, FIRST and
// SECOND). A set that lacks a token makes all of them refuse the same valid text, or read it another way, and no gate
// that compares one engine with another sees it. This one compares the interpreter with one that has no sets
// (MONOGRAM_START_SETS=0) and tries everything everywhere: tree, or error text and offset, must be equal (not the
// "farthest" place an error names: that says how far the arms tried came, and more are tried).
//
// On grammars written for the shapes that once lacked something, on the lists of every grammar of
// test/portable-cases.ts, and on random small grammars (test/random-grammar.ts, fixed seeds).
// What it cannot see: the operator and level tests of a Pratt rule, the lexer, and a wrong set only an emitted parser uses.
//   node test/start-sets.ts [--from=<seed, 1>] [--n=<random grammars, 200>] [--grammars=a,b]
import { defineGrammar, left, many, op, oneOf, opt, noneOf, plus, range, rule, sep, seq, star, token, withHoles } from '../src/api.ts';
import type { Grammar } from '../src/grammar/types.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import { canon, errText, selectedCases } from './portable-harness.ts';
import { build, make, texts } from './random-grammar.ts';

const arg = (name: string, or: number): number => +(process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? or);
const FROM = arg('from', 1), N = arg('n', 200);
let inputs = 0, accepted = 0, bad = 0;
const complain = (what: string): void => { if (++bad <= 12) console.error(`✗ ${what}`); };

type Parser = ReturnType<typeof createParser>;
const pair = (g: Grammar): [Parser, Parser] => {
  const sets = createParser(g);
  process.env.MONOGRAM_START_SETS = '0';
  try { return [sets, createParser(g)]; } finally { delete process.env.MONOGRAM_START_SETS; }
};
const read = (p: Parser, src: string, goal?: string): string => {
  try { return canon(p.parse(src, goal === undefined ? undefined : { goal })); }
  catch (e) { return `${errText(e).replace(/ \[farthest: [\s\S]*\]$/, '')} @${(e as { offset?: number }).offset}`; }
};
/** Both readings of a text; the one without sets. */
const same = (name: string, [sets, none]: [Parser, Parser], src: string, goal?: string): string => {
  const a = read(sets, src, goal), b = read(none, src, goal);
  inputs++;
  if (b[0] === '{') accepted++;
  if (a !== b) complain(`${name}${goal === undefined ? '' : ` (${goal})`}: ${JSON.stringify(src.slice(0, 120))}\n    with its sets: ${a.slice(0, 160)}\n    without:       ${b.slice(0, 160)}`);
  return b;
};

// The shapes, each with texts the grammar accepts.
const Id = token(plus(oneOf(range('a', 'z'), range('A', 'Z'))), { identifier: true }), Number = token(plus(range('0', '9')));
const Tpl = token(seq('`', star(noneOf('`', '$')), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });
const shape = (name: string, tokens: Record<string, unknown>, rules: Record<string, unknown>, entry: unknown, more: object = {}): Grammar =>
  defineGrammar({ name, scopeName: `source.${name}`, tokens, rules, entry, ...more } as Parameters<typeof defineGrammar>[0]);
const SHAPES: [string, () => Grammar, string[]][] = [
  ['a list whose element may be empty begins with its delimiter', () => {
    const List = rule(() => [[sep(opt(Id), ','), ';']]), File = rule(() => [many(List)]);
    return shape('emptyelement', { Id }, { File, List }, File);
  }, [',a;', 'a,,b;', ',;', ';']],
  ['the delimiter is the second token of `[,`', () => {
    const List = rule(() => [['[', sep(opt(Id), ','), ']'], ['[', Number, ']']]);
    return shape('emptysecond', { Id, Number }, { List }, List);
  }, ['[,a]', '[,]', '[a,,b]', '[]', '[1]']],
  ["a word spelled like a token's name", () => {
    const Type = rule(() => [['type', 'Number'], ['Number', Id], Number]);
    return shape('wordtoken', { Id, Number }, { Type }, Type);
  }, ['type Number', 'Number x', '12']],
  ['`>>` where `>` is no operator', () => {
    const Expr: any = rule(($) => [Id, [$, op, $]]), File = rule(() => [[Expr, ';'], ['<', Id, '>', ';']]);
    return shape('composed', { Id }, { Expr, File }, File, { prec: [left('>>', '+')], composeGt: true });
  }, ['a >> b;', 'a + b;', '<a>;']],
  ["the token after a template's head is its hole's", () => {
    const Hole = rule(() => [Id, Number]), Item = rule(() => [[withHoles(Tpl, Hole), '('], [Id, '(']]), File = rule(() => [many(Item, ';')]);
    return shape('hole', { Id, Number, Tpl }, { File, Item, Hole }, File);
  }, ['`t${a}u`(;', '`t${1}`(;', '`t`(;', 'a(;']],
];
for (const [name, grammar, accepts] of SHAPES) {
  const parsers = pair(grammar());
  for (const src of accepts) if (same(name, parsers, src)[0] !== '{') complain(`${name}: ${JSON.stringify(src)} is refused without sets too`);
}

for (const c of selectedCases()) {
  const parsers = pair(c.parts ? (await import(c.path)).textDialect(c.parts) : (await import(c.path)).default);
  for (const src of [...c.accept, ...c.reject]) same(c.grammar, parsers, src);
  for (const [goal, l] of Object.entries(c.goals ?? {})) for (const src of [...l.accept, ...l.reject]) same(c.grammar, parsers, src, goal);
}
const written = inputs;

let refused = 0;
for (let seed = FROM; seed < FROM + N; seed++) {
  const spec = make(seed);
  let parsers: [Parser, Parser];
  try { parsers = pair(build(spec)); } catch { refused++; continue; }   // (a grammar the analysis refuses, by a rule of its own)
  const before = bad;
  for (const src of texts(spec, seed, 40)) same(`random grammar ${seed}`, parsers, src);
  if (bad > before && bad <= 12) console.error(`    ${JSON.stringify(spec)}`);
}
if (refused * 4 > N) complain(`${refused} of ${N} random grammars were refused: the generator draws too little`);
console.log(`${bad ? '✗' : '✓'} start sets: with them ≡ without them, on ${written} written texts and ${inputs - written} of ${N - refused} random grammars (${accepted} accepted), ${bad} different`);
process.exit(bad ? 1 : 0);
