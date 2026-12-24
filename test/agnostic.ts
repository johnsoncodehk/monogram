// Proof that interpreter is language-agnostic: a tiny grammar whose tokens are
// named NOTHING like TypeScript's, with no template/regex/backtick at all, run
// on the same engine. If the engine still hardcoded 'Ident'/'Template'/backtick,
// these assertions would fail.
import { token, rule, defineGrammar, alt, many, opt, sep, none, seq, plus, oneOf, range, anyChar, star, noneOf, left, op, altPattern } from '../src/api.ts';
import { tokenPatternStartsWithDecimal } from '../src/grammar/token-pattern.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import { generateLanguageConfig } from '../src/editor/gen-vscode-config.ts';
import { generateTmLanguage } from '../src/editor/gen-textmate.ts';

const Word = token(plus(range('a', 'z')), { identifier: true });   // identifier token, ASCII-only on purpose, NOT named "Ident"
const digit = range('0', '9');
const word = oneOf(range('A', 'Z'), range('a', 'z'), digit, '_');
const nonWhitespace = noneOf(oneOf('\t', '\n', '\f', '\r', ' '));
const Num = token(plus(digit));
const Program = rule(() => [many(alt(Word, Num, '+'))]);

const g = defineGrammar({ name: 'mini', tokens: { Word, Num }, rules: { Program }, entry: Program });
const { tokenize, parse } = createParser(g);

let ok = 0, fail = 0;
const check = (label: string, cond: boolean) => { cond ? ok++ : (fail++, console.log('  ✗', label)); };

// 1. Ordinary identifier → tagged with the DECLARED token name, not 'Ident'.
check("ident token named 'Word'", tokenize('foo')[0].type === 'Word');

// 1b. A literal that begins at U+0080, the first unit beyond ASCII, is read whatever the parser has read before.
{
  const p80 = createParser(defineGrammar({ name: 'u80', tokens: { Word }, rules: { Program: rule(() => [many(alt(Word, '\u0080'))]) } }));
  check('a literal at U+0080, after another character beyond ASCII', p80.tokenize('\u00fc').length === 1 && p80.tokenize('\u0080')[0]!.type === '');
}

// 2. Unicode identifier the ASCII pattern can't match → engine's Unicode fallback
//    must tag it with the DECLARED identifier name ('Word'), proving no hardcoded 'Ident'.
const uni = tokenize('Ωmega');
check("unicode fallback uses declared name", uni[0].type === 'Word' && uni[0].text === 'Ωmega');

// 3. No template token declared → a backtick is NOT specially handled (it's an
//    unexpected char), proving the template machinery is gated on the declaration.
let backtickHandled = true;
try { tokenize('`x`'); } catch { backtickHandled = false; }
check('template machinery gated off when undeclared', !backtickHandled);

// 4. The whole thing parses end-to-end on the shared engine.
check('parses on the shared engine', parse('foo + 12 + bar').rule !== undefined);

check('token-pattern decimal-start fact handles range/char-class IR',
  tokenPatternStartsWithDecimal(Num) &&
  tokenPatternStartsWithDecimal(token(plus(word))) &&
  !tokenPatternStartsWithDecimal(token(plus(nonWhitespace))) &&
  !tokenPatternStartsWithDecimal(token(plus(anyChar()))));

// 5. gen-vscode-config derives string delimiters from the `string` flag, not a
//    hardcoded JS quote set: a `~…~` string token must yield `~` (and never `"`).
const Str = token(seq('~', star(noneOf('~')), '~'), { string: true });
const StrProg = rule(() => [Word, Str]);
const gc = defineGrammar({ name: 'mini2', tokens: { Word, Str }, rules: { StrProg }, entry: StrProg });
const cfg = generateLanguageConfig(gc);
check('language-config quotes derived from grammar (~, not hardcoded \")',
  !!cfg.surroundingPairs?.some(p => p[0] === '~') && !cfg.surroundingPairs?.some(p => p[0] === '"'));

// 6. gen-textmate's `.tsx` generic-arrow ⇄ JSX-tag disambiguation skip-set derives its
//    opaque attribute-string delimiter from the `string`-flagged token too — NOT a
//    hardcoded `"`/`'`. A tiny TS-family-JSX grammar (a declared element region with `/>`/`</` tokens + `<…>`
//    generics) whose strings are `~…~` must produce a carve-out that treats `~…~`
//    as opaque (`~[^~]*~`) and never mentions `"[^"]*"`. Proves the JSX delimiter
//    derivation (jsxDisambigDelims) is data-driven, like gen-vscode-config's quotes.
const JTilde   = token(seq('~', star(noneOf('~')), '~'), { string: true });    // ← non-quote attr-string delimiter
const JSelfEnd = token(seq('/', '>'));                           // JSX self-closing tag
const JCloseTg = token(seq('<', '/'));                           // JSX close-tag opener
const JType    = rule(() => [[Word]]);
const JGeneric = rule(($: any) => [['<', sep(JType, ','), '>', '(', sep($, ','), ')']]);  // <T, U>(…) generics
const JElement = rule(() => [['<', Word, opt(JTilde), alt(JSelfEnd, ['>', JCloseTg, Word, '>'])]]); // <Tag …/> JSX
const JExpr    = rule(() => [Word, JTilde, JGeneric, JElement]);
const JProgram = rule(() => [[many(JExpr)]]);
const gj = defineGrammar({
  name: 'minijsx', scopeName: 'source.minijsx',
  tokens: { JSelfEnd, JCloseTg, JTilde, Word },
  prec: [none('<', '>')],
  rules: { JType, JGeneric, JElement, JExpr, JProgram }, entry: JProgram,
  elements: { tagOpen: '<', tagClose: '>', closeMarker: '/', closeTag: 'JCloseTg', selfClose: 'JSelfEnd', hole: { open: '{', close: '}' }, name: 'jsx' },  // the declared element region
});
const jbegin = generateTmLanguage(gj).repository['jsx-element-in-expression']?.begin ?? '';
check('gen-textmate JSX disambiguation skip-set quotes derived from grammar (~, not hardcoded \")',
  jbegin.includes('~[^~]*~') && !jbegin.includes('"[^"]*"') && !jbegin.includes("'[^']*'"));

// 7. gen-textmate's `.tsx` generic-arrow confirm (#arrow-type-parameters' arrowParamShape)
//    reads the arrow PARAM-LIST delimiters from the arrow rule's own
//    `'(' sep(Param,',') ')' … '=>'` (detectArrowParamDelims) — NOT a hardcoded `(`.
//    A TS-family-JSX grammar whose arrow params are delimited by `⟨…⟩` (with a
//    type-param-bearing declaration so #arrow-type-parameters is emitted at all)
//    must produce a confirm that uses `⟨`/`⟩` and never a literal `\(`. Proves the
//    param-paren derivation is data-driven; the curated param-shape TAIL
//    (`\.\.\.`, `[:,?]`, `[{\[]`, `$`) stays literal on purpose (it is a deliberately
//    NARROWED subset of FIRST(Param), which the shared CFG rule cannot express).
const AType  = rule(() => [[Word]]);
const ATP    = rule(() => [['<', sep(AType, ','), '>']]);                         // <T,> generic delimiters
const AParam = rule(() => [[Word, opt(':', AType)]]);
const ADecl  = rule(() => [['fn', Word, opt(ATP), '⟨', sep(AParam, ','), '⟩', '{', '}']]); // decl w/ type-params
const AArrow = rule(() => [[opt(ATP), '⟨', sep(AParam, ','), '⟩', '=>', Word]]);  // arrow, params in ⟨…⟩
const ACall  = rule(() => [[Word, '<', sep(AType, ','), '>', '⟨', sep(Word, ','), '⟩']]); // generic-call confirm
const AAttr  = rule(() => [[Word, opt('=', Word)]]);
const AElem  = rule(() => [['<', Word, many(AAttr), alt(JSelfEnd, ['>', JCloseTg, Word, '>'])]]); // JSX tag
const AExpr  = rule(() => [Word, ACall, AArrow, AElem]);
const AStmt  = rule(() => [ADecl, AExpr]);
const AProg  = rule(() => [[many(AStmt)]]);
const ga = defineGrammar({
  name: 'angjsx', scopeName: 'source.angjsx',
  tokens: { JSelfEnd, JCloseTg, Word },
  prec: [none('<', '>')],
  scopes: { 'storage.type.function': ['fn'] },  // so `fn` is a detected declaration keyword
  rules: { AType, ATP, AParam, ADecl, AArrow, ACall, AAttr, AElem, AExpr, AStmt, AProg }, entry: AProg,
  elements: { tagOpen: '<', tagClose: '>', closeMarker: '/', closeTag: 'JCloseTg', selfClose: 'JSelfEnd', hole: { open: '{', close: '}' }, name: 'jsx' },  // the declared element region
});
const abegin = generateTmLanguage(ga).repository['arrow-type-parameters']?.begin ?? '';
check('gen-textmate arrow-param confirm parens derived from arrow rule (⟨⟩, not hardcoded `(`)',
  abegin.includes('⟨') && abegin.includes('⟩') && !abegin.includes('\\('));

// 8. gen-textmate's `.tsx` NO-COMMA generic-arrow disambiguator reads the CONSTRAINT
//    keyword off the type-PARAM rule (`opt('extends', Type)` in TS), NOT a hardcoded
//    `extends`. A single no-comma type-param `<T extends X>(…)=>` is a generic arrow
//    (vs JSX) precisely because of that keyword. A TS-family-JSX grammar whose
//    type-param rule's constraint keyword is `subtypeof` (and whose type-ARGUMENT
//    rule has its OWN `opt('is', …)` predicate, which must NOT be mistaken for a
//    constraint) must produce a guard mentioning `\bsubtypeof\b` and NEVER `\bextends\b`
//    nor `\bis\b`. Proves the keyword derivation is data-driven and scoped to the
//    param rule, not the type-arg rule.
const CType   = rule(() => [[Word, opt('is', Word)]]);                            // type, with an `is` predicate
const CTParam = rule(() => [[Word, opt('subtypeof', CType)]]);                    // type-PARAM: name + constraint
const CTP     = rule(() => [['<', sep(CTParam, ','), '>']]);                      // <T subtypeof X,> type-param list
const CParam  = rule(() => [[Word, opt(':', CType)]]);
const CDecl   = rule(() => [['fn', Word, opt(CTP), '(', sep(CParam, ','), ')', '{', '}']]); // decl w/ type-params (emits arrow-type-parameters)
const CArrow  = rule(() => [[opt(CTP), '(', sep(CParam, ','), ')', '=>', Word]]); // arrow w/ type-params
const CCall   = rule(() => [[Word, '<', sep(CType, ','), '>', '(', sep(Word, ','), ')']]); // generic-call (type-ARGS use CType)
const CAttr   = rule(() => [[Word, opt('=', Word)]]);
const CElem   = rule(() => [['<', Word, many(CAttr), alt(JSelfEnd, ['>', JCloseTg, Word, '>'])]]);
const CExpr   = rule(() => [Word, CCall, CArrow, CElem]);
const CStmt   = rule(() => [CDecl, CExpr]);
const CProg   = rule(() => [[many(CStmt)]]);
const gc2 = defineGrammar({
  name: 'conjsx', scopeName: 'source.conjsx',
  tokens: { JSelfEnd, JCloseTg, Word },
  prec: [none('<', '>')],
  scopes: { 'storage.type.function': ['fn'] },  // so `fn` is a detected declaration keyword
  rules: { CType, CTParam, CTP, CParam, CDecl, CArrow, CCall, CAttr, CElem, CExpr, CStmt, CProg }, entry: CProg,
  elements: { tagOpen: '<', tagClose: '>', closeMarker: '/', closeTag: 'JCloseTg', selfClose: 'JSelfEnd', hole: { open: '{', close: '}' }, name: 'jsx' },  // the declared element region
});
// BOTH sides of the disambiguation must carry the DERIVED keyword: the positive
// #arrow-type-parameters begin guard AND the inverse JSX-trigger carve-out.
const ctm = generateTmLanguage(gc2);
const cbegin = ctm.repository['arrow-type-parameters']?.begin ?? '';
const ccarve = ctm.repository['jsx-element-in-expression']?.begin ?? '';
const kwOk = (s: string) => s.includes('\\bsubtypeof\\b') && !s.includes('\\bextends\\b') && !s.includes('\\bis\\b');
check('gen-textmate no-comma constraint keyword derived from type-param rule (subtypeof, not hardcoded `extends`/`is`)',
  kwOk(cbegin) && kwOk(ccarve));

// Element regions are grammar data: a toy markup with `[name]…[!name]` elements, `name!]`
// self-close, `( … )` holes and `Prose` text: none of JSX's characters or names. The region
// lexes its text and its own tokens by their DECLARED names, and a grammar that declares no
// `typeParameters` gets no type-parameter rewind in its emitted lexer.
{
  const Prose = token(plus(noneOf('[', ']', '(', ')')));
  const Shut = token(seq('[', '!'));
  const Solo = token(seq('!', ']'));
  const RHole = rule(() => [['(', Word, ')']]);
  const RChild = rule(() => [RElem, RHole, Prose]);
  const RElem = rule(() => [['[', Word, Solo], ['[', Word, ']', many(RChild), Shut, Word, ']']]);
  const RProg = rule(() => [[many(RElem)]]);
  const gr = defineGrammar({
    name: 'bracketmarkup', tokens: { Word, Prose, Shut, Solo }, rules: { RHole, RChild, RElem, RProg }, entry: RProg,
    elements: { tagOpen: '[', tagClose: ']', closeMarker: '!', text: 'Prose', closeTag: 'Shut', selfClose: 'Solo', hole: { open: '(', close: ')' } },
  });
  const pr = createParser(gr);
  const toks = pr.tokenize("[p]it's 50% & <b> (x) {y}[q!][!p]");
  check('element region: text lexed as the declared text token', toks.some((t) => t.type === 'Prose' && t.text === "it's 50% & <b> "));
  check('element region: close / self-close tokens by their declared names', toks.some((t) => t.type === 'Shut') && toks.some((t) => t.type === 'Solo'));
  check('element region: parses on the shared engine', pr.parse("[p]it's (x)[q!][!p]").rule !== undefined);

  // The same toy with CODE children: no text token, so an element's children are lexed by the
  // ordinary scan (here `Word`s and `(…)` holes), while `[!` / `!]` stay region tokens.
  const CElem = rule(() => [['[', Word, Solo], ['[', Word, ']', many(alt(CElem, RHole, Word)), Shut, Word, ']']]);
  const CProg = rule(() => [[many(CElem)]]);
  const gc = defineGrammar({
    name: 'bracketcode', tokens: { Word, Shut, Solo }, rules: { RHole, CElem, CProg }, entry: CProg,
    elements: { tagOpen: '[', tagClose: ']', closeMarker: '!', closeTag: 'Shut', selfClose: 'Solo', hole: { open: '(', close: ')' } },
  });
  const pc = createParser(gc);
  const ctoks = pc.tokenize('[p] one two (x) [q!] [!p]');
  check('element region, code children: children lexed by the ordinary scan', ctoks.filter((t) => t.type === 'Word').map((t) => t.text).join(' ') === 'p one two x q p');
  check('element region, code children: close / self-close tokens by their declared names', ctoks.some((t) => t.type === 'Shut') && ctoks.some((t) => t.type === 'Solo'));
  check('element region, code children: parses on the shared engine', pc.parse('[p] one (x) [q!] [!p]').rule !== undefined);
  check('element region, code children: `[!` outside an element is no token', (() => { try { pc.tokenize('[!p]'); return false; } catch { return true; } })());

  // Raw-text elements by declared names: `[code]…[!code]` in any case (`ignoreCase`), `[pre]`
  // only in its own case; the body is one `Verbatim` token, the close tag lexed after it.
  // Tag names in both cases (`[CODE]`), so this toy's identifier pattern takes upper case itself: an
  // ASCII character the pattern refuses starts no identifier (the Unicode fallback begins beyond ASCII).
  const VWord = token(plus(oneOf(range('a', 'z'), range('A', 'Z'))), { identifier: true });
  const Verbatim = token(plus(anyChar()));
  const VHole = rule(() => [['(', VWord, ')']]);
  const VElem = rule(() => [['[', VWord, Solo], ['[', VWord, ']', many(alt(VElem, VHole, VWord, Verbatim)), Shut, VWord, ']']]);
  const VProg = rule(() => [[many(VElem)]]);
  const gv = defineGrammar({
    name: 'bracketraw', tokens: { VWord, Shut, Solo, Verbatim }, rules: { VHole, VElem, VProg }, entry: VProg,
    elements: { tagOpen: '[', tagClose: ']', closeMarker: '!', closeTag: 'Shut', selfClose: 'Solo', hole: { open: '(', close: ')' },
      rawText: [{ tags: ['code'], token: 'Verbatim', ignoreCase: true }, { tags: ['pre'], token: 'Verbatim' }] },
  });
  const pv = createParser(gv);
  const raw = (s: string) => pv.tokenize(s).filter((t) => t.type === 'Verbatim').map((t) => t.text);
  check('raw text: the body is one declared token, holes and tags inside it verbatim', raw('[a][code] x [b] (c) [!code][!a]').join('|') === ' x [b] (c) ');
  check('raw text, ignoreCase: `[CODE]…[!Code]` closes in any case', raw('[CODE]y[!Code]').join('|') === 'y');
  check('raw text, exact case: `[pre]` body runs past `[!PRE]` to `[!pre]`', raw('[pre]z[!PRE]w[!pre]').join('|') === 'z[!PRE]w');
  check('raw text: a name not declared raw keeps code children', raw('[p] q [!p]').length === 0);
  check('raw text: parses on the shared engine', pv.parse('[a][code] x [b] [!code] w [!a]').rule !== undefined);
}

{
  // Slash forms: one candidate reads a slash in both forms, the second time back in the form the
  // best already read. Stmt's first candidate reads `p / a /b ;` as division; the second one's
  // `opt` reads the slash as a regex (`/ a /b`, kept by the Expr it ran), fails at `!`, and then
  // reads the slash as division again. Its stream equals the best's, so the two never read one
  // slash in two forms: no conflict (a least-demanded-offset test saw one and rejected the text).
  const Id = token(seq(range('a', 'z'), star(range('a', 'z'))), { identifier: true });
  const Rx = token(seq('/', noneOf('/', '\n'), star(noneOf('/', '\n')), '/', star(range('a', 'z'))), {
    regex: true, regexContext: { divisionAfterTypes: ['Id'], divisionAfterTexts: [')'], regexAfterTexts: [], regexAfterParenKeywords: [], memberAccessTexts: [], postfixAfterValueTexts: [] },
  });
  const SExpr = rule(($) => [Id, Rx, ['(', $, ')'], [$, op, $]]);
  const SStmt = rule(() => [[SExpr, ';'], [opt(Id, SExpr, '!'), SExpr, ';']]);
  const SProg = rule(() => [many(SStmt)]);
  const gs = defineGrammar({ name: 'slashflip', tokens: { Id, Rx }, prec: [left('/')], rules: { SExpr, SStmt, SProg }, entry: SProg });
  const ps = createParser(gs);
  check('slash forms: a slash read back in the best\'s form is no conflict', (() => { try { ps.parse('p / a /b ;'); return true; } catch (e) { console.log('   ', String(e)); return false; } })());
  check('slash forms: the regex reading still parses', (() => { try { ps.parse('p /a/ ! q ;'); return true; } catch { return false; } })());
}

// 9. Two different rules that claim one role do not merge: the first has the role for its key, the other has letters
//    behind it. Two escapes, each of six string tokens so that it is shared, both "string escape sequence".
{
  const hex = oneOf(range('0', '9'), range('a', 'f'), range('A', 'F'));
  const quoted = (q: string, esc: any) => seq(q, star(altPattern(noneOf(q, '\\'), esc)), q);
  const long = (c: string) => seq(c, hex, hex, hex, hex, hex, hex, hex, hex);
  const bytes = seq('\\', long('x')), points = seq('\\', long('u'));
  const tokens: Record<string, ReturnType<typeof token>> = {};
  for (const [i, open] of [...'abcdefghijkl'].entries()) {
    const esc = i < 6 ? bytes : points;
    tokens[`S${open}`] = token(seq(open, quoted("'", esc)), { string: true, escape: esc, scope: 'string.quoted' });
  }
  const EProg = rule(() => [many(alt(Word, ...Object.values(tokens)))]);
  const ge = defineGrammar({ name: 'twoescapes', tokens: { Word, ...tokens }, rules: { EProg }, entry: EProg });
  const keys = Object.keys(generateTmLanguage(ge).repository).filter((k) => k.startsWith('string-escape-sequence'));
  check(`one role, two rules: two keys, one with letters (${keys.join(' ')})`, keys.length === 2 && keys.includes('string-escape-sequence') && keys.some((k) => /^string-escape-sequence-[a-z]{4}$/.test(k)));
}

console.log(fail === 0 ? `\n${ok}/${ok} agnosticism checks pass — engine has no TS-specific token assumptions` : `\n${fail} FAILED`);
process.exit(fail === 0 ? 0 : 1);
