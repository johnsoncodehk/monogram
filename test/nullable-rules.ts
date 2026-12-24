// Gate: nullable NON-ENTRY rules are rejected at definition time.
//
// The engine never returns an EMPTY match for a rule: the longest-match loop keeps an
// alternative only when it advanced (`pos > bestPos`), so a rule that can derive the empty
// string has an unreachable empty case, and a reference to it FAILS wherever it would have
// matched nothing. Written as a "filler" rule that is exactly the silent failure mode:
// `Stmt = [Filler, Ident]` with `Filler = rule(() => [[many(NL)]])` rejects a plain `a`.
// `defineGrammar` now names the rule and the fix. There is no opt-out: YAML, the one grammar
// that used to declare nullable rules, reaches its empty nodes through `opt(...)` at use sites.
//
// Run with: node test/nullable-rules.ts
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createParser } from '../src/interpreter/interpreter.ts';
import { computeNullableRules } from '../src/grammar/grammar-analysis.ts';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { defineShape, shapeCoverage, child, node } from '../src/shape.ts';
import { token, rule, defineGrammar, left, many, op, opt, plus, oneOf, range, seq, star, withHoles } from '../src/api.ts';
import type { RuleExpr } from '../src/grammar/types.ts';
import { scratchDir } from './scratch.ts';

let ok = 0, fail = 0;
const check = (label: string, cond: boolean) => { if (cond) ok++; else { fail++; console.log('  ✗', label); } };

const WS = token(plus(oneOf(' ', '\t')), { skip: true });
const IDENT = token(plus(oneOf(range('a', 'z'))), { identifier: true });
const NL = token(';', {});   // stands in for a line terminator (a real `\n` is skipped as whitespace here)

function filler(extra: object = {}) {
  const Filler = rule(() => [[many(NL)]]);                       // NULLABLE: zero or more terminators
  const Stmt = rule(() => [[Filler, IDENT, opt(',', IDENT)]]);
  const Program = rule(() => [[many(Stmt)]]);                     // the entry may be nullable
  return defineGrammar({ name: 'filler', tokens: { WS, IDENT, NL }, rules: { Filler, Stmt, Program }, entry: Program, ...extra });
}
function inlined() {
  const Stmt = rule(() => [[many(NL), IDENT, opt(',', IDENT)]]);  // the same language, filler inlined
  const Program = rule(() => [[many(Stmt)]]);
  return defineGrammar({ name: 'inlined', tokens: { WS, IDENT, NL }, rules: { Stmt, Program }, entry: Program });
}

// ── 1. defineGrammar rejects the nullable non-entry rule, by name, with the fix ──
let msg = '';
try { filler(); } catch (e) { msg = (e as Error).message; }
check('a nullable non-entry rule is rejected', msg !== '');
check('the message names the rule', msg.includes("'Filler'"));
check('the message explains the unreachable empty match', /empty match/.test(msg) && /unreachable/.test(msg));
check('the message points at the inline fix', msg.includes('many(X)'));
check('the message points at the opt() fix', msg.includes('opt(...)'));
check('the message offers no opt-out', !msg.includes('allowNullableRules'));

// So is an arm that is its own rule and maybe nothing more: the engine would take that arm without end.
{
  const own = (...tail: any[]): string => { try { const E = rule(($: any) => [IDENT, [$, ...tail]]); defineGrammar({ name: 'own', tokens: { WS, IDENT, NL }, rules: { E, Program: rule(() => [[many(E)]]) } } as any); return ''; } catch (e) { return (e as Error).message; } };
  check('an arm that begins with its own rule and can take nothing after it is refused, by name', own(many(';')).startsWith("Rule 'E': an alternative that begins with 'E' itself can match nothing after it") && own(opt(';'), many(IDENT)) !== '');
  check('one whose tail takes a token is not', own(';', many(IDENT)) === '');
}

// ── 2. A nullable ENTRY rule is fine (an empty document is handled by the driver) ──
let entryOk = true;
try { inlined(); } catch { entryOk = false; }
check('a nullable entry rule (Program = many(Stmt)) is accepted', entryOk);
const gi = inlined();
check('the inlined grammar reports no nullable non-entry rule', [...computeNullableRules(gi).nullableRules].filter(n => n !== 'Program').length === 0);
check('the inlined form parses what the filler form silently rejected', (() => { try { return createParser(gi).parse(';;a,b;c').rule === 'Program'; } catch { return false; } })());

// `entry` may be omitted (the LAST rule is then the entry, as findEntryRule resolves it): the
// exemption must follow that rule, and only that rule.
{
  let implicitOk = true;
  try {
    const Stmt = rule(() => [[IDENT]]); const Program = rule(() => [[many(Stmt)]]);
    defineGrammar({ name: 'implicit', tokens: { WS, IDENT, NL }, rules: { Stmt, Program } } as any);
  } catch { implicitOk = false; }
  check('with `entry` omitted, a nullable LAST rule is the implicit entry and is accepted', implicitOk);
  let implicitBad = false;
  try {
    const Filler = rule(() => [[many(NL)]]); const Program = rule(() => [[Filler, IDENT]]);
    defineGrammar({ name: 'implicit2', tokens: { WS, IDENT, NL }, rules: { Filler, Program } } as any);
  } catch { implicitBad = true; }
  check('with `entry` omitted, a nullable non-last rule is still rejected', implicitBad);
}

// A DECLARED `entry` that is not the last rule: every engine starts from it (not from the last
// rule), and the nullable exemption follows it. Before the entry was stored on the grammar, this
// grammar was rejected (nullable `Program` read as a non-entry rule) and, with the exemption
// lifted, parsed from `Item` in every target.
{
  const Program = rule(() => [[many(Item)]]);                     // nullable, declared FIRST
  const Item = rule(() => [[IDENT, opt(',', IDENT)]]);
  let g: any = null;
  try { g = defineGrammar({ name: 'entryfirst', tokens: { WS, IDENT, NL }, rules: { Program, Item }, entry: Program }); } catch { /* checked below */ }
  check('a nullable entry declared before other rules is accepted (the exemption follows `entry`)', g !== null);
  if (g) {
    const src = 'a,b c';   // two Items: only the entry Program derives it
    let iRule = '';
    try { iRule = createParser(g).parse(src).rule; } catch { /* rejected */ }
    check('the interpreter starts from the declared entry', iRule === 'Program');
    const file = join(scratchDir('nullable-rules'), 'entryfirst.ts');
    writeFileSync(file, emitParser(g, tsTarget));
    const m = await import(file + '?v=' + Date.now());
    let pRule: unknown = null;
    try { const r = m.parseWith(src, m.cstBuilder); pRule = r?.rule; } catch { /* rejected */ }
    check('the portable TS parser starts from the declared entry', pRule === 'Program');
    // shapeCoverage reaches rules from the declared entry: mapping only Program's arm reaches Item.
    const cov = shapeCoverage(defineShape(g, { name: 'entryfirst-ast', rules: { Program: { item: node('Program', { items: child('item') }) } } }));
    check('shapeCoverage reports the declared entry', cov.entry === 'Program');
    check('shapeCoverage reaches the rules the entry reads', cov.arms.some((a) => a.rule === 'Item' && a.reached));
  }
}

// An entry that is nothing but the empty text: the generator stopped with a TypeError.
{
  const g = defineGrammar({ name: 'nothing', tokens: { WS, IDENT }, rules: { Program: rule(() => [[]]) } } as any), file = join(scratchDir('nullable-rules'), 'nothing.ts');
  writeFileSync(file, emitParser(g, tsTarget));
  const { parse } = await import(file + '?v=' + Date.now()), reads = (f: (s: string) => any, s: string): boolean => { try { return f(s).rule === 'Program'; } catch { return false; } };
  check('an entry with one empty arm reads the empty text and no other, in both', [parse, createParser(g).parse].every((f) => reads(f, '') && !reads(f, 'a')));
}

// ── 3. What nothing reads is refused by name: a key, a RegExp for a pattern, an emit option ──
// (Node runs a grammar without type-checking it: a misspelling was dropped without a word.)
const refusal = (run: () => unknown): string => { try { run(); return ''; } catch (e) { return (e as Error).message; } };
check('a stray `allowNullableRules: true` is refused as an unknown key, and exempts nothing', refusal(() => filler({ allowNullableRules: true })).includes("grammar 'filler': unknown key 'allowNullableRules' (known: name, "));
{
  const Program = rule(() => [[many(IDENT)]]);
  const of = (tokens: object, rules: object = { Program }) => () => defineGrammar({ name: 'r', tokens, rules } as any);
  check('an unknown token key names the token', refusal(of({ WS, IDENT: token(plus(oneOf('a')), { skipp: true } as any) })).startsWith("token 'IDENT': unknown key 'skipp'"));
  check('an unknown rule key names the rule', refusal(of({ WS, IDENT }, { Program: rule(() => [IDENT], { lable: 'x' } as any) })).startsWith("rule 'Program': unknown key 'lable'"));
  check('a RegExp as a token pattern names the token', refusal(of({ WS, IDENT: token(/a+/ as any) })).startsWith("token 'IDENT': its pattern is not a token pattern"));
  check('a RegExp inside a pattern too', refusal(of({ WS, IDENT: token(plus(/a/ as any)) })).startsWith("token 'IDENT': its pattern is not a token pattern"));
  check('a token `tokens` does not list names the rule', refusal(of({ WS }, { Program })).startsWith("rule 'Program': it reads a token that `tokens` of defineGrammar does not list"));
  check('an unknown emit option names the known ones', refusal(() => emitParser(inlined(), tsTarget, { recover: true } as any)) === "emitParser: unknown option 'recover' (known: recovery, trivia, shape, checks, entries)");
  check('the target refuses it too, asked directly', refusal(() => tsTarget.emitParser(inlined(), { check: 1 } as any)).startsWith("emitParser: unknown option 'check'"));
  const Tpl = token(seq('`', star(oneOf(range('a', 'z'))), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });
  check('a token given for the rule of a template\'s holes is refused, with what to write', refusal(of({ WS, IDENT, Tpl }, { Program: rule(() => [withHoles(Tpl, IDENT as any)]) })) === 'withHoles(Tpl, …): the holes are parsed by a rule, and IDENT is none: name a rule, such as `rule(() => [IDENT])`');
  // An operator composed from `>` or `<` is read a character at a time, as long as what is read is an operator: one it can never read.
  const composed = (...ops: string[]) => { const E = rule(($: any) => [IDENT, [$, '=>', $], [$, op, $]]); const g = defineGrammar({ name: 'c', tokens: { WS, IDENT }, rules: { E }, prec: [left(...ops)], composeGt: true, composeLt: true } as any); return [refusal(() => createParser(g)), refusal(() => emitParser(g, tsTarget))]; };
  for (const [ops, says] of [
    [['>>='], "'>>=' is composed from single characters under composeGt, but its beginning '>>' is no operator: give '>>' a level in prec too, or leave the option out"],
    [['<=', '<=>'], "'<=>' is composed from single characters under composeLt, but the grammar also has '=>', which is read as one token there: '<=>' would never match. Spell one of the two another way, or leave the option out"],
    [['>in'], "'>in' is composed from single characters under composeGt, but 'i' is a letter of a word: write an operator of punctuation only, or leave the option out"],
    [['>>', '>>=', '<='], ''],
  ] as const) check(`composed ${ops.join(' ')}: ${says || 'accepted'}`, composed(...ops).every((m) => m === says));
  // The interpreter's error says where, as the emitted parsers' SyntaxError does: a lexer's and a parser's.
  const at = (src: string): unknown => { try { createParser(inlined()).parse(src); return null; } catch (e) { return (e as { offset?: unknown }).offset; } };
  check('the interpreter\'s parse error has its offset', at('a,b ,') === 4);
  check('the interpreter\'s lexer error has its offset', at('a #') === 2);
}

// ── 4. The shipped grammars have no nullable non-entry rule ──
let yaml: any = null;
for (const [name, entry] of [['typescript', 'Program'], ['javascript', 'Program'], ['html', 'Document'], ['yaml', 'Stream']] as const) {
  let g: any; let loaded = true;
  try { g = (await import(`../${name}.ts`)).default; } catch { loaded = false; }
  check(`${name}.ts still defines`, loaded);
  if (!loaded) continue;
  if (name === 'yaml') yaml = g;
  const nonEntry = [...computeNullableRules(g).nullableRules].filter(n => n !== entry);
  check(`${name} has no nullable non-entry rule`, nonEntry.length === 0);
}

// ── 5. YAML: the rules that used to be nullable keep every empty / property-only form ──
// Node, FlowNode and FlowMapEntry were rewritten to require content (FlowSeqEntry and AfterDocEnd
// followed); emptiness now comes from `opt(...)` at the use sites. The interpreter and the TS target's
// parser (its strict `parse`: a tree, or null / a lexer error) must both keep these verdicts.
if (yaml) {
  const nullableNow = computeNullableRules(yaml).nullableRules;
  for (const r of ['Node', 'FlowNode', 'FlowMapEntry', 'FlowSeqEntry', 'AfterDocEnd']) check(`yaml ${r} is non-nullable`, !nullableNow.has(r));

  const accept = [
    '&a', '!!str', '!!str &a', '&a !!str', '&a\nfoo', '&s\n- a\n- b', 'a:\n  &x\nb: c', 'key: &anchor\nb: c', '- &x\n- 1', '--- &a\n...',
    '{a:}', '{a:,}', '{a: &x}', '{&x : v}', '[&x]', '[&x, !!str]', '[!!map {a: b}, &q [1]]',
    '{}', '{a: b,}', '{a, b}', '{? a : b, ? c, ?}', '{? foo :,}', '{: v}', '{:}', '{foo\n: bar}',
    '[a: b]', '[]', '[a,]', '...', '...\n--- b', 'key:', '- ', '',
  ];
  const reject = ['&a - x', '!!t &a - x', '&a &b x', '[a,,b]', '[,a]', '{a,,b}', '{: a : b}', '{? "a" "b" : c}', '{? [a] b : c}'];
  const interp = createParser(yaml);
  const iOk = (s: string) => { try { interp.parse(s); return true; } catch { return false; } };
  const file = join(scratchDir('nullable-rules'), 'yaml.ts');
  writeFileSync(file, emitParser(yaml, tsTarget));
  const em = await import(file + '?v=' + Date.now());
  const eOk = (s: string) => { try { em.parse(s); return true; } catch { return false; } };
  for (const s of accept) check(`yaml accepts ${JSON.stringify(s)} (interpreter + emitted)`, iOk(s) && eOk(s));
  for (const s of reject) check(`yaml rejects ${JSON.stringify(s)} (interpreter + emitted)`, !iOk(s) && !eOk(s));

  // gen-textmate's flow detector reads FlowMapEntry's TOP-LEVEL literals (it does not descend into an
  // alt or a ref) for the key/value separator, so the rewrite must keep a top-level `:`.
  const topLits = (e: RuleExpr, out: string[]): string[] => {
    if (e.type === 'literal') out.push(e.value);
    else if (e.type === 'seq') e.items.forEach(x => topLits(x, out));
    else if (e.type === 'quantifier' || e.type === 'group') topLits(e.body, out);
    return out;
  };
  const fme = yaml.rules.find((r: any) => r.name === 'FlowMapEntry');
  check('yaml FlowMapEntry keeps `:` as its first top-level literal (gen-textmate flow separator)', topLits(fme.body, [])[0] === ':');
}

console.log(`\n${ok}/${ok + fail} nullable-rule checks pass${fail ? '' : ' ✓'}`);
if (fail) process.exit(1);
