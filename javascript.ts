// JavaScript grammar for Monogram — the STANDALONE BASE of the ECMAScript family.
//
// JavaScript is the syntactic SUBSET of TypeScript (TS = JS + a type layer), so
// this file owns the shared, type-free ECMAScript *vocabulary* — the token set,
// the `notReserved`/`notReservedExpr` reserved-word guards, the precedence ladder
// (`ecmaPrec`), and the JS scope map (`jsScopes`) — and exports it. The TS grammar
// (the sibling superset file) then imports that vocabulary and EXTENDS it with the
// type layer. The dependency runs subset → superset only: this file imports nothing
// from the TS grammar (it has no type knowledge) and must stand alone — its only
// imports are the engine's combinator API and the JSX layer (jsx.ts, which reads no grammar file).
//
// The rules are NOT shared either direction: combinator rules bind their
// references at definition time, so a JS rule must reference the OTHER JS rule
// consts — it can't reuse TS's rule objects (and vice-versa). Each file therefore
// keeps its own rule consts; only the vocabulary above is shared.
//
// This grammar is the TS grammar with every type construct removed: no type
// annotations, type parameters/arguments, `interface`/`type`/`enum`/`namespace`/
// `declare`/`module`-as-type declarations, `as`/`satisfies`/`<T>`-cast/non-null
// (`!`) expressions, and no type-optional `?` on params/members. Everything that
// is real JavaScript is kept: functions/arrows/classes (static, async, accessor,
// get/set, generators, private `#x`, static blocks), the full expression and
// operator set (`??`, `?.`, `**`, optional chaining), destructuring, template
// literals (tagged + interpolated), regex, every module import/export VALUE form,
// control flow, numeric literals, and Stage-3 decorators on classes.

import {
  token, rule, defineGrammar,
  left, right, none, noUnaryLhs, operandsAt, lhsAssignTarget, prefixAssignTarget, postfixAssignTarget,
  op, prefix, postfix, sameLine,
  sep, opt, many, many1, alt, not, capExpr, aboveLevel, treeSitterRelax, arm, field,
  ctx, when, cooked,
  altPattern, optPattern, seq, oneOf, noneOf, range, anyChar, star, plus, repeat, notFollowedBy, start,
  type Element, type Alternative,
} from './src/api.ts';
import { withJsx } from './jsx.ts';

// ── Contexts (docs/GRAMMAR.md "Contexts" and "Goals") ──
// The parameters both grammars read: [Await], [Yield], [In], and `syncFn`, set where `await` is no
// operator (a non-async function body; a Script's top level), TRANSITIONAL for the reading with no goal
// (src/grammar/grammar-utils.ts). Each is its value with no goal named.
export const jsParams = { await: false, yield: false, syncFn: false, in: true } as const;
// A function's parameters and body (FormalParameters[?Yield, ?Await], FunctionBody[?Yield, ?Await];
// what they hold is [+In]): each kind fixes every parameter. `syncFn` holds where `await` is no
// operator.
export const fnEqs = {
  plain: { await: false, yield: false, syncFn: true, in: true },
  generator: { await: false, yield: true, syncFn: true, in: true },
  async: { await: true, yield: false, syncFn: false, in: true },
  asyncGenerator: { await: true, yield: true, syncFn: false, in: true },
} as const;
export const fnCtx = {
  plain: (...items: Element[]) => ctx(fnEqs.plain, ...items),
  generator: (...items: Element[]) => ctx(fnEqs.generator, ...items),
  async: (...items: Element[]) => ctx(fnEqs.async, ...items),
  asyncGenerator: (...items: Element[]) => ctx(fnEqs.asyncGenerator, ...items),
};
// An arrow's body: ConciseBody[?In] (it keeps the reference's [In]: `for (x => x in y;;)` has no
// parse), [~Yield], and [Await] as the arrow's.
export const arrowBodyCtx = {
  plain: (...items: Element[]) => ctx({ await: false, yield: false, syncFn: true }, ...items),
  async: (...items: Element[]) => ctx({ await: true, yield: false, syncFn: false }, ...items),
};
// JavaScript's own parameters (TypeScript declares neither: tsc's parser reads `return` and the module
// items everywhere): [Return] (a function body is [+Return], a class static block [~Return]); `module`,
// where the module items and `import.meta` exist, set by the goals only (a goal-only parameter: the
// goal word, docs/GRAMMAR.md "Goals"). With no goal named both hold: `return` and the module items at the top.
const jsOwnParams = { return: true, module: true } as const;
const jsFnCtx = {
  plain: (...items: Element[]) => ctx({ ...fnEqs.plain, return: true }, ...items),
  generator: (...items: Element[]) => ctx({ ...fnEqs.generator, return: true }, ...items),
  async: (...items: Element[]) => ctx({ ...fnEqs.async, return: true }, ...items),
  asyncGenerator: (...items: Element[]) => ctx({ ...fnEqs.asyncGenerator, return: true }, ...items),
};
const jsArrowBodyCtx = {
  plain: (...items: Element[]) => ctx({ await: false, yield: false, syncFn: true, return: true }, ...items),
  async: (...items: Element[]) => ctx({ await: true, yield: false, syncFn: false, return: true }, ...items),
};
// ClassStaticBlockStatementList: StatementList[~Yield, +Await, ~Return].
const staticBlockCtx = (...items: Element[]) => ctx({ ...fnEqs.async, return: false }, ...items);
// A module item exists where `module` holds, and so does `import.meta` (an early error outside a Module).
// Each tests it after its first token: a test before it would leave the rule's first-token dispatch
// nothing to predict.
const moduleOnly = when('+module');
// The goals (docs/GRAMMAR.md "Goals"): a Script (ScriptBody: StatementList[~Yield, ~Await, ~Return]), a
// Module (ModuleItemList[~Yield, +Await, ~Return]) and CommonJS, which Node runs as a non-async
// function's body: Script's `await`, no module items or `import.meta`, [+Return].
const jsGoals = {
  script: { syncFn: true, return: false, module: false },
  module: { await: true, return: false },
  commonjs: { syncFn: true, module: false },
} as const;
// [+In]: what the spec reads with `in` allowed whatever the reference's [In] (an expression in
// brackets, a template substitution, a property, a conditional's middle operand, a block).
export const inCtx = (...items: Element[]) => ctx({ in: true }, ...items);
// [~In]: a for-head's first expression or initializer (`for (a in b;;)` reads no `in` operator).
export const noInCtx = (...items: Element[]) => ctx({ in: false }, ...items);

// Build the four async×generator arms of a `function` form, routing each arm's params
// and body to its [Await]/[Yield] family: plain resets to none, generator -> yield,
// async -> await, async-generator -> both. `nameParts` is spread in after `function`
// (and `*` for the generator arms); `body` is the function body element. `async` and
// `function` share a line (`async [no LineTerminator here] function`): after a line break
// `async` is an identifier and `function` begins the next statement. Param/Block
// resolve at thunk-eval time (defined below), so this is safe to call inside a rule().
// `ownNameCtx`: a function expression's name is read in the function's own context (15.2
// `FunctionExpression : function BindingIdentifier[~Yield, ~Await]opt`, 15.5 `function *
// BindingIdentifier[+Yield, ~Await]opt`, ...), a declaration's in the enclosing one.
function fnArms(nameParts: Element[], body: Element, ownNameCtx = false) {
  const name = (kind: keyof typeof jsFnCtx) => ownNameCtx ? [jsFnCtx[kind](...nameParts)] : nameParts;
  return [
    arm('function_', 'function', ...name('plain'), '(', sep(jsFnCtx.plain(field('parameter', Param)), ','), ')', jsFnCtx.plain(field('body', body))),
    arm('generator', 'function', field('asterisk', '*'), ...name('generator'), '(', sep(jsFnCtx.generator(field('parameter', Param)), ','), ')', jsFnCtx.generator(field('body', body))),
    arm('asyncFunction', field('asyncKeyword', 'async'), sameLine, 'function', ...name('async'), '(', sep(jsFnCtx.async(field('parameter', Param)), ','), ')', jsFnCtx.async(field('body', body))),
    arm('asyncGenerator', field('asyncKeyword', 'async'), sameLine, 'function', field('asterisk', '*'), ...name('asyncGenerator'), '(', sep(jsFnCtx.asyncGenerator(field('parameter', Param)), ','), ')', jsFnCtx.asyncGenerator(field('body', body))),
  ];
}

// How a statement ends (ECMAScript 12.10, Automatic Semicolon Insertion; tsc's parseSemicolon):
// a `;`, or nothing when the next token is on a later line, is `}`, or is the end of the input
// (`not(sameLine)` holds there too). A same-line token can not end it, so two statements on one
// line need a `;` between them. A statement or declaration that ends in a block needs nothing.
// The one definition, for both grammars: TypeScript's declarations and members end this way too.
export const asi = () => alt([';'], [not(sameLine)], [not(not('}'))]);

// ── Tokens ──

// IdentifierName, ASCII + `\u`-escape forms. The `\uXXXX` / `\u{cp}` alternatives let an
// identifier (or a private `#name`) spell any character via an escape — e.g. `\u{6F}_` or
// `#\u{6F}_` — which the spec permits anywhere an IdentifierStart/Part is allowed. Non-ASCII
// *literal* identifier characters (`℘`, accented letters, ZWNJ/ZWJ, combining marks) are matched
// by the lexer's Unicode ID_Start/ID_Continue fallback instead (no /u flag is compiled here —
// YAML's token patterns use escapes that /u rejects — so \p{…} cannot live in these patterns).
const digit = range('0', '9');
const hexDigit = oneOf(digit, range('A', 'F'), range('a', 'f'));
const idStart = oneOf(range('a', 'z'), range('A', 'Z'), '_', '$');
const idCont = oneOf(range('a', 'z'), range('A', 'Z'), digit, '_', '$');
const lineTerminator = oneOf('\n', '\r', '\u2028', '\u2029');
const hspace = oneOf(' ', '\t');
const uEsc = altPattern(seq('\\u', repeat(hexDigit, 4, 4)), seq('\\u{', plus(hexDigit), '}'));
const identStart = altPattern(idStart, uEsc);
const identPart = altPattern(idCont, uEsc);
const numericTailGuard = notFollowedBy(oneOf(range('0', '9'), range('A', 'Z'), range('a', 'z'), '_', '$', '\\'));
const digits = seq(plus(digit), star(seq('_', plus(digit))));
// (a name in capitals is drawn as a constant wherever it is read, as VS Code's grammars draw it)
const Ident        = token(seq(identStart, star(identPart)), {
  identifier: true,
  spelled: { pattern: seq(range('A', 'Z'), star(oneOf(range('A', 'Z'), digit, '_', '$'))), scope: 'variable.other.constant' },
});
// Numeric tokens end with `(?![0-9A-Za-z_$\\])`: the spec rule that a numeric literal
// may not be immediately followed by an IdentifierStart or DecimalDigit. Without it,
// `0b2`/`0B1102110`/`0o81010` would munch a valid prefix (`0b1`, `0B110`) and leave the
// rest as a second token, so the file parses as two statements instead of being rejected.
// With it the bad literal matches no token and the lexer throws — the correct rejection.
// (ASCII IdentifierStart + `\` for `\u`-escapes; the lexer compiles patterns without the
// /u flag so \p{L} is unavailable, and every affected conformance case is ASCII.)
// Radix literals may carry a trailing `n` BigInt suffix (`0x5an`/`0o17n`/`0b101n`); the `n` is
// only valid here (radix forms have no fractional part), so it lives on each radix token rather
// than on the decimal `BigInt_` below. The shared `(?!IdentifierStart|DecimalDigit)` tail still
// rejects a stray trailing identifier (`0x5anabc`).
const HexNumber    = token(seq('0', oneOf('x', 'X'), plus(hexDigit), star(seq('_', plus(hexDigit))), optPattern('n'), numericTailGuard), { scope: 'constant.numeric.hex' });
const OctalNumber  = token(seq('0', oneOf('o', 'O'), plus(range('0', '7')), star(seq('_', plus(range('0', '7')))), optPattern('n'), numericTailGuard), { scope: 'constant.numeric.octal' });
const BinaryNumber = token(seq('0', oneOf('b', 'B'), plus(oneOf('0', '1')), star(seq('_', plus(oneOf('0', '1')))), optPattern('n'), numericTailGuard), { scope: 'constant.numeric.binary' });
// DecimalLiteral, including the leading-dot form (`.5`, `.0e1`): an integer part with optional
// fraction/exponent, OR a bare fraction `.digits` with optional exponent. Same trailing guard.
// Scope is set explicitly (not inferred from a `[0-9]`-leading pattern) because the leading-dot
// alternative makes the pattern start with `(?:` — gen-textmate's decimal-numeric detector keys on a
// `[0-9]`/`\d` prefix, so without this the token would lose its `constant.numeric` scope.
// `. DecimalDigits?`: a separator stands between digits only (`1._5`, `1.5_` match no token). Written
// with a lookahead rather than an optional DecimalDigits so the portable lexers never back up into it.
const fracTail = seq('.', notFollowedBy('_'), star(digit), star(seq('_', plus(digit))));
// An integer part followed by `.` takes the fraction: the literal is the longest one (`1.` in
// `1._5`, `1.toString`, `0.n`), and when the fraction or the tail guard then fails, there is no
// token: the integer part alone is not a literal there (no backing up to `1` and a member `._5`).
const fracOrEnd = altPattern(fracTail, notFollowedBy('.'));
const expTail = seq(oneOf('e', 'E'), optPattern(oneOf('+', '-')), digits);
// A decimal integer part is a single `0` or a `[1-9]`-led run — a leading `0` followed by
// a digit (legacy octal `0123`, leading-zero decimal `09`) is NOT a decimal literal: with
// intPart='0', the trailing digit trips numericTailGuard so the token fails to match and
// the lexer rejects it (tsc's scanner behavior). fracTail/expTail keep `digits` (leading
// zeros legal there: `0.012`, `1e007`).
const intPart = altPattern('0', seq(range('1', '9'), star(digit), star(seq('_', plus(digit)))));
const Number_      = token(seq(altPattern(seq(intPart, fracOrEnd), seq('.', digits)), optPattern(expTail), numericTailGuard), { scope: 'constant.numeric.decimal' });
// A decimal BigInt (`DecimalBigIntegerLiteral : 0 BigIntLiteralSuffix | NonZeroDigit DecimalDigits? BigIntLiteralSuffix`):
// the integer part of a decimal literal, so no leading zero (`010n`, `00n` match no token).
const BigInt_      = token(seq(intPart, 'n', numericTailGuard), { scope: 'constant.numeric.bigint' });
// Annex B.1.1 (JavaScript only: TypeScript's scanner refuses both): LegacyOctalIntegerLiteral
// `0 OctalDigit+` (`010` is 8) and NonOctalDecimalIntegerLiteral, a `0`-led digit run with an `8`
// or `9` (`08`, `019`), which is a DecimalIntegerLiteral and so takes a fraction and an exponent
// (`08.5`, `09e1`). Neither has separators. Both are refused in strict mode code (an early error).
const LegacyNumber = token(altPattern(
  seq('0', star(range('0', '7')), oneOf('8', '9'), star(digit), fracOrEnd, optPattern(expTail), numericTailGuard),
  seq('0', plus(range('0', '7')), numericTailGuard),
), { scope: 'constant.numeric.decimal' });
// The well-formed JS escapes, after the backslash. `\u`/`\x` must match their strict forms — a
// `\u{cp}` with cp ≤ 0x10FFFF, a 4-hex `\uXXXX`, or a 2-hex `\xXX` — and a LineContinuation is
// the backslash and a LineTerminatorSequence. A malformed `\u`/`\x` (e.g. `\u{110000}`, `\u{r}`,
// `\u{}`, `\u{67`) matches no escape. The in-range codepoint is `0*` leading zeros then 1–5 hex
// (0–0xFFFFF) or `10`+4 hex (0x100000–0x10FFFF).
const codePoint = seq(star('0'), altPattern(repeat(hexDigit, 1, 5), seq('10', repeat(hexDigit, 4, 4))));
const escapeForms = [seq('u{', codePoint, '}'), seq('u', repeat(hexDigit, 4, 4)), seq('x', repeat(hexDigit, 2, 2)), '\r\n', seq('\r', notFollowedBy('\n'))];
// A string's escape (EscapeSequence, LegacyOctalEscapeSequence and NonOctalDecimalEscapeSequence
// included, as sloppy-mode code has them): every other character after the backslash. A string
// with a malformed `\u`/`\x` matches no token, so the lexer throws — TS's exact rejection.
const escapeBody = altPattern(...escapeForms, noneOf('u', 'x', '\r'));
const escape = seq('\\', escapeBody);
// A template's escape (TemplateCharacter's `\` EscapeSequence | LineContinuation): the string's
// without the legacy forms — `\0` only where no decimal digit follows, and no other digit after
// the backslash (a template has no LegacyOctalEscapeSequence or NonOctalDecimalEscapeSequence).
// Written as that exclusion before the string's escape, so both share one matcher.
const templateEscape = seq('\\', notFollowedBy(altPattern(range('1', '9'), seq('0', digit))), escapeBody);
const highlightedEscape = seq('\\', altPattern(
  oneOf('n', 'r', 't', 'b', 'f', 'v', '0', "'", '"', '\\'),
  seq('x', repeat(hexDigit, 2, 2)),
  seq('u', repeat(hexDigit, 4, 4)),
  seq('u{', plus(hexDigit), '}'),
));
// DoubleStringCharacter / SingleStringCharacter: any code point but the quote, `\`, LF and CR (LS / PS
// are allowed since ES2019), or an escape; a LineContinuation is `\` and a LineTerminatorSequence,
// CR LF included (`\` CR is a continuation only where no LF follows: each escape ends in one place,
// which the portable lexers' scan needs). A JSX attribute value is its own token (JSXString), which may span lines.
const String_      = token(altPattern(seq('"', star(altPattern(noneOf('"', '\\', '\n', '\r'), escape)), '"'), seq("'", star(altPattern(noneOf("'", '\\', '\n', '\r'), escape)), "'")), {
  string: true,
  escape: highlightedEscape,
});
const Template     = token(seq('`', star(altPattern(noneOf('`', '\\', '$'), seq('\\', noneOf(lineTerminator)), seq('$', notFollowedBy('{')))), '`'), {
  escape: seq('\\', altPattern(
    oneOf('n', 'r', 't', 'b', 'f', 'v', '0', "'", '"', '\\', '`', '$'),
    seq('x', repeat(hexDigit, 2, 2)),
    seq('u', repeat(hexDigit, 4, 4)),
    seq('u{', plus(hexDigit), '}'),
  )),
  // The template's own escape: a piece matched at a `cooked` reference (an untagged template)
  // fails where a backslash begins none of them; a tagged one allows it. The lexer never checks it.
  escapeValid: templateEscape,
  template: { open: '`', interpOpen: '${', interpClose: '}', holeCtx: { in: true } },   // SubstitutionTemplate: TemplateHead Expression[+In] …
});
const regexEscape = seq('\\', noneOf(lineTerminator));
const regexClassBody = star(altPattern(noneOf(']', '\\', lineTerminator), regexEscape));
// RegularExpressionChar; the FIRST char additionally excludes `*` (RegularExpressionFirstChar)
// so `/*` is never a regex start — it is a block-comment open, and an unterminated `/* … /`
// is a lexical error, NOT a regex literal. (A `*` anywhere after the first char stays legal:
// `/a*/`.) Body is one-or-more total, so `//` remains a LineComment as before.
const regexChar      = altPattern(noneOf('/', '\\', '[', lineTerminator), regexEscape, seq('[', regexClassBody, ']'));
const regexFirstChar = altPattern(noneOf('/', '\\', '[', '*', lineTerminator), regexEscape, seq('[', regexClassBody, ']'));
const Regex_       = token(seq('/', regexFirstChar, star(regexChar), '/', star(identPart)), {   // flags: maximal-munch any IdentifierPart run (tsc lexes flags leniently; validity is a checker rule)
  regex: true,
  regexContext: {
    // A Decorator (`@a`) ends a name like an Ident: what follows is a tail, so in TSX its `<` opens
    // type arguments (`@a<T>() class C {}`), never an element.
    divisionAfterTypes: ['Ident', 'Number', 'LegacyNumber', 'HexNumber', 'OctalNumber', 'BinaryNumber', 'String', 'Template', 'BigInt', 'PrivateField', 'Decorator'],
    divisionAfterTexts: [')', ']', 'this', 'super', 'true', 'false', 'null', 'undefined'],
    regexAfterTexts: ['in', 'of', 'instanceof', 'typeof', 'delete', 'void', 'await', 'yield', 'throw', 'return', 'case', 'do', 'else', 'new', 'default'],
    // `kw ( … )` heads (control-flow): the closing `)` is a statement head, not a
    // value, so `if (a) /re/` parses `/re/` as a regex rather than division.
    regexAfterParenKeywords: ['if', 'while', 'for', 'with'],
    // member accessors: after one, those keywords are property NAMES, so
    // `obj.for(x) / y` stays a method call + division.
    memberAccessTexts: ['.', '?.'],
    // `!` is BOTH prefix logical-not and (in TS) postfix non-null. It is value-producing —
    // so a following `/` is division (`x! / y`) and a following template is tagged — only in
    // its postfix form (after a value); as prefix-not a following `/` is a regex (`!/re/`).
    // Resolved per-occurrence from the preceding context (the lexer/highlighter check whether
    // the `!` itself follows a value). In valid JS `!` is only ever prefix, so this is inert
    // for JS (a `!` never follows a value) — it earns its keep in the shared TS layer. `++` / `--`
    // are the same: postfix after a value (`a++ / 2` divides), prefix otherwise (`++/r/.lastIndex`).
    postfixAfterValueTexts: ['!', '++', '--'],
  },
});

// ── Always-reserved words ──
// The `Ident` token deliberately swallows keywords (they lex as identifiers), so
// every keyword can otherwise fall back to a bare identifier. These words are
// reserved in EVERY context (ECMAScript ReservedWord ∪ TS's always-reserved), so
// they are valid as an identifier NOWHERE — not as an expression, a shorthand
// property, or a binding name. `notReserved` is a zero-width guard placed before an
// identifier position to forbid exactly these. Excluded on purpose: contextual
// keywords (as/async/from/type/of/…) and strict-mode-only reserved words
// (let/static/implements/yield/await/…) — those ARE valid identifiers in some
// context a CFG can't detect (sloppy mode, non-generator/non-async), so forbidding
// them here would reject valid code (`var let = 1`, `function f(yield) {}`).
// NOT reservable: tsc's PARSER accepts await/yield (and let/static/…) as binding
// identifiers even inside an async/generator body — the "reserved word" rule there is
// a CHECKER diagnostic, not a parse error (`async function f(){ let await = 1 }`,
// `function* g(){ function yield(){} }` both parse). The [Await]/[Yield] reservation
// that IS a parse error lives at expression position (notReservedExpr), where `await`
// must be the operator and so needs an operand.
export const reservedWords = [
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super',
  'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with',
];

// `@name`: the `@` of a decorator and its first IdentifierName, one token so the highlighters scope
// it as a decorator. It admits the `\u`-escape forms of `Ident`; a name with a character beyond ASCII
// (`@℘`, `@a℘`) is no Decorator token (the lookahead), so it lexes as `@` and an Ident, which reads
// it whole by the lexer's Unicode fallback. The dotted
// segments, the arguments and a `@` that trivia separates from its name (`@ a`) are the parser's
// (DecoratorExpr). Nor is a reserved word's (`@import`, `@this`, `@new`), nor a word reserved in some
// context (`@await`, `@yield`: the lexer does not know the context), nor `async`, which may begin an
// expression of its own there (TypeScript's `@async function () {}`): it lexes as `@` and the word, so
// what a decorator may begin with is decided in one place, DecoratorExpr's `@` arm, as for `@ word`
// (`async function f() { @await class C {} }` has no parse; outside the context `@await` is a decorator).
const Decorator    = token(seq('@', notFollowedBy(seq(altPattern(...reservedWords, 'await', 'yield', 'async'), notFollowedBy(identPart))), identStart, star(identPart)), { scope: 'entity.name.function.decorator' });
// PrivateIdentifier: `#` + an IdentifierName, so it admits the same `\u`-escape forms as `Ident`
// (`#\u{6F}_`). A non-ASCII literal `#name` (`#℘`, `#ZWNJ`) is handled by the lexer's Unicode
// fallback, which recognises this token's leading `#` as a name prefix.
const PrivateField = token(seq('#', identStart, star(identPart)), { scope: 'variable.other.property', identifierPrefix: '#' });
const Shebang      = token(seq(start(), '#!', star(noneOf(lineTerminator))), { skip: true, scope: 'comment.line.shebang' });
const JSDoc        = token(seq('/**', notFollowedBy('/'), star(seq(notFollowedBy('*/'), anyChar()), { greedy: false }), '*/'), { skip: true, scope: 'comment.block.documentation', embed: 'jsdoc' });
const TripleSlash  = token(seq('///', star(hspace), '<', star(noneOf(lineTerminator))), { skip: true, scope: 'comment.line.triple-slash' });
// SingleLineCommentChar / HashbangComment: any character but a LineTerminator (LF, CR, LS, PS).
const LineComment  = token(seq('//', star(noneOf(lineTerminator))), { skip: true });
const BlockComment = token(seq('/*', star(seq(notFollowedBy('*/'), anyChar()), { greedy: false }), '*/'), { skip: true });
// Annex B.1.1, JavaScript's own (TypeScript's scanner has neither): `<!--` to the line's end is a comment outside a
// module, and so is `-->` as the first thing on its line. In a module `a <!--b` is `a < !(--b)`; with no goal named too.
const HtmlOpenComment  = token(seq('<!--', star(noneOf(lineTerminator))), { skip: true, when: '~module' });
const HtmlCloseComment = token(seq('-->', star(noneOf(lineTerminator))), { skip: true, when: '~module', firstOnLine: true });

// The token consts, reserved-word guards, precedence ladder, and scope map are
// pure ECMAScript vocabulary — no rule wiring — so the TS grammar imports them from
// here and extends them rather than duplicating them.
export {
  Shebang, JSDoc, TripleSlash, LineComment, BlockComment,
  Ident, HexNumber, OctalNumber, BinaryNumber, BigInt_,
  Number_, String_, Template, Regex_, Decorator, PrivateField,
};

// Where a statement may not be an expression statement (14.5, `ExpressionStatement : [lookahead ∉
// { {, function, async [no LineTerminator here] function, class, let [ }] Expression ;`): there
// `{` begins a block, `function` / `async function` / `class` a declaration, and `let [` a lexical
// declaration, so what an expression would read beyond them (`{}.x`, `class C {}.name`) is the
// next statement or no statement. A decorator begins a declaration too: the decorators proposal
// (ecma262 PR #2417) gives ClassDeclaration and ClassExpression the same `DecoratorList?` and adds
// `@` to the like lookahead of `export default`, and tsc's parseStatement routes `@` to
// parseDeclaration. Both grammars' expression statement is this one arm; an expression elsewhere
// (`({}).x`, `f({}.x)`, `x = @dec class {}`) is not restricted.
export const expressionStatement = (Expr: Element) => [
  not(alt('{', 'function', 'class', '@', Decorator)), not(alt(['async', sameLine, 'function'], ['let', '['])),
  ...commaList(Expr), asi(),
];
// Expression (13.16 `Expression : AssignmentExpression | Expression , AssignmentExpression`): a comma
// list of AssignmentExpressions, each its own Pratt call. Most sites spell it inline (a statement, a
// `with` object, a computed index); a template's `${…}` hole (13.2.8 `TemplateSpans : ${ Expression[+In] }`)
// is parsed by a rule, so each grammar has it as the rule `Expression` and declares it as its expression.
export const commaList = (Expr: Element) => [field('first', Expr), many(field('comma', ','), field('rest', Expr))];
// An arrow's body (`ConciseBody : [lookahead ≠ {] ExpressionBody | { FunctionBody }`): after `=>`
// a `{` begins the function body, never an object literal, so `() => { b() {} }.x` has no parse.
export const conciseBody = (Block: Element, Expr: Element) => alt(arm('block', inCtx(Block)), arm('expression', not('{'), Expr));
// `export Declaration` / `export VariableStatement` (16.2.3 ExportDeclaration): what follows
// `export` is a declaration, never another statement, so `export if (x) {}`, `export x;`,
// `export ;`, `export let: x;` (a labelled statement), `export let.x = 1;` (an expression) have
// no parse and `export { a }` is the export list, not `export` and a block. A declaration is
// `Decl` (`$`) or one of the declaring productions themselves (`forms`: `var` / `let` / `const`,
// and in TypeScript `using`, which tsc's parser takes there), never a statement that merely
// begins with their word. `gate`: what holds after `export` for the item to exist (JavaScript's: the
// `module` parameter; TypeScript passes none).
export const exportDeclaration = ($: Element, forms: Alternative[], gate: Element[] = []) =>
  arm('exportDeclaration', field('exportKeyword', 'export'), ...gate, field('declaration', alt(arm('decl', field('decl', $)), ...forms)));
// VariableStatement / LexicalDeclaration (14.3): a VariableDeclarationList / BindingList has one
// or more declarations and no trailing comma, so `var;`, `const;` and `var a,` have no parse.
// `kinds` are the words (`var` is a Statement, `let` / `const` a Declaration); `Binding` is the
// grammar's.
export const variableDeclaration = (kinds: string[], Binding: Element) =>
  [field('kind', alt(...kinds)), field('binding', Binding), many(field('bindingComma', ','), field('bindingRest', Binding)), asi()];
// A module specifier and its import attributes (16.2.2 `FromClause : from ModuleSpecifier`,
// `WithClause : with { } | with { WithEntries ,opt }`, `WithEntries : AttributeKey : StringLiteral`,
// `AttributeKey : IdentifierName | StringLiteral`): the specifier and every attribute value are
// string literals (`import x from y`, `with { type: 1 }` have no parse), and nothing restricts a
// line break before `with`. tsc's parser takes any expression for both, the legacy `assert` for
// `with`, and no `with` past a line break (docs/CORRECTNESS.md).
// tree-sitter renders no attributes: after a specifier, `with` would also begin a `with`
// statement past an inserted `;`, which a CFG without lookahead cannot tell apart.
const withEntry = (rest = '') => [field(`attributeKey${rest}`, alt(Ident, String_)), ':', field(`attributeValue${rest}`, String_)];
export const moduleSpecifier = [field('source', String_), treeSitterRelax(opt(field('withKeyword', 'with'), '{', opt(...withEntry(), many(',', ...withEntry('Rest')), opt(',')), field('attributesClose', '}')), [])];

export const notReserved = not(alt(...reservedWords));

// A BindingIdentifier: the name a binding introduces (a parameter, a variable, a destructured
// or rest name) is an identifier that is not a reserved word. This is TypeScript's definition,
// which every binding position of its grammar spreads in; tsc's parser decides it once too
// (parseBindingIdentifier, which takes an identifier or any keyword after LastReservedWord, in
// every context: `let await` / `let yield` in [Await] / [Yield] are the binder's errors), so
// contextual and strict-mode-only words stay names (`function f(yield, let, of) {}`).
// JavaScript's also refuses the context's operator words: jsBindingIdentifier below.
export const bindingIdentifier = [notReserved, Ident];
// The same, as a function's or class's name: the child `name`.
export const bindingName = [notReserved, field('name', Ident)];

// ── The `for` statement (14.7.4 ForStatement, 14.7.5 ForInOfStatement) ──
// Both grammars build their ForBinding, ForHead and ForAwaitHead rules and their `for` statement
// from these, each with its own rules (TypeScript adds a binding's type annotation).
//
// A declaration in a head: `var`, `let` or `const` (ForBinding, a VariableDeclaration or
// LexicalBinding), or `using` / `await using` (explicit resource management, ForDeclaration[+Using]),
// then its bindings. A binding's initializer is Initializer[~In], so in `for (var a = 1 in xs)` the
// `in` is the head's. A `using` binding is a BindingIdentifier (ForBinding[~Pattern]), so `for (using
// [a] of b)` loops over `using[a]`, and there is no `using` for-in (that arm's ForDeclaration is
// [~Using]). `for (using of of …)` has no parse tree: the `using` declaration is suppressed by the
// spec's `[lookahead ≠ using of]` and `using` as an identifier then fails, so the guard is that
// triple; `for (using of ;…)` (a binding named `of`) and `for (await using of of …)` stay valid.
// `afterValue`: what may follow an initializer (JavaScript's: see its ForBinding); `id`: the grammar's
// BindingIdentifier (JavaScript's refuses the context's operator words). `awaitGate`: what holds after the
// `await` of an [+Await] form (`for await`, a head's `await using`): JavaScript's is the `await` operator's
// gate; TypeScript passes none (tsc's parser reads them in any function, its checker reports them).
// `bare`: given, a pattern without an initializer must satisfy it (JavaScript's: in a for-in / for-of head,
// not a C-style one, `for (var [];;)` has no parse); TypeScript's ForBinding gives none.
export const forBindingArms = (BindingPattern: Element, Expr: Element, annotation: Element[] = [], afterValue: Element[] = [], id: Element[] = bindingIdentifier, bare?: Element[]) => bare ? [
  [field('name', alt(id, [BindingPattern, ...bare])), ...annotation, opt('=', noInCtx(field('value', Expr)), ...afterValue)],
] : [
  [field('name', alt(id, BindingPattern)), ...annotation, opt('=', noInCtx(field('value', Expr)), ...afterValue)],
];
// `tails` are what may follow the first binding of a `var` / `let` / `const` declaration and of a
// `using` one: both grammars' heads parse it once and then branch.
// `extra`: further ordered branches, read where these fail (JavaScript's Annex B `var` initializer).
const forDeclaration = (ForBinding: Element, tails: Alternative[], usingTails: Alternative[], extra: Alternative[] = [], awaitGate: Element[] = []) => alt(
  [field('kind', alt('let', 'const', 'var')), field('binding', ForBinding), field('tail', alt(...tails))],
  [not(['using', 'of', 'of']), field('kind', alt('using', ['await', ...awaitGate, sameLine, 'using'])), sameLine, not(alt('[', '{')), field('binding', ForBinding), field('tail', alt(...usingTails))],
  ...extra,
);
// The head inside `for ( … )`:
// - `for ( [lookahead ≠ let [] Expression[~In]opt ; Expression opt ; Expression opt )` and the
//   declared C-style head: a first expression or initializer reads no `in` operator, so `for (a =
//   b in c;;)` has no parse (each comma operand is its own [~In] Pratt call);
// - `for ( [lookahead ≠ let [] LeftHandSideExpression in Expression )`: the left side (`left`) is a
//   LeftHandSideExpression, so the `in` is the head's (`for (key in obj)`) and `for (a + b in c)`,
//   `for (a ? b : c in d)` have no parse; the object is a full Expression;
// - `for ( [lookahead ∉ { let, async of }] LeftHandSideExpression of AssignmentExpression )`: no
//   comma after `of`; `for (async of => {};;)` is a C-style head;
// - a declaration before `in` / `of` has one binding.
// `left`: the left side of a for-in / for-of head: JavaScript's reads a LeftHandSideExpression
// (`aboveLevel` the postfix operators: no postfix, binary or conditional operator, assignment or arrow
// continues it: `for (x++ of y)` has no parse); TypeScript's, as tsc's parser, an expression with no `in` operator (noInCtx).
// `annexB`: JavaScript's `for ( var BindingIdentifier Initializer in Expression )` (B.3.5), a
// further declaration branch; TypeScript's ForBinding takes an initializer before any tail.
export const forHeadArms = (Expr: Element, ForBinding: Element, left: Element, annexB: Alternative[] = [], awaitGate: Element[] = []) => {
  const cTail = [';', opt(field('condition', Expr), many(field('conditionComma', ','), field('conditionRest', Expr))), ';', opt(field('increment', Expr), many(field('incrementComma', ','), field('incrementRest', Expr)))];   // `; cond ; update`
  const cStyle = arm('classic', many(field('bindingComma', ','), field('bindingRest', ForBinding)), ...cTail);
  const forIn = arm('in_', 'in', field('right', Expr), many(field('rightComma', ','), field('rightRest', Expr))), forOf = arm('of', 'of', field('right', Expr));
  return [
    arm('declaration', forDeclaration(ForBinding, [cStyle, forIn, forOf], [cStyle, forOf], annexB, awaitGate)),
    arm('classic', not(['let', '[']), opt(noInCtx(field('initializer', Expr)), many(field('initializerComma', ','), noInCtx(field('initializerRest', Expr)))), ...cTail),
    arm('in_', not(['let', '[']), left, 'in', field('right', Expr), many(field('rightComma', ','), field('rightRest', Expr))),
    arm('of', not(alt('let', ['async', 'of'])), left, 'of', field('right', Expr)),
  ];
};
// The head inside `for await ( … )`: only the `of` forms, and its left side's lookahead is
// `[lookahead ≠ let]` alone, so `for await (async of x)` is a loop over `x`.
export const forAwaitHeadArms = (Expr: Element, ForBinding: Element, left: Element) => [
  arm('declaration', forDeclaration(ForBinding, [arm('of', 'of', field('right', Expr))], [arm('of', 'of', field('right', Expr))])),
  arm('of', not('let'), left, 'of', field('right', Expr)),
];
export const forStatement = ($: Element, ForHead: Element, ForAwaitHead: Element, awaitGate: Element[] = []) =>
  ['for', alt(['(', field('head', ForHead), ')'], [field('awaitKeyword', 'await'), ...awaitGate, '(', field('head', ForAwaitHead), ')']), field('body', $)];

// The guard of the *expression* identifier (IdentifierReference, and an arrow's lone
// BindingIdentifier): `Identifier : IdentifierName but not ReservedWord`, so no reserved word is
// one. A reserved word with no expression form of its own is no expression (`in;`, `x =
// default`, `f(export)`, `const;`, `void ;`, a colon-less `case`, `x = var`); one that begins an
// expression of its own (`this`, `true` / `false` / `null`, `super.x`, `new X`) is that
// expression's arm alone, never also an identifier (no tie for declaration order to decide) and
// never an arrow's parameter (`true => 1`, `this => 1`, `super => 1`). `undefined` is no reserved
// word: an ordinary identifier. It also refuses the context's operator words (IdentifierReference
// `[~Await] await`, `[~Yield] yield`: ctxReservedWords). Both grammars share it: `import` is an
// expression only through its own arm (JavaScript's ImportCall and `import.meta`; TypeScript's what
// tsc's parser reads after `import`), so `import;`, `x = import` and `import => 1` have no parse.
// The words an identifier is not where the context makes them operators.
export const ctxReservedWords = [when('+await', 'await'), when('+yield', 'yield')];
export const notReservedExpr = not(alt(...reservedWords, ...ctxReservedWords));
// JavaScript's BindingIdentifier (14.1 / 13.1): `Identifier | yield | await`, where `yield` is none
// under [Yield] and `await` none under [Await] (the static semantics of the [Yield] / [Await]
// parameters, `[~Yield] yield` as IdentifierReference reads them): the same guard as the
// expression's identifier. So `function* g() { var yield; }`, `async function f() { let await; }`,
// `function* g(yield) {}`, `class C { static { var await; } }` have no parse; outside the context
// the words stay names. A function EXPRESSION's own name is read in that function's context
// (`function* BindingIdentifier[+Yield, ~Await]`, fnArms' ownNameCtx), a declaration's in the
// enclosing one (`function BindingIdentifier[?Yield, ?Await]`).
const jsBindingIdentifier = [notReservedExpr, Ident];
const jsBindingName = [notReservedExpr, field('name', Ident)];

// A computed member's index (13.3 `MemberExpression : MemberExpression [ Expression ]`, `SuperProperty
// : super [ Expression ]`, `OptionalChain : ?. [ Expression ]`): an Expression, so a comma list
// (`a[0, 1]`, `a?.[0, 1]`); each operand is its own AssignmentExpression call.
// `bracket` is the context the brackets hold (`[+In]`; TypeScript's also leaves its [Decorator] context);
// `gate` a zero-width `when` test after the `[` where the access exists only in some contexts (a led's gate
// stands right after its connector).
export const bracketIndex = (E: Element, bracket = inCtx, ...gate: Element[]) => ['[', ...gate, bracket(E, many(field('exprComma', ','), field('exprRest', E))), ']'];
// A plain element access `[ … ]` exists only where `when_` holds (TypeScript's: not in a decorator).
const elementAccess = (E: Element, when_: string | undefined): Element[] => bracketIndex(E, inCtx, ...(when_ === undefined ? [] : [when(when_)]));

// ImportCall's arguments (`( AssignmentExpression ,opt )`, `( AssignmentExpression ,
// AssignmentExpression ,opt )`): no spread, no empty list.
const importCallArgs = ($: Element) => ['(', inCtx(field('source', $), opt(',', opt(field('options', $), opt(',')))), ')'];

// ── Precedence ladder (shared ECMAScript operator precedence) ──

// Binding powers for the ALTERNATIVE-form LEDs (rule alternatives `[$, connector, …]`).
// The conditional sits between the assignment levels and `??` (its branches stay full
// assignment expressions); `in`/`instanceof` sit AT the relational level and left-chain
// their right operand like the ladder relationals they are.
export const jsLedPrecs = [
  { connector: '?', below: '??' },
  { connector: 'in', sameAs: '<', chainRhs: true, when: '+in' },   // [+In] RelationalExpression in ShiftExpression
  { connector: 'instanceof', sameAs: '<', chainRhs: true },
];

// The ladder, with the `await` operator and the `??` level as each grammar reads them: JavaScript's
// `await` is gated (jsPrec), TypeScript's is tsc's parser's, an operator everywhere (ecmaPrec; the
// checker reports it outside an async function). JavaScript's `??` reads its operands at the `|`
// level (13.13 `CoalesceExpressionHead ?? BitwiseORExpression`): `a ?? b || c` and `a && b ?? c`
// have no parse; tsc's parser reads `??` below `||` with any operand (its checker reports TS5076).
const ecmaPrecWith = (awaitOp: string | ReturnType<typeof when>, coalesce: ReturnType<typeof left>) => [
  // Assignment operators require a LeftHandSideExpression target (ECMAScript
  // AssignmentTargetType): `-x = 1`, `++x = 1`, `x++ = 1` are syntax errors; `x = 1`,
  // `x.y = 1`, `(x++) = 1` (a parenthesized cover) are fine. The logical assignments are three more
  // AssignmentExpression arms (13.15 `LeftHandSideExpression &&= AssignmentExpression`, `||=`, `??=`):
  // one level, so each operator's right operand is a full AssignmentExpression (`c ||= a = b`).
  right(lhsAssignTarget('=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '??=', '||=', '&&=')),
  coalesce,
  left('||'),
  left('&&'),
  left('|'),
  left('^'),
  left('&'),
  none('==', '!=', '===', '!=='),
  none('<', '>', '<=', '>='),
  left('<<', '>>', '>>>'),
  left('+', '-'),
  left('*', '/', '%'),
  right(noUnaryLhs('**')),   // `-x ** y` is a syntax error: a unary-prefix expr can't be a `**` LHS
  right(prefix('!', '~', '+', '-', 'typeof', 'void', 'delete', awaitOp)),
  // prefix `++`/`--` (update prefixes): the spec operand is a UnaryExpression
  // (`UpdateExpression : ++ UnaryExpression`) whose AssignmentTargetType must be simple — an
  // early error, like `a + b = c`, enforced by the same target check: `++-x`, `++x++`,
  // `++ ++x` reject (tsc reads the operand as a LeftHandSideExpression).
  right(prefixAssignTarget('++', '--')),
  // postfix `++`/`--` operand IS a LeftHandSideExpression in the grammar
  // (`UpdateExpression : LeftHandSideExpression [no LT] ++`), so `++x++`, `x++ ++` are genuine
  // PRODUCTION-violations (operand `++x`/`x++` is an UpdateExpression, not a LHS) — no parse
  // tree exists, so the CST producer correctly rejects them. (Asymmetric with the prefix above
  // by the grammar's own slot types: prefix operand = UnaryExpression, postfix operand = LHS.)
  left(postfixAssignTarget('++', '--')),
];
export const ecmaPrec = ecmaPrecWith('await', left('??'));

// OptionalChainingPunctuator :: `?.` [lookahead ∉ DecimalDigit] (ECMAScript 12.7; tsc's scanner reads
// `?.` only where no digit follows): `a ?.5 : b` is the conditional `?` and the number `.5`.
export const ecmaPunctNotBefore = { '?.': range('0', '9') };
// `await` is the operator (AwaitExpression) only where [+Await] holds, and so are the other [+Await]
// forms (`await using`, a head's `await using`, `for await`); elsewhere `await` is an IdentifierReference
// (`await(x)` in a script is a call). `~syncFn` and not `+await`: with no goal named the top level reads
// both (grammar-utils.ts CTX_PARAMS, a transition); the goals set both parameters.
const awaitForms = '~syncFn';
const jsPrec = ecmaPrecWith(when(awaitForms, 'await'), left(operandsAt('|', '??')));

// ── Decorators ──
// Stage-3 / JS-real decorators: `@dec` and `@dec(args)`. The TS-only
// `@dec<T>(args)` type-argument form is dropped.

// The decorators proposal's productions: `Decorator : @ DecoratorMemberExpression | @
// DecoratorParenthesizedExpression | @ DecoratorCallExpression`, `DecoratorMemberExpression :
// IdentifierReference | DecoratorMemberExpression . IdentifierName | DecoratorMemberExpression .
// PrivateIdentifier`, `DecoratorCallExpression : DecoratorMemberExpression Arguments`,
// `DecoratorParenthesizedExpression : ( Expression )`. The head is the Decorator token (`@a`), or a
// `@` and an Ident when trivia separates them (`@ a`); the dotted segments are tokens of their own
// (`@a . b`, `@a.℘`; `@a.` has no parse).
const decoratorHead = alt(Decorator, ['@', notReservedExpr, Ident]);
const DecoratorExpr = rule(() => [
  ['@', '(', inCtx(Expr, many(',', Expr)), ')'],   // @(expr)
  [decoratorHead, many('.', alt(Ident, PrivateField)), opt('(', inCtx(sep(field('expr', spreadable(Expr)), ',')), ')')],   // @dec | @a.b.#c | @dec(args)
]);

// ── Expressions ──

// Accessors (15.4 MethodDefinition): `get ClassElementName ( )` takes no parameter, `set
// ClassElementName ( PropertySetParameterList )` exactly one FormalParameter (no rest, no trailing
// comma), so `get a(p) {}`, `set a() {}`, `set a(...p) {}`, `set a(p, q) {}` have no parse. Parameter
// and body are plain (reset). `get` / `set` is the word each caller reads (a class member's
// `memberWord`, an object literal's alternation).
const accessorArms = (get: Element, set: Element) => [
  arm('getter', field('kind', get), field('key', MemberName), field('paren', '('), ')', jsFnCtx.plain(field('body', Block))),
  arm('setter', field('kind', set), field('key', MemberName), field('paren', '('), jsFnCtx.plain(not('...'), field('parameter', Param)), ')', jsFnCtx.plain(field('body', Block))),
];

// SpreadElement (`... AssignmentExpression`) is an element of Arguments and of an ArrayLiteral and
// nothing else: `...x;`, `a + ...b`, `x = ...a`, `(...a)` have no parse (an object literal's `...`
// is PropertyDefinition's: Prop's `spread` arm; a binding rest is the patterns'). `spreadable(E)` is
// such a position: a spread, or an E.
const SpreadElement = rule(() => [arm('spread', '...', field('argument', Expr))]);
export const spreadableBy = (Spread: Element) => (E: Element) => alt(Spread, E);
const spreadable = spreadableBy(SpreadElement);

const Prop = rule(() => {
  // ( … ) { … }, params+body routed to a [Await]/[Yield] family (see memTail); the
  // MemberName stays outside it (a computed key inherits the enclosing context).
  const propTail = (ctx: (...items: Element[]) => Element) => [field('paren', '('), sep(ctx(field('parameter', Param)), ','), ')', ctx(field('body', Block))];
  return [
    arm('spread', '...', field('argument', Expr)),
    // accessors; the word is an alternation, as a class member's (a bare keyword before the key reads
    // to the TextMate generator as a `get NAME` definition, which would paint `for (get of xs)`)
    ...accessorArms(alt('get'), alt('set')),
    // method, 4-way split on async × generator (each routes params+body to its family)
    // `async [no LineTerminator here] ClassElementName` (15.8 AsyncMethod): `{ async` ⏎ `m() {} }` has no parse.
    arm('asyncGeneratorMethod', 'async', sameLine, '*', field('key', MemberName), ...propTail(jsFnCtx.asyncGenerator)),
    arm('asyncMethod', 'async', sameLine, field('key', MemberName), ...propTail(jsFnCtx.async)),
    arm('generatorMethod', '*', field('key', MemberName), ...propTail(jsFnCtx.generator)),
    arm('method', field('key', MemberName), ...propTail(jsFnCtx.plain)),
    // value property — any member name incl computed `[e]: v` (MemberName covers `[Expr]`)
    arm('init', field('key', MemberName), ':', field('value', Expr)),
    // computed comma list (lenient): `[a, b]: v`. One expression in the brackets is the
    // value property above (`[e]` is a MemberName), so the list has at least one comma.
    arm('computedList', '[', Expr, many1(',', Expr), ']', ':', Expr),
    // shorthand (Ident only): x | x = v — a reserved word here is invalid
    // (`var v = { class }`); a reserved word as a property KEY (`{ class: 1 }`) is fine,
    // already handled by the `[MemberName, ':', Expr]` branch above.
    // The name is an IdentifierReference (13.2.5 `PropertyDefinition : IdentifierReference`), so
    // the context's operator words are not one either: `({ yield })` in a generator, `({ await })`
    // in an async body or a static block have no parse.
    arm('shorthand', notReservedExpr, field('name', Ident), field('initializer', alt(arm('assign', '=', field('value', Expr)), arm('none')))),
  ];
});

// A class heritage (`extends LeftHandSideExpression`) and a `new` callee (a MemberExpression)
// are ECMAScript productions, so their forms are stated here once and TypeScript's rules are
// built from them. A rule binds the rules it names when it is defined, so each grammar builds
// its own rule from these arms with its own `Expr` (and passes the forms its type layer adds).
//
// Heritage: `extends` takes a LeftHandSideExpression (15.7 `ClassHeritage : extends
// LeftHandSideExpression`), not an operator expression: a NewExpression or a CallExpression or an
// OptionalExpression. A NewExpression is a MemberExpression or `new NewExpression`, which is the
// grammar's `new` callee rule (`NewTarget`: every primary expression but a class expression,
// `super.x`, `new.target`, `import.meta`, the member and tagged-template forms, and `new` with or
// without Arguments: `extends function(){}`, `extends new B`, `extends [].x`, `extends {}`); a
// class expression (`classExpression`, which carries the grammar's own class body) is the rule's
// own arm, as it is the expression rule's. After it come the call tail and, past a call, the
// member, optional-chain and tagged-template tails (`extends f().x`, `extends a?.b`). A literal
// base parses; rejecting it is a checker's job. An arrow, a conditional or a binary operator
// is no LeftHandSideExpression (`extends a ? b : c {}` has no parse).
// `args` is the context an argument list holds (TypeScript's leaves its [Decorator] context).
export const classHeritageArms = ($: Element, Expr: Element, Argument: Element, NewTarget: Element, classExpression: Alternative, typeArgs: Alternative[] = [], elementWhen?: string, args: (list: Element) => Element = list => list) => [
  NewTarget,
  classExpression,
  [$, '.', alt(Ident, PrivateField)],
  [$, '?.', alt(Ident, PrivateField, ['(', args(sep(field('expr', Argument), ',')), ')'], bracketIndex(Expr), Template)],
  [$, ...elementAccess(Expr, elementWhen)],
  ...typeArgs,
  [$, '(', args(sep(field('expr', Argument), ',')), ')'],
  [$, Template],
];

// The callee of `new` is a MemberExpression, never a CallExpression (`new a.b()` constructs
// `a.b`), so it has its own rule: Expr's call LED must not reach it. A template is part of it
// twice over — `PrimaryExpression : TemplateLiteral` and `MemberExpression : MemberExpression
// TemplateLiteral` — so in `new tag`x`()` the tagged template is the callee and `( )` are the
// `new` Arguments. A `new` with its Arguments is a MemberExpression too (`MemberExpression :
// new MemberExpression Arguments`), and one without is a NewExpression, so `new new Foo()()` and
// `new new Foo` chain: `newArgs` is the inner `new`'s optional Arguments, `taggedTemplate` any
// further tagged-template form of the grammar.
//
// The other MemberExpression forms (ECMA-262 13.3), each as the expression NUD / LED writes it:
// - PrimaryExpression: `this`, the literals (`new null()` and `new 1` are syntax; that they throw is
//   run time), an identifier that is not a reserved word (`identGuard`, the expression NUD's: `new
//   if()` has no derivation, and `new this` is ThisExpression, not an identifier), array and
//   object literals (`Prop`, the grammar's property rule), function expressions (`fnExprArms`, the
//   grammar's four forms), a template, a parenthesised expression. A class expression is the
//   expression rule's own `new class …` arms.
// - SuperProperty (`new super.x()`, `new super[x]`), MetaProperty (`new new.target()`, `new
//   import.meta.x()`), and the member forms, a private name included (`new X.#f()`).
export const newTargetArms = ($: Element, Expr: Element, Argument: Element, newArgs: Element, { identGuard, Prop, fnExprArms, taggedTemplate = [], literals = [], elementWhen, importMetaGate = [] }: { identGuard: Element; Prop: Element; fnExprArms: Alternative[]; taggedTemplate?: Alternative[]; literals?: Element[]; elementWhen?: string; importMetaGate?: Element[] }) => [
  'true', 'false', 'null', 'this',
  arm('ident', identGuard, Ident),
  Number_, HexNumber, OctalNumber, BinaryNumber, BigInt_, String_, Regex_, ...literals,
  arm('superMember', field('superKeyword', 'super'), alt(['.', Ident], elementAccess(Expr, elementWhen))),
  arm('newDotTarget', field('newKeyword', 'new'), '.', field('targetKeyword', 'target')),
  arm('importMeta', 'import', '.', 'meta', ...importMetaGate),
  ['new', not('<'), $, newArgs],
  cooked(Template),   // an untagged template: a cooked value (the tagged forms below are bare references)
  arm('array', field('bracket', '['), opt(field('element', Argument)), many(field('comma', ','), opt(field('elementRest', Argument))), ']'),
  arm('object', '{', sep(field('property', Prop), ','), '}'),
  ...fnExprArms,
  [$, '.', alt(Ident, PrivateField)],
  [$, ...elementAccess(Expr, elementWhen)],
  [$, Template],
  ...taggedTemplate,
  ['(', field('first', Expr), many(field('comma', ','), field('rest', Expr)), ')'],
];

const ClassHeritage = rule($ => classHeritageArms($, Expr, spreadable(Expr), NewTarget,
  ['class', opt(...jsBindingName), opt('extends', field('superClass', $)), field('bodyOpen', '{'), many(field('member', ClassMember)), field('bodyClose', '}')]));

const NewTarget = rule($ => newTargetArms($, Expr, spreadable(Expr), opt('(', sep(field('expr', spreadable(Expr)), ','), ')'),
  { identGuard: notReservedExpr, Prop, fnExprArms: fnArms([opt(...jsBindingName)], Block, true), literals: [LegacyNumber], importMetaGate: [moduleOnly] }));

const Expression = rule(() => [commaList(Expr)]);

const Expr = rule($ => [
  // The keyword-valued literals and `this` (reserved words, so the identifier below refuses
  // them: each is its own arm alone).
  'true', 'false', 'null', 'this',
  // `super` is a CONSTRAINED primary: a call `(args)` (SuperCall), or a SuperProperty `.name` /
  // `[expr]`; no `.#priv` (SuperProperty : `super . IdentifierName`), so `super.#x` has no parse.
  [field('superKeyword', 'super'), alt(['(', inCtx(sep(field('expr', spreadable($)), ',')), ')'], ['.', Ident], bracketIndex($))],
  // A standalone identifier expression (IdentifierReference): never a reserved word (see
  // notReservedExpr), so `catch(x){}` with no `try`, `void ;` and `throw ;` are no expression.
  [notReservedExpr, Ident],
  Number_,
  String_,
  cooked(Template),   // an untagged template: a cooked value; the tagged forms (`$ Template`) are bare references
  Regex_,
  [$, op, $],
  [prefix, $],
  // Postfix `++`/`--` is a RESTRICTED production (`LeftHandSideExpression [no LineTerminator
  // here] ++`): after a line break the operator is not this operand's — `x\n++\ny` is
  // `x; ++y`, and `x\n++\n++\ny` is `x; ++ ++y` (rejected by the prefix target check).
  [$, sameLine, postfix],
  [$, '(', inCtx(sep(field('expr', spreadable($)), ',')), ')'],
  [$, '.', alt(Ident, PrivateField)],
  // optional chaining: ?.x | ?.#x | ?.(args) | ?.[i] | ?.`…`. A private member `?.#x` IS
  // valid current ECMAScript (V8 + Babel accept it; tsc's lone parse rejection is a bug being
  // removed in TS#60263) — so PrivateField stays. The CST producer models the syntax; it does
  // not adjudicate tsc-only restrictions.
  // `?. [ Expression ]` (OptionalChain): the index is an Expression, a comma list included (`a?.[0, 1]`),
  // as every computed member's (bracketIndex).
  [$, '?.', alt(Ident, PrivateField, ['(', inCtx(sep(field('expr', spreadable($)), ',')), ')'], bracketIndex($), Template)],
  [$, ...bracketIndex($)],
  [$, '?', inCtx(field('then', $)), ':', field('otherwise', $)],
  [$, 'instanceof', $],
  [$, 'in', $],
  [$, Template],
  // `new.target` meta-property — the only `new` form not followed by a target; matched by a
  // dedicated arm (NOT the bare identifier nud, which excludes `new`) so a failed `new T` arm
  // can't slide `new` in as an Ident (`new <T>Foo()` → the comparison `(new < T) > Foo()`).
  arm('newDotTarget', field('newKeyword', 'new'), '.', field('targetKeyword', 'target')),
  // new T | new T(args). An optional chain may NOT follow a bare `new` (no Arguments): a
  // NewExpression is not a valid `?.` base, so `new a?.b` / `new class{}?.x` have no parse tree
  // (tsc + V8 + babel all reject). `not('?.')` guards the no-call exit; `new a()?.b` chains via
  // the outer `?.` LED unchanged.
  arm('construct', 'new', not('<'), inCtx(NewTarget), alt(['(', inCtx(sep(field('expr', spreadable($)), ',')), ')'], not('?.'))),
  arm('newNamedClass', 'new', field('classKeyword', 'class'), ...jsBindingName, opt('extends', inCtx(field('superClass', ClassHeritage))), field('bodyOpen', '{'), many(field('member', ClassMember)), field('bodyClose', '}'), field('newArguments', alt(arm('paren', '(', inCtx(sep(field('argument', spreadable($)), ',')), ')'), arm('none', not('?.'))))),
  arm('newAnonymousClass', 'new', field('classKeyword', 'class'), opt('extends', inCtx(field('superClass', ClassHeritage))), field('bodyOpen', '{'), many(field('member', ClassMember)), field('bodyClose', '}'), field('newArguments', alt(arm('paren', '(', inCtx(sep(field('argument', spreadable($)), ',')), ')'), arm('none', not('?.'))))),
  // array literal `[a, , ...b,]`: an element or a hole, then `,` and an element or a hole, the
  // ArrayBindingPattern's form. Each element is parsed once: `many(opt($), ','), opt($)` parsed
  // the last one in the repetition, found no `,`, and parsed it again (twice per nesting level).
  arm('array', field('bracket', '['), inCtx(opt(field('element', spreadable($))), many(field('comma', ','), opt(field('elementRest', spreadable($))))), ']'),
  arm('object', '{', inCtx(sep(field('property', Prop), ',')), '}'),
  // Arrow functions, async/non-async SPLIT so the [Await] grammar parameter can route
  // each arm's params + body to the right context word (jsFnCtx / jsArrowBodyCtx): an async
  // arrow's params and body are await-context (`async (a = await) =>` rejects — await
  // needs an operand), a plain arrow's body resets to none.
  // capExpr('?'): an ArrowFunction is the LOWEST-precedence AssignmentExpression — it can be
  // neither the operand of a binary/logical/conditional operator nor an assignment target, so
  // each arm is capped BELOW the conditional `?`: it parses only at an assignment-or-looser
  // minBp and, once parsed, admits no led (`() => {} || a` rejects, NOT `(() => {}) || a`). A
  // `||`/`?:` INSIDE an expression body (`() => a || b`) is unaffected — parsed by the body `$`.
  // The body is a ConciseBody (`conciseBody`): `() => {}` is a block body, not an object literal
  // that absorbs a trailing `|| a` / `.x`, also where the block does not parse.
  // `ArrowParameters [no LineTerminator here] =>` and `async [no LineTerminator here]
  // ArrowFormalParameters` (15.3, 15.9): `x` ⏎ `=> x`, `()` ⏎ `=> {}`, `async` ⏎ `(a) => {}` have no parse.
  // tree-sitter renders no marker after `async` (treeSitterRelax): its scanner would return it before the
  // `(` that the call `async(…)` also reads, and the call reading would die (marker-wins-over-marker-free-reading).
  arm('asyncArrow', capExpr('?', field('asyncKeyword', 'async'), treeSitterRelax(sameLine, []), '(', sep(jsFnCtx.async(field('parameter', Param)), ','), ')', sameLine, field('arrow', '=>'), jsArrowBodyCtx.async(field('body', conciseBody(Block, $))))),
  arm('arrow', capExpr('?', '(', inCtx(sep(field('parameter', Param), ',')), ')', sameLine, field('arrow', '=>'), jsArrowBodyCtx.plain(field('body', conciseBody(Block, $))))),
  // async arrow with a BARE parameter: `async err => …` (ES2017). `async` and the
  // parameter must share a line (`async\nx => …` is `async;` then a plain arrow —
  // the spec's [no LineTerminator here] between async and the binding identifier).
  arm('asyncArrowIdentifier', capExpr('?', field('asyncKeyword', 'async'), sameLine, jsFnCtx.async(notReservedExpr, field('parameter', Ident)), sameLine, field('arrow', '=>'), jsArrowBodyCtx.async(field('body', conciseBody(Block, $))))),
  arm('arrowIdentifier', capExpr('?', notReservedExpr, field('parameter', Ident), sameLine, field('arrow', '=>'), jsArrowBodyCtx.plain(field('body', conciseBody(Block, $))))),
  // YieldExpression is an AssignmentExpression[+Yield] only: elsewhere `yield` is an identifier
  // (`iter = yield();` calls it; `yield * x = 1` multiplies, then fails as an assignment target).
  arm('yield_', capExpr('?', when('+yield', 'yield', alt(arm('star', sameLine, '*', $), arm('expr', opt(sameLine, $)))))),   // yield e | yield* e (delegate) | yield
  ['(', inCtx(field('first', $), many(field('comma', ','), field('rest', $))), ')'],
  // ImportCall: one or two AssignmentExpressions, no spread (SpreadElement is Arguments'), and ImportMeta.
  // A phase import call (import defer and source phase imports, Stage 3: `ImportCall : import .
  // ImportPhase ( AssignmentExpression ,opt )`, and with options as ImportCall) takes the same
  // arguments; `import.defer` / `import.source` are no expression of their own (`typeof
  // import.source`, `new import.defer(x)` have no parse). After `.` one token decides the form.
  arm('import_', field('importKeyword', 'import'), field('form', alt(
    arm('call', ...importCallArgs($)),
    arm('dot', '.', field('property', alt(
      arm('meta', field('metaKeyword', 'meta'), moduleOnly),
      arm('phaseCall', field('phase', alt('defer', 'source')), ...importCallArgs($)),
    ))),
  ))),
  PrivateField,
  HexNumber, OctalNumber, BinaryNumber, BigInt_, LegacyNumber,
  // function expression, 4-way split on async × generator (see fnArms).
  ...fnArms([opt(...jsBindingName)], Block, true),
  // named vs anonymous kept separate (greedy opt(Ident) would eat a leading
  // `extends`). A ClassExpression takes a DecoratorList, as a ClassDeclaration does: any number
  // of decorators (`x = @a @b class {}`).
  arm('namedClass', many(field('decorator', DecoratorExpr)), 'class', ...jsBindingName, opt('extends', inCtx(field('superClass', ClassHeritage))), field('bodyOpen', '{'), many(field('member', ClassMember)), field('bodyClose', '}')),
  arm('anonymousClass', many(field('decorator', DecoratorExpr)), 'class', opt('extends', inCtx(field('superClass', ClassHeritage))), field('bodyOpen', '{'), many(field('member', ClassMember)), field('bodyClose', '}')),
]);

// ── Statements ──

const Block = rule(() => [
  ['{', many(Stmt), '}'],
]);

// ── Destructuring Patterns ──

// A rest element is LAST in its list, with nothing after it, not even a `,` (restIsLast): FormalParameters
// end `FormalParameterList , FunctionRestParameter` or are a FunctionRestParameter alone (no `,opt` after
// it), ArrayBindingPattern ends `Elision? BindingRestElement? ]`, ObjectBindingPattern ends
// `BindingRestProperty }`. Each list closes with its bracket or continues with `,`, so `not(',')` after
// the rest is exactly "the list closes here": `(...a, b)`, `(...a,)`, `[...a, b]`, `{...a, b}` have no
// parse. A BindingRestElement has no Initializer (`(...a = 1)`). typescript.ts keeps tsc's parser's
// reading (the checker reports these there).
const BindingProperty = rule(() => [
  // `name: elem` — the KEY is a PropertyName, so a reserved word is allowed here
  // (`{ while: y }`); the bound name inside `elem` is guarded by BindingElement.
  arm('identPair', field('key', Ident), ':', field('value', BindingElement)),
  // shorthand `a` / shorthand-with-default `a = 1` — the name is a BindingIdentifier,
  // so a reserved word is invalid (`{ while }`, `{ class }`).
  arm('shorthand', ...jsBindingName, opt('=', field('value', Expr))),
  arm('pair', field('key', alt(String_, Number_, HexNumber, OctalNumber, BinaryNumber, BigInt_, LegacyNumber, arm('computed', field('bracket', '['), field('expr', Expr), field('bracketClose', ']')))), ':', field('value', BindingElement)),  // "s"/0/0x1/1n/[e]: elem (a LiteralPropertyName or a ComputedPropertyName)
  // BindingRestProperty (13.3.3): `... BindingIdentifier`, no pattern (`{...{a}}`, `{...[a]}` have no
  // parse; an ArrayBindingPattern's rest takes one); last (restIsLast).
  arm('rest', field('ellipsis', '...'), field('argument', alt(jsBindingIdentifier)), not(',')),
]);

const BindingElement = rule(() => [
  [field('name', alt(jsBindingIdentifier, BindingPattern)), opt('=', field('value', Expr))],  // a | { a }  (optionally = default)
]);

const ArrayBindingElement = rule(() => [
  BindingElement,
  arm('rest', field('ellipsis', '...'), field('argument', alt(jsBindingIdentifier, BindingPattern)), not(',')),    // [...rest] | [...{ a }]; last (restIsLast)
]);

const BindingPattern = rule(() => [
  arm('object', '{', sep(field('property', BindingProperty), ','), '}'),                  // { a, b: c, ...rest }
  // [a, , b, ...rest]: a hole is an absent element. The `[` and each `,` are named: a hole's
  // position is the end of the token before it (tsc's OmittedExpression).
  arm('array', field('bracket', '['), opt(field('element', ArrayBindingElement)), many(field('comma', ','), opt(field('elementRest', ArrayBindingElement))), ']'),
]);

// ── Bindings & Parameters ──

// 14.3.2 `VariableDeclaration : BindingIdentifier Initializer? | BindingPattern Initializer` (and
// LexicalBinding): a pattern has an initializer, so `var [];` and `let {};` have no parse.
const Binding = rule(() => [
  [field('name', alt(jsBindingIdentifier, [BindingPattern, not(not('='))])), opt('=', field('value', Expr))],
]);

// A `using` / `await using` declaration's binding (UsingDeclaration: `using BindingList[~Pattern]`,
// LexicalBinding[~Pattern] = `BindingIdentifier Initializer?`): no pattern, so `using [] = null`,
// `using x = null, {} = null` have no parse (`using[0] = 1` at a statement start is the expression).
// tree-sitter keeps the pattern (treeSitterRelax): after the marker of `await using` its scanner commits to
// the declaration, and `await using[x]` (an element access) would die.
const UsingBinding = rule(() => [
  [treeSitterRelax(field('name', alt(jsBindingIdentifier)), field('name', alt(jsBindingIdentifier, BindingPattern))), opt('=', field('value', Expr))],
]);

// A binding in a for-head (`forBindingArms`): Binding with a no-`in` initializer. A for-in / for-of
// head's ForBinding has no Initializer (14.7.5 `ForBinding : BindingIdentifier | BindingPattern`);
// an initializer belongs to a C-style head's declaration list (`VariableDeclarationList[~In] ;`,
// `LexicalDeclaration[~In]`). The head reads its first binding once and then its tail, so the
// binding states that split: after an initializer the list continues (`,`) or ends (`;`). So
// `for (let x = 1 of y)`, `for (const [x] = 1 of [])`, `for (using x = o of [])`, `for (let x = 1
// in o)` have no parse. Annex B's `for (var x = 1 in o)` is the head's own branch (forHeadArms).
// (`not('in' | 'of')` would say the same but makes the highlighters read `of` as a reserved word:
// collectReservedWords takes a not()'s words at a rule's end for reserved.)
const ForBinding = rule(() => forBindingArms(BindingPattern, Expr, [], [not(not(alt(',', ';')))], jsBindingIdentifier, [not(alt(',', ';', ')'))]));
// B.3.5 (sloppy mode only; strictness is not tracked here, so it is accepted everywhere, as the
// Annex B `if` function): `for ( var BindingIdentifier Initializer[~In] in Expression )`, a `var`
// binding that is an identifier with an initializer. It is the declaration head's last ordered
// branch, read only where the others fail, so `for (var [a] = 0 in o)`, `for (let a = 0 in o)`
// have no parse and an ordinary head costs nothing more. The binding is a VariableDeclaration[~In].
const annexBForIn = (): Alternative[] => [
  arm('varInitializer', field('kind', 'var'), not(alt('[', '{')), field('binding', noInCtx(Binding)), field('tail', alt(arm('in_', 'in', field('right', Expr), many(field('rightComma', ','), field('rightRest', Expr)))))),
];

// A parameter (FormalParameter) is a binding element: its name is a BindingIdentifier, so no
// reserved word names a parameter (`function f(in) {}`, `(class) => 1`), `this` included (a
// `this` parameter is TypeScript's).
const Param = rule(() => {
  const body = alt(
    arm('single', field('name', alt(jsBindingIdentifier, BindingPattern)), opt('=', field('value', Expr))),
    arm('rest', field('ellipsis', '...'), field('name', alt(jsBindingIdentifier, BindingPattern)), not(',')),   // FunctionRestParameter: no Initializer, last (restIsLast)
  );
  return [
    arm('plain', opt(field('decorator', DecoratorExpr)), field('binding', body)),
  ];
});

const forLeft = () => noInCtx(field('left', aboveLevel('++', Expr)));   // LeftHandSideExpression (see forHeadArms); [~In] so no operand inside it reads the head's `in` (`for (...a in b)`)
const ForHead = rule(() => forHeadArms(Expr, ForBinding, forLeft(), annexBForIn(), [when(awaitForms)]));
const ForAwaitHead = rule(() => forAwaitHeadArms(Expr, ForBinding, forLeft()));

// A switch's clauses (14.12 `CaseBlock : { CaseClauses? } | { CaseClauses? DefaultClause CaseClauses? }`):
// each clause owns its StatementList, a statement stands only inside a clause and there is at most one
// `default`, so `switch (x) { a = 2; case 0: }` and `switch (x) { default: default: }` have no parse.
const CaseClause = rule(() => [
  ['case', Expr, many(',', Expr), ':', many(Stmt)],
]);
const DefaultClause = rule(() => [
  ['default', ':', many(Stmt)],
]);

// A catch clause's parameter (14.15 `CatchParameter : BindingIdentifier | BindingPattern`), not
// a FormalParameter: no initializer, rest or decorator (`catch (e = 1)`, `catch (...e)`, `catch
// (@d e)` have no parse).
const CatchParameter = rule(() => [
  jsBindingIdentifier,
  BindingPattern,
]);

// Statement (14): what a sub-statement position holds (the body of `if` / `else`, of a loop, of
// `with`, after a label), and one kind of StatementListItem (`Stmt`). It holds no Declaration:
// there `let` is the identifier, so `if (f) let \n{}` is the expression statement `let` (ended by
// ASI) and then a block, and `if (x) let y = 1;`, `while (x) class C {}` have no parse. The one
// declaration a clause takes is a plain FunctionDeclaration: after a label (LabelledItem) and, in
// an `if` clause, by Annex B (B.3.3; sloppy mode only, and strictness is not tracked here, so it
// is accepted everywhere); no generator, async function or class (`a: function* g() {}`).
const clause = ($: Element) => alt(arm('statement', $), fnArms(jsBindingName, Block)[0]);
const Statement = rule($ => [
  Block,
  // A VariableStatement; `let;` is the expression statement of the identifier `let` (sloppy mode).
  arm('variable', ...variableDeclaration(['var'], Binding)),
  ['if', '(', field('condition', Expr), many(field('conditionComma', ','), field('conditionRest', Expr)), ')', field('consequence', clause($)), opt('else', field('alternative', clause($)))],
  forStatement($, ForHead, ForAwaitHead, [when(awaitForms)]),
  ['while', '(', field('condition', Expr), many(field('conditionComma', ','), field('conditionRest', Expr)), ')', field('body', $)],
  // A do-while's `;` is optional even on its line (12.10.1: a `;` is inserted after the `)`
  // that ends it), so `do x; while (y) z` is two statements.
  ['do', field('body', $), 'while', '(', field('condition', Expr), many(field('conditionComma', ','), field('conditionRest', Expr)), ')', opt(';')],
  ['switch', '(', Expr, many(',', Expr), ')', '{', many(CaseClause), opt(DefaultClause, many(CaseClause)), '}'],
  // The expression is a RESTRICTED production (`return [no LineTerminator here] Expression`):
  // after a line break it starts the next statement, so `return` ⏎ `var b` is two. A ReturnStatement
  // is a Statement[+Return] (a function body's, never a static block's; at the top level it is read, as CommonJS runs a file).
  ['return', when('+return'), opt(sameLine, field('argument', Expr), many(field('argumentComma', ','), field('argumentRest', Expr))), asi()],
  // `throw [no LineTerminator here] Expression` (14.14): `throw` ⏎ `1` has no parse (no ASI there:
  // a `throw` with no expression is no statement).
  ['throw', sameLine, field('argument', Expr), many(field('argumentComma', ','), field('argumentRest', Expr)), asi()],
  // The label is a RESTRICTED production (`break [no LineTerminator here] Label`)
  // and a label can't be a reserved word — without both, `break` ⏎ `case "X":`
  // inside a switch eats `case` as the label and the whole switch cascades.
  // A label is a LabelIdentifier (14.13: `Identifier | [~Yield] yield | [~Await] await`): no reserved
  // word and not the context's operator words (`yield:` in a generator, `await:` in an async body,
  // `break yield;` there).
  ['break', opt(sameLine, notReservedExpr, field('label', Ident)), asi()],
  ['continue', opt(sameLine, notReservedExpr, field('label', Ident)), asi()],
  // TryStatement (14.15): a Catch, a Finally, or both, so `try {}` has no parse.
  ['try', field('body', Block), not(not(alt('catch', 'finally'))), opt('catch', opt('(', field('parameter', CatchParameter), ')'), field('handler', Block)), opt('finally', field('finalizer', Block))],
  arm('labelled', notReservedExpr, field('label', Ident), ':', field('item', clause($))),   // LabelledItem; the label a LabelIdentifier
  arm('empty', ';'),
  ['debugger', asi()],
  // `with ( Expression ) Statement` (14.11): the object is an Expression, a comma list included.
  ['with', '(', field('object', Expr), many(field('objectComma', ','), field('objectRest', Expr)), ')', field('body', $)],
  // Not after a start that begins a block or a declaration (`expressionStatement`): without the
  // lookahead, longest match lets the expression reading win wherever a tail makes it longer
  // (`{} .b`, `function f(){}\n(g)()`, `@dec class {}.x`).
  expressionStatement(Expr),
]);

// StatementListItem (14.2: `Statement | Declaration`): an element of a block's, a case clause's
// or the program's list. The Declarations a list adds to the Statements: a LexicalDeclaration
// (`let` / `const`, and `using` / `await using` from explicit resource management) and
// `Declaration` (functions, classes; the module items are the program's own, Decl). Where both readings start with `let`, the longer
// is the derivation (`let\nx = 1` declares; `let;` is the identifier).
const Stmt = rule(() => [
  Statement,
  arm('variable', ...variableDeclaration(['let', 'const'], Binding)),
  arm('using', opt(field('awaitKeyword', 'await'), when(awaitForms), sameLine), field('usingKeyword', 'using'), sameLine, field('binding', UsingBinding), many(field('bindingComma', ','), field('bindingRest', UsingBinding)), asi()),
  Declaration,
]);

// ── Declarations ──

const MemberName = rule(() => [
  Ident,
  PrivateField,
  String_,
  Number_,
  HexNumber,
  OctalNumber,
  BinaryNumber,
  BigInt_,
  LegacyNumber,
  arm('computed', field('bracket', '['), inCtx(field('expr', Expr)), field('bracketClose', ']')),
]);

// ── Member words ──
// A word that begins a member production (`static`, `async`, `accessor`, `get`, `set`, and
// TypeScript's modifiers, which build on this) is that keyword only where the start of a member
// follows it; otherwise it is the member's NAME (`static() {}`, `get = 1`, `static static;`,
// `@d accessor;`). The two readings part at that one token: the keyword reading goes on with a
// ClassElementName (an identifier name, a string, a number, a `#name`, `[`) or a `*`, the name
// reading with anything else (`(`, `=`, `;`, `}`, or, past a line break, the next member). What
// differs per word is one further condition, `memberWordRules`:
//   static        none: `static [ClassElementName | * | {]`, on any line (`static⏎x` is a
//                 static `x`; the static block `static {` is its own production)
//   get / set     the start is not `*` (`get ClassElementName`, on any line: `get⏎x() {}` is
//                 a getter, `get⏎*x() {}` a field `get` and a generator)
//   every other   the start is on the word's own line (`async [no LineTerminator here]`,
//                 `accessor [no LineTerminator here]`: `async⏎x() {}` is a field `async`)
// A word in no production takes a further token only where its own arm reads one (`accessor`
// a ClassElementName, no `*`), so the keyword reading fails there and so does the name reading,
// which cannot take a same-line member start either.
export const memberStart = alt(Ident, PrivateField, String_, Number_, HexNumber, OctalNumber, BinaryNumber, BigInt_, '[', '*');
export const memberAhead = not(not(memberStart));
export const memberWordRules: Record<string, Element[]> = { static: [], get: [not('*')], set: [not('*')] };
// `ahead` is the follower test; TypeScript's parameter modifiers pass their own (a parameter may
// also start with `{` or `...`).
export const memberWord = (words: string[], rules: Record<string, Element[]>, ahead: Element = memberAhead) => {
  const sameLineWords = words.filter(w => !(w in rules));
  return alt([
    alt(
      ...words.filter(w => w in rules).map(w => [w, ...rules[w]]),
      ...(sameLineWords.length ? [[alt(...sameLineWords), sameLine]] : []),
    ),
    ahead,
  ]);
};
const staticWord = memberWord(['static'], memberWordRules);
const asyncWord = memberWord(['async'], memberWordRules);
const accessorWord = memberWord(['accessor'], memberWordRules);
const getSetWord = memberWord(['get', 'set'], memberWordRules);
const getWord = memberWord(['get'], memberWordRules);
const setWord = memberWord(['set'], memberWordRules);
// Class member ( params ) body, with params+body routed to a [Await]/[Yield] family:
// plain methods reset (a method body has its OWN, non-inherited context — the spec's
// implicit function boundary), generators yield, async await, async-generators both.
// The MemberName stays OUTSIDE the family: a computed key `[e]` is evaluated in the
// ENCLOSING context, so it must inherit, not reset.
// A method, accessor or constructor has a body (MethodDefinition), after which nothing is
// needed: a `;` there is an empty class element of its own. A field ends as a statement does.
const memTail = (ctx: (...items: Element[]) => Element) => [field('paren', '('), sep(ctx(field('parameter', Param)), ','), ')', ctx(field('body', Block))];
// A class element (15.7 ClassElement, with the decorators proposal's DecoratorList and
// `accessor`): `;`, a static block, or a member's decorators, at most one `static`, and then one
// production, each word of which is a keyword only where `memberWord` says so. Inner alt() is
// first-match; its branches part at their first token (the word, `*`, or a name), so the first
// that matches is the only one. A member with no prefix whose name is the identifier
// `constructor` is the constructor (its keyword leaf); with a prefix it is a method named
// `constructor`.
const memberKinds = [
  arm('accessorField', field('accessorWord', accessorWord), field('key', MemberName), opt('=', jsFnCtx.plain(field('value', Expr))), asi()),
  arm('async', field('asyncWord', asyncWord), field('form', alt(
    arm('generatorMethod', field('asterisk', '*'), field('key', MemberName), ...memTail(jsFnCtx.asyncGenerator)),
    arm('method', field('key', MemberName), ...memTail(jsFnCtx.async)),
  ))),
  arm('generatorMethod', field('asterisk', '*'), field('key', MemberName), ...memTail(jsFnCtx.generator)),
  ...accessorArms(getWord, setWord),
  // Where `get` / `set` is the accessor keyword it is no name (`get⏎x;` has no derivation; the
  // same-line words cannot end a field before a member start anyway).
  arm('named', not(getSetWord), field('key', MemberName), field('tail', alt(
    arm('method', ...memTail(jsFnCtx.plain)),                                    // method (requires `(`)
    // field; it ends as a statement does
    arm('field', opt('=', jsFnCtx.plain(field('value', Expr))), asi()),
  ))),
];
const ClassMember = rule(() => [
  arm('empty', ';'),   // SemicolonClassElement: `class C { ; }`
  arm('staticBlock', 'static', staticBlockCtx(field('body', Block))),   // ClassStaticBlock: the body is [+Await] (await reserved), [~Return]
  arm('member', field('form', alt(
    arm('constructor', field('constructorKeyword', 'constructor'), ...memTail(jsFnCtx.plain)),
    arm('element', many(field('decorator', DecoratorExpr)), opt(field('staticWord', staticWord)), field('member', alt(...memberKinds))),
  ))),
]);

const ImportSpecifier = rule(() => [
  // The spec's two arms: ModuleExportName `as` ImportedBinding | ImportedBinding. The local name
  // is a BindingIdentifier; the name read from the module, before `as`, is an IdentifierName:
  // `import { if as x }`, not `import { if }` / `{ x as if }`.
  arm('renamed', field('imported', Ident), 'as', notReserved, field('local', Ident)),
  arm('plain', notReserved, field('local', Ident)),
  // arbitrary module namespace identifier (ES2022): `import { "str" as x }` — the
  // string form requires the rename (the local binding must be an identifier).
  arm('stringRenamed', field('imported', String_), 'as', notReserved, field('local', Ident)),
]);

// Export specifiers are WIDER than import ones: a ModuleExportName (identifier or
// string) is valid on BOTH sides and may stand alone (`export { x as "s" }`,
// `export { "a" as "b" } from "m"`).
const ExportSpecifier = rule(() => [
  arm('specifier', field('local', alt(Ident, String_)), opt('as', field('exported', alt(Ident, String_)))),
]);

// `{ a, b as c }` (NamedImports) and `* as ns` (NameSpaceImport), alone or after a default binding.
const namedImports = () => [field('brace', '{'), sep(field('specifier', ImportSpecifier), ','), field('braceClose', '}')];
const namespaceImport = () => [field('star', '*'), 'as', notReserved, field('namespace', Ident)];
const ImportClause = rule(() => [
  // import defer (Stage 3): `import defer NameSpaceImport FromClause`. `defer` is the phase only
  // before `* as`; elsewhere it is a name (`import defer from "m"`, `import defer, { a } from "m"`).
  arm('deferNamespace', field('deferKeyword', 'defer'), ...namespaceImport()),
  // default import, optionally followed by named `{…}` or namespace `* as x`
  arm('defaultBinding', notReserved, field('name', Ident), opt(',', field('bindings', alt(arm('named', ...namedImports()), arm('namespace', ...namespaceImport()))))),
  arm('named', ...namedImports()),
  arm('namespace', ...namespaceImport()),
]);

// A class declaration from its `class` keyword on. Decl writes it once bare and once after a
// declaration's decorators (below); gen-textmate expands it to recover the `class Ident … { … }` shape
// for highlighting.
const classDecl = ['class', ...jsBindingName, opt('extends', field('superClass', ClassHeritage)), field('bodyOpen', '{'), many(field('member', ClassMember)), field('bodyClose', '}')];
// A Declaration (14: HoistableDeclaration, ClassDeclaration; the LexicalDeclarations are Stmt's
// arms): one kind of StatementListItem (Stmt), and what `export` takes. The module items are not
// here: they are Decl's, which only Program reads.
const Declaration = rule(() => [
  ...fnArms(jsBindingName, Block),
  classDecl,   // a class with no decorator; with them, the decorator arm below
  // A declaration's decorators, parsed ONCE, then what they decorate. Under the decorators
  // proposal a DecoratorList belongs to a class: ClassDeclaration takes it (`@dec class C {}` is
  // one declaration); no other declaration takes decorators (`@dec function f() {}`).
  arm('decorated', many1(field('decorator', DecoratorExpr)), field('declaration', alt(arm('class_', ...classDecl)))),
]);

// A module's own item before Stmt (16.2: `ModuleItem : ImportDeclaration | ExportDeclaration |
// StatementListItem`): a Declaration, and the import and export declarations. Only Program
// reads it, so the module items stand only at the top level, never in a StatementList (a
// block's, a function body's, a case clause's): `{ export default null; }`, `function f() {
// import "m"; }` and `switch (x) { case 0: export {} }` have no parse. Program tries Decl
// before Stmt, so a top-level item tries one rule before Stmt, as a nested one does.
// `export Declaration` takes a Declaration, not another module item: `export import x from "m"`
// and `export export var x` have no parse.
const Decl = rule($ => [
  // A Declaration comes first: at the top level a leading `function` is a declaration, not an IIFE
  // expression statement (Program tries Decl before Stmt, so `function f(){}\n()=>{}` parses as a
  // declaration + arrow rather than longest-matching `function f(){}()`).
  Declaration,
  exportDeclaration(Declaration, [arm('variable', ...variableDeclaration(['var', 'let', 'const'], Binding))], [moduleOnly]),
  // An exported class's decorators are written before `export` or after it, not both
  // (`DecoratorList export [lookahead ≠ @] ClassDeclaration`, and the same with `default`): after
  // them come `export` / `export default` and an undecorated class, read by the export arms
  // (`$`); `@dec export var x`, `@dec export { a }`, `@dec export default x`, `@dec export @dec
  // class C {}` have no parse. A decorated class without `export` is Declaration's.
  arm('decorated', many1(field('decorator', DecoratorExpr)), field('declaration', alt(arm('export_', not(not(['export', opt('default'), 'class'])), field('decl', $))))),
  // A declaration that ends in a block needs nothing after it; every other one ends as a
  // statement does. After `default`, `function` and `class` start a declaration
  // (`export default [lookahead ∉ { function, async function, class }] AssignmentExpression`;
  // the inline alt is ordered, so their arms come first), so `export default class {} g()` is two.
  arm('exportDefault', field('exportKeyword', 'export'), moduleOnly, field('defaultKeyword', 'default'), field('declaration', alt(
    ...fnArms([opt(...jsBindingName)], Block),  // function
    arm('namedClass', many(field('decorator', DecoratorExpr)), 'class', ...jsBindingName, opt('extends', field('superClass', ClassHeritage)), field('bodyOpen', '{'), many(field('member', ClassMember)), field('bodyClose', '}')),  // named class
    arm('anonymousClass', many(field('decorator', DecoratorExpr)), 'class', opt('extends', field('superClass', ClassHeritage)), field('bodyOpen', '{'), many(field('member', ClassMember)), field('bodyClose', '}')),                          // anonymous class
    arm('expression', field('expr', Expr), asi()),   // catch-all: export default <expr>
  ))),
  arm('exportAll', field('exportKeyword', 'export'), moduleOnly, field('star', '*'), field('form', alt(arm('plain', 'from', ...moduleSpecifier), arm('aliased', 'as', field('exported', alt(Ident, String_)), 'from', ...moduleSpecifier))), asi()),   // the alias is a ModuleExportName
  arm('exportNamed', field('exportKeyword', 'export'), moduleOnly, field('brace', '{'), sep(field('specifier', ExportSpecifier), ','), field('braceClose', '}'), opt('from', ...moduleSpecifier), asi()),
  arm('importDeclaration', field('importKeyword', 'import'), moduleOnly, field('form', alt(
    arm('clause', field('clause', ImportClause), 'from', ...moduleSpecifier),   // import X from "m"
    // source phase imports (Stage 3): `import source ImportedBinding FromClause`; `import source
    // from "m"` is the default import of `source` (the clause arm), `import source from from "m"` this one.
    arm('source', field('sourceKeyword', 'source'), notReserved, field('name', Ident), 'from', ...moduleSpecifier),
    arm('bare', ...moduleSpecifier),                                            // import "m"
  )), asi()),
]);

// ── Entry ──

const Program = rule(() => [
  many(alt(Decl, Stmt)),   // Decl first: prefer declaration over IIFE expression-statement
]);

// ── Scope map ──
// The JS scope map: scopes every real-JS token. The TS grammar imports this and
// extends it with the type-only scope keys (storage.type.interface/type/enum/
// namespace, the keyof/as/satisfies/is/infer/asserts keyword.operator.expression
// entries, support.type.primitive) — those names are plain identifiers in JS, not
// types, so they are deliberately absent here.
export const jsScopes = {
  'keyword.control.conditional': ['if', 'else'],
  'keyword.control.switch': ['switch', 'case', 'default'],
  'keyword.control.loop': ['for', 'while', 'do', 'break', 'continue'],
  'keyword.control.flow': ['return', 'await', 'yield'],
  'keyword.control.trycatch': ['try', 'catch', 'finally', 'throw'],
  'keyword.other.debugger': ['debugger'],
  'keyword.control': ['with'],
  'keyword.control.import': ['import'],
  // `defer` before a namespace import, scoped by position (gen-textmate's phase-modifier handling), as in TypeScript.
  'keyword.control.import.phase': ['defer'],
  'keyword.control.export': ['export'],
  'keyword.control.from': ['from'],
  'storage.type': ['let', 'const', 'var', 'using'],
  // `const` and `using` also carry this marker subtype — a no-op for the keyword's own color
  // (`storage.type` wins, being declared first), but it tells the highlighter generator
  // that their binding names a CONSTANT. See gen-textmate's const-binding rule.
  'storage.type.const': ['const', 'using'],
  'storage.type.function': ['function', 'constructor'],
  'storage.type.class': ['class'],
  'storage.modifier': ['static', 'async', 'accessor', 'extends'],
  // a marker as `storage.type.const` is: the name behind such a word is a base (`isModifier` in src/editor/highlight-facts.ts)
  'storage.modifier.extends': ['extends'],
  'storage.type.property': ['get', 'set'],
  'keyword.control.as': ['as'],
  // an entry of its own for each word that is an operator, with the name VS Code gives it: themes colour these words one by one
  'keyword.operator.expression.instanceof': ['instanceof'],
  'keyword.operator.new': ['new'],
  'keyword.operator.expression.delete': ['delete'],
  'keyword.operator.expression.void': ['void'],
  'keyword.operator.expression.typeof': ['typeof'],
  'keyword.operator.expression.in': ['in'],
  'keyword.operator.expression.of': ['of'],
  'keyword.operator.assignment': ['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '??=', '||=', '&&='],
  'keyword.operator.comparison': ['==', '!=', '===', '!=='],
  'keyword.operator.relational': ['<', '>', '<=', '>='],
  'keyword.operator.logical': ['||', '&&', '??'],
  'keyword.operator.arithmetic': ['+', '-', '*', '/', '%', '**'],
  'keyword.operator.increment': ['++'],
  'keyword.operator.decrement': ['--'],
  'keyword.operator.logical.prefix': ['!', '~'],
  'keyword.operator.bitwise': ['|', '&', '^'],
  'keyword.operator.bitwise.shift': ['<<', '>>', '>>>'],
  // spread / rest: an operator on the element it spreads (TextMate's keyword.operator.spread)
  'keyword.operator.spread': ['...'],
  'storage.type.function.arrow': ['=>'],
  'punctuation.bracket.round': ['(', ')'],
  'punctuation.bracket.curly': ['{', '}'],
  'punctuation.bracket.square': ['[', ']'],
  'punctuation.accessor': ['.'],
  'punctuation.accessor.optional': ['?.'],
  'punctuation.terminator.statement': [';'],
  'punctuation.separator.comma': [','],
  'constant.language.boolean.true': ['true'],
  'constant.language.boolean.false': ['false'],
  'constant.language.null': ['null'],
  'constant.language.undefined': ['undefined'],
  'constant.language.numeric': ['NaN', 'Infinity'],
  'variable.language.this': ['this'],
  'variable.language.super': ['super'],
  'variable.language.arguments': ['arguments'],
  'support.class': ['Promise', 'Array', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Error', 'RegExp', 'Date', 'Object', 'Function', 'Symbol'],
  'support.variable': ['console', 'window', 'document', 'process', 'module', 'exports', 'global', 'globalThis'],
  'support.variable.property': ['.length', '.prototype', '.constructor'],
};

/** The scopes VS Code's JavaScript and TypeScript grammars give the brackets of a call, a group and a list, and a template with the
 *  `${` and `}` of its holes. (A theme that colours `punctuation` and not `meta.brace`, as Catppuccin does, would draw every bracket
 *  in another colour than people know.) */
export const jsTextmateScopes = {
  'punctuation.bracket.round': 'meta.brace.round',
  'punctuation.bracket.square': 'meta.brace.square',
  'string.quoted.other.template': 'string.template',
  'punctuation.separator.comma.parameter': 'punctuation.separator.parameter',
  // (`export default`, `a as default`; the clause `default:` of a switch keeps the role's name)
  'keyword.control.switch': { 'keyword.control.switch': ['switch', 'case'], 'keyword.control.default': ['default'] },
  // The words of the library are names like others there (`window.a` as `b.a`), and `module` and `exports` have a name of their own behind the role's.
  'support.variable': {
    '': ['console', 'window', 'document', 'process', 'global', 'globalThis'],
    'support.variable support.type.object.module': ['module', 'exports'],
  },
  // VS Code's name, and `meta.embedded` inside it: vscode-textmate (`_toStandardTokenType`) looks for that word anywhere in a scope and
  // takes the sign for code, not for a string, so that VS Code pairs `${` with `}` in an extension whose manifest has no `tokenTypes`.
  'meta.embedded.expression.sign': 'meta.template.expression.meta.embedded',
};

// Repository-key NAMING CONSTRAINT (官方命名「限制器」) — the SHARED ECMAScript half. For Monogram's
// source.js to be a repository-level DROP-IN for VS Code's official JavaScript grammar (and for the
// shared half of source.ts), the official repository KEY NAMES that external grammars `#include`
// (`source.js#qstring-double`, `#comment`, `#punctuation-comma`, …) must be the names Monogram
// NATIVELY emits. Monogram derives those keys under its OWN structural names (`#string-double`,
// `#linecomment`/`#blockcomment`, `#scope-punctuation-separator-comma`, …), so this maps each
// OFFICIAL name → the structural key(s) gen-textmate derived for the SAME construct; gen-textmate projects the
// repository through it at generation time, emitting the canonical name NATIVELY (a STRING value
// RENAMES the structural key — its old name ceases to exist — and rewrites every `#…` reference; an
// ARRAY value SYNTHESISES the `{patterns:[…]}` union the official grammar itself writes, resolving
// each member through the 1:1 renames first and dropping members absent from this grammar). It is
// PURELY a naming projection — no `match`/`begin`/`name` changes — so emitted tokenization is
// byte-for-byte unchanged (verified: test/repo-compat.ts + the byte-identical scope-array diff). The
// NAMES are ECMAScript DATA and belong here (the grammar definition may know JS — it already carries
// `jsScopes`); gen-textmate only looks them up + substitutes, so the engine stays language-agnostic.
//
// This file OWNS the shared ECMAScript vocabulary, so it owns these shared canonical names too;
// typescript.ts imports + spreads this map and adds its TS-only entries (type-parameters, casts,
// type-object, return-type, …). Every entry here was verified 1:1 against the official JavaScript
// grammar (same construct + same emitted scope) — see the per-construct audit. Official names that
// ALREADY name a real Monogram key (`expression`, `template`) are omitted (gen-textmate never clobbers an
// existing key). Deliberately NOT mapped: `null-literal`, `undefined-literal` and
// `numericConstant-literal`: official has a rule for each, and one rule reads all constants here.
export const jsBaseCanonical: Record<string, string | string[]> = {
  // 1:1 — RENAME the structural key (and every reference) to the official name.
  type: 'type-inner',
  'qstring-double': 'string-double',
  'qstring-single': 'string-single',
  'punctuation-comma': 'scope-punctuation-separator-comma',
  'punctuation-semicolon': 'scope-punctuation-terminator-statement',
  'punctuation-accessor': 'scope-punctuation-accessor',
  regex: 'regex-literal',
  'new-expr': 'new-expression',
  'parameter-name': 'declaration-param-name',
  directives: 'tripleslash',
  'this-literal': 'scope-variable-language-this',
  'super-literal': 'scope-variable-language-super',
  // Unions (official wrapper keys): members keep their structural names but are resolved through the
  // 1:1 renames above first — e.g. `tripleslash` → `directives`, `string-double` → `qstring-double`.
  comment: ['jsdoc', 'tripleslash', 'linecomment', 'blockcomment'],
  string: ['string-single', 'string-double', 'template'],
  // Rules this grammar needs no name for: they are here for `includedByOthers` below.
  'template-substitution-element': 'template-hole',
  'string-character-escape': 'template-escape',
  'object-literal': ['nested-brackets-curly'],
  'boolean-literal': ['scope-constant-language-boolean-true', 'scope-constant-language-boolean-false'],
  // in the order the tokens have in every other list, so that the five are one rule (join-match-rules.ts); no text is two of them
  'numeric-literal': ['hexnumber', 'octalnumber', 'binarynumber', 'bigint', 'number', 'legacynumber'],
};

// ── Grammar ──

/** The repository names that grammars of other extensions include one by one (`source.ts#expression`), and what for, as read in
 *  their public files. A name here is a promise: it stays, and its rule stands alone, which is to say that it ends where its
 *  own text does, unfinished code in it or not, and leaves the rest to the grammar that includes it. An include of a name that
 *  is not there is skipped without a word, so test/textmate-highlight-guards.ts includes each of them as such a grammar does. */
export const includedByOthers = {
  'template-substitution-element': 'the `${ }` in HTML, SQL and CSS literals (lit-html, Prisma, Astro)',
  'string-character-escape': 'the escapes in such a literal (Prisma, Astro)',
  'object-literal': 'an object between the braces of a value, `{{ a: { b }, c }}`: without it the first `}` ends the value (Astro, Svelte)',
  expression: 'the values in CSS literals and in bindings (styled-components, Vue Vine)',
  comment: 'the type parameters that are an attribute of a tag (Svelte)',
  'punctuation-comma': 'the same',
  type: 'the same; TypeScript alone has it',
  'type-parameters': 'the type arguments of a tag of a CSS literal (styled-components); TypeScript alone has it',
} as const;

/** What VS Code reads as code, not as part of the string or comment around it, so that suggestions open there while typing:
 *  a module's path, and the names and types of a doc comment. */
export const codeTokenTypes = { 'meta.import string.quoted': 'other', 'entity.name.type.instance.jsdoc': 'other', 'variable.other.jsdoc': 'other' } as const;

const javascript = defineGrammar({
  name: 'javascript',
  scopeName: 'source.js',
  params: { ...jsParams, ...jsOwnParams },
  goals: jsGoals,

  tokens: {
    // Comments must come before Regex_ to avoid /** ... */ being matched as regex
    Shebang, JSDoc, TripleSlash, LineComment, BlockComment,
    Ident, HexNumber, OctalNumber, BinaryNumber, BigInt: BigInt_,
    Number: Number_, LegacyNumber, String: String_, Template, Regex: Regex_,
    Decorator, PrivateField, HtmlOpenComment, HtmlCloseComment,
  },

  prec: jsPrec,
  ledPrec: jsLedPrecs,
  punctNotBefore: ecmaPunctNotBefore,

  // Every keyword the grammar lets be a name is also a name in the tree-sitter grammar (`get` as a
  // property key, `of` as a binding): the name readings cost about 3 MB of parser.c in all.
  treeSitterContextualNames: 'all',
  // tree-sitter GLR conflicts: the fixpoint of `tree-sitter generate`'s own LR(1) analysis of this
  // grammar (`node test/collect-conflicts.ts`), minus the tuples it reports as unnecessary. ECMAScript
  // genuinely needs them: `(a, b)` is a parenthesised expression or arrow params until `=>`, `{` opens a
  // block, object literal or destructuring pattern, and nested `new new Foo()` self-conflicts on
  // NewTarget's leading `new`.
  treeSitterConflicts: [
    ['expr'], ['stmt'], ['stmt', 'decl'], ['expr', 'decl'], ['program', 'stmt'], ['expr', 'param'],
    ['expr', 'new_target'], ['expr', 'block'], ['expr', 'member_name'], ['expr', 'prop'],
    ['member_name', 'stmt'], ['decl'], ['expr', 'binding_pattern'], ['expr', 'binding_element'],
    ['prop', 'binding_property'], ['member_name', 'binding_property'], ['expr', 'block', 'decl'],
    ['expr', 'array_binding_element'], ['expr', 'binding_property'], ['prop', 'member_name'],
    ['prop', 'member_name', 'binding_property'], ['stmt', 'param'], ['class_member'],
    ['expr', 'prop', 'export_specifier'], ['expr', 'export_specifier'],
    // `export { a }` is an export list or `export` + an expression statement `{ a }` (the guard that
    // keeps a statement from starting with `{` is a lookahead tree-sitter drops); with the statement's
    // end a token of its own (the line-end token), both readings meet at `a` before `}`.
    ['prop', 'export_specifier'],
    // A heritage's member tail after its NewTarget base (`extends a.b {}`): NewTarget's own `.b`, or
    // the heritage's `.b` on the base `a`; the interpreter's NewTarget takes it (longest match), and
    // the heritage's tails are for a call's or class expression's result (`extends f().b`).
    ['new_target', 'class_heritage'],
    // `for (var x` then `in`: a ForBinding, or Annex B's `var` Binding (its initializer required by
    // the grammar's lookahead, which tree-sitter drops) (test/collect-conflicts.ts, lane job 49021179497).
    ['binding', 'for_binding'],
    // A top-level Declaration is a Stmt's or Decl's (the program's item; it also holds the module
    // items), and `@dec class C {}` then `(` meets the class expression (test/collect-conflicts.ts,
    // lane jobs 49023204679, 49024684442).
    ['declaration', 'decl'], ['expr', 'declaration'],
    // The Statement rule (a sub-statement; one kind of list item, Stmt): where Stmt's tuples met a
    // statement form, Statement's meet it now (`{ a:` is a block's label or an object's key;
    // guessed without the CLI: owed a `node test/collect-conflicts.ts` run).
    ['statement'], ['member_name', 'statement'], ['program', 'statement'], ['statement', 'param'],
    ['stmt', 'statement'], ['expr', 'statement'], ['statement', 'block'],
  ],

  rules: {
    DecoratorExpr,
    Expr, Expression, SpreadElement, Prop, MemberName, NewTarget, ClassHeritage,
    Statement, Stmt, Block,
    BindingProperty, BindingElement, ArrayBindingElement, BindingPattern,
    Binding, UsingBinding, ForBinding, Param, CatchParameter, ForHead, ForAwaitHead, CaseClause, DefaultClause,
    Declaration, Decl, ClassMember,
    ImportClause, ImportSpecifier, ExportSpecifier,
    Program,
  },

  scopes: jsScopes,
  // `import('a')` is an operator beside its operand, as in VS Code's grammar, and no import declaration.
  contextualScopes: [{ literal: 'import', within: 'Expr.import_', scope: 'keyword.operator.expression.import' }],
  canonicalRepoNames: jsBaseCanonical,
  textmateScopes: jsTextmateScopes,

  entry: Program,
  // The expression rule (ECMAScript's Expression, a comma list): it parses a template's `${…}`
  // holes, and lets gen-textmate derive a `#expression` sub-grammar (used by expression-only embeds
  // like Vue's `{{ }}`, where statements are invalid).
  expression: Expression,
  // VS Code packaging (`--vscode`): `<` `>` in the unbalanced scopes are operators or a tag's, not brackets.
  manifest: {
    extensions: ['.js', '.mjs', '.cjs'],
    embeddedLanguages: { 'meta.tag.js': 'jsx-tags', 'meta.tag.attributes.js': 'javascript', 'meta.embedded.expression.js': 'javascript' },
    unbalancedBracketScopes: ['keyword.operator.relational', 'storage.type.function.arrow', 'keyword.operator.bitwise.shift', 'keyword.operator.assignment', 'punctuation.definition.tag'],
    tokenTypes: codeTokenTypes,
  },
});

// `.js` files hold JSX in practice, and VS Code's JavaScript colours it, so the highlighters are generated from
// JavaScript with the JSX layer. The parser stays ECMAScript's: an element is a syntax error in it.
export default {
  ...javascript,
  highlightAs: withJsx(javascript, { name: 'javascript', scopeName: 'source.js', spreadOperand: 'Expr', manifest: javascript.manifest }),
};
