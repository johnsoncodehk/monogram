// Gate: the interpreter reads a text alike before and after it keeps what each kind of token can start
// (src/interpreter/interpreter.ts, "What a kind of token can start, kept"). The interpreter is the oracle of every emitted
// parser: an answer kept under a key that leaves out something the test reads would refuse a text whose tokens merely
// look alike, but only in a parser that has read enough before it, and every parity gate would then ask the emitted
// parsers for the same fault.
// The same for the RESULT of a rule (MONOGRAM_MEMO): the first parser never keeps one but of an operator rule or a left-recursive one, the other
// keeps every rule's from the start, which a parser does by itself only for a rule it reads again.
//
// Every grammar of test/portable-cases.ts, on its lists, its parity corpus (generated inputs, one-token mutants, token
// edges), a seeded mutation corpus, and a stride of the tsc conformance corpus and test262 where they are present. One
// parser never keeps an answer (MONOGRAM_KEEP_FROM=Infinity), the other from its first text on (0). Tree or error text,
// offset and farthest place included, must be equal.
//
// On the same texts, the ends of the tokens the lexer reads by a table and a loop instead of their regex (lexer.ts runOf: a
// class, then a class repeated): at every place where one of the two begins, both must end alike. A few patterns that are
// nearly of that shape stand beside the grammars' tokens, so a wider shape than the loop can read is seen too.
// (Not seen: a runOf that lets a lazy repeat in. Its table is then asked of a regex that stops after one character, so the
// loop stops there too. runOf refuses it by the pattern.)
//   node test/kept-starts.ts [--files=<per corpus, 150>] [--grammars=a,b]
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { defineGrammar, left, many, noneOf, notFollowedBy, oneOf, op, opt, plus, range, repeat, rule, seq, star, token } from '../src/api.ts';
import { tokenPatternSource } from '../src/grammar/token-pattern.ts';
import type { Grammar, TokenPattern } from '../src/grammar/types.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import { compileTokenizer, lexSpecOf, runEnd, runOf } from '../src/interpreter/lexer.ts';
import { mutationCorpus } from './mutation-corpus.ts';
import { type Tok } from './parity-corpus.ts';
import { type Case, canon, errText, parityCorpus, selectedCases } from './portable-harness.ts';

const FILES = +(process.argv.find((a) => a.startsWith('--files='))?.slice(8) ?? 150);
const strideOf = (dir: string, ext: RegExp): string[] => {
  if (!existsSync(dir)) return [];
  const all = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => ext.test(f)).sort(), step = Math.max(1, Math.floor(all.length / FILES));
  return all.filter((_, i) => i % step === 0).map((f) => readFileSync(join(dir, f), 'utf8'));
};
const WIDE: Record<string, () => string[]> = {
  typescript: () => strideOf('/tmp/ts-repo/tests/cases/conformance', /(?<!\.d)\.ts$/),
  typescriptreact: () => strideOf('/tmp/ts-repo/tests/cases/conformance', /\.tsx$/),
  javascript: () => strideOf('/tmp/test262/test/language', /\.js$/),
};

// An operand that took too much is read again and must stop before the separator (matchMixfixLed): the token there has a next
// one that the tests are told is none. In the grammars below the first reading has always asked the same question before
// it. Here it has not: `Pair` takes `b : c`, so `Tail` is asked at `b` in the second reading only, where the alternative
// with `:` cannot start. The next text asks it where it can. Both are read, in this order, and a third time by a parser as
// it ships, after a text long enough that it keeps answers.
const Ident = token(plus(range('a', 'z')), { identifier: true }), Num = token(plus(range('0', '9')));
const Pair = rule(() => [[Ident, ':', Ident]]), Tail = rule(() => [Ident, [Ident, ':', Num]]);
const Expr = rule(($) => [Ident, Num, ['#', opt(Pair), opt(Tail)], [$, op, $], [$, '?', $, ':', $]]), File = rule(() => [many(Expr, ';')]);
const reread = { grammar: defineGrammar({ name: 'reread', scopeName: 'source.reread', tokens: { Ident, Num }, prec: [left('+')], rules: { File, Expr, Pair, Tail }, entry: File }), texts: ['a ? # b : c;', '# b : 1;'] };

const az = range('a', 'z'), NEAR: TokenPattern[] = [plus(az), seq(az, star(oneOf(az, range('0', '9'), '_'))), plus(noneOf(' ', ';')), repeat(az, 1, 3), plus(az, { greedy: false }), seq(az, star(az), notFollowedBy(':')), seq(az, star(az), 'c'), seq(az, star('bc'))];
let ends = 0, badEnds = 0;
const runsOf = (patterns: TokenPattern[]) => patterns.flatMap((pattern) => { const re = new RegExp(`(?:${tokenPatternSource({ pattern })})`, 'y'), run = runOf(pattern, re); return run === null ? [] : [{ re, run }]; });
function sameEnds(name: string, runs: ReturnType<typeof runsOf>, src: string): void {
  for (const { re, run } of runs) for (let at = 0; at < src.length; at++) {
    const end = runEnd(run, src, at);
    re.lastIndex = at;
    const want = re.test(src) ? re.lastIndex : -1;
    if (end >= 0) ends++;
    // (-1 leaves the answer to the regex: right where it finds nothing, and where a character beyond ASCII is in the way)
    if (end !== want && !(end < 0 && /[^\0-\x7f]/.test(src.slice(at, want + 1))) && ++badEnds <= 12) console.error(`✗ ${name}: ${re.source} in ${JSON.stringify(src.slice(at, at + 40))}: the loop ends at ${end - at}, the regex at ${want - at}`);
    if (want > at) at = want - 1;
  }
}
for (const src of ['abcdefgh: ab_c9 abab abc;', 'ab\u00fcc d\u00fc', 'z', '9a A_ a-b abcbc']) sameEnds('a pattern near the shape', runsOf(NEAR), src);

let inputs = 0, accepted = 0, bad = 0;
const cases: { name: string; grammar: Grammar; c?: Case }[] = [{ name: 'reread', grammar: reread.grammar }];
for (const c of selectedCases()) cases.push({ name: c.grammar, grammar: c.parts ? (await import(c.path)).textDialect(c.parts) : (await import(c.path)).default, c });
for (const { name, grammar, c } of cases) {
  const made = (from: string) => { process.env.MONOGRAM_KEEP_FROM = from; process.env.MONOGRAM_MEMO = from === '0' ? 'all' : 'none'; try { return createParser(grammar); } finally { delete process.env.MONOGRAM_KEEP_FROM; delete process.env.MONOGRAM_MEMO; } };
  const never = made('Infinity'), always = made('0');
  const tokenize = compileTokenizer(lexSpecOf(grammar)) as (s: string) => Tok[];
  const runs = runsOf(grammar.tokens.map((t) => t.pattern));
  const run = (src: string, goal?: string): void => {
    sameEnds(name, runs, src);
    const [a, b] = [never, always].map((p) => { try { return canon(p.parse(src, goal === undefined ? undefined : { goal })); } catch (e) { const { offset, at } = e as { offset?: number; at?: number }; return `${errText(e)} @${offset} ${at}`; } });
    inputs++;
    if (a![0] === '{') accepted++;
    if (a !== b && ++bad <= 12) console.error(`✗ ${name}${goal === undefined ? '' : ` (${goal})`}: ${JSON.stringify(src.slice(0, 120))}\n    before: ${a!.slice(0, 160)}\n    after:  ${b!.slice(0, 160)}`);
  };
  if (c === undefined) {
    const before = accepted;
    for (const src of reread.texts) run(src);
    const shipped = createParser(grammar);
    for (const src of ['a + 1;\n'.repeat(1000), ...reread.texts]) { inputs++; try { shipped.parse(src); accepted++; } catch (e) { bad++; console.error(`✗ ${name}: a parser as it ships refuses ${JSON.stringify(src.slice(0, 40))}: ${errText(e)}`); } }
    if (accepted - before !== 2 * reread.texts.length + 1) { bad++; console.error(`✗ ${name}: its texts are to be accepted, or they ask nothing`); }
    continue;
  }
  const own = [...c.accept, ...c.reject];
  for (const src of new Set([...own, ...parityCorpus({ c, grammar, tokenize }).map((i) => i.src), ...mutationCorpus(grammar, tokenize, c.accept, 4, 1), ...(WIDE[c.grammar]?.() ?? [])])) run(src);
  for (const [goal, l] of Object.entries(c.goals ?? {})) for (const src of [...l.accept, ...l.reject]) run(src, goal);
}
console.log(`${bad ? '✗' : '✓'} a parser that keeps what can start ≡ one that does not: ${inputs} texts (${accepted} accepted), ${bad} different`);
console.log(`${badEnds ? '✗' : '✓'} a token read by the loop ≡ by its regex: ${ends} ends, ${badEnds} different`);
process.exit(bad || badEnds || ends === 0 ? 1 : 0);
