// Regression contracts for env-spec-style DSL grammars (originally PR #9, ported to the
// current token-pattern-IR API). These lock down two user-facing behaviors:
//   1. an escaped backtick string keeps backtick delimiters in TextMate (no `"` fallback)
//   2. an indentation grammar WITHOUT `indent.blockScalar` does not enforce YAML multiline
//      quoted-scalar continuation rules (so `KEY="line1\nline2"` parses)
//
// Run with: node test/env-spec-regressions.ts
import { createParser } from '../src/interpreter/interpreter.ts';
import { alt, arm, defineGrammar, prefix, right, many, opt, rule, token, seq, star, altPattern, oneOf, noneOf, anyChar, never, range, plus, followedBy, notPrecededBy } from '../src/api.ts';
import { generateTmLanguage, textmateRefusals } from '../src/editor/gen-textmate.ts';
import { generateTreeSitter } from '../src/editor/gen-tree-sitter.ts';
import { monarchRefusals } from '../src/editor/gen-monarch.ts';
import { directRefusals } from '../src/editor/gen-direct.ts';
import { emitHighlighter } from '../src/emit.ts';
import { scratchDir } from './scratch.ts';

let ok = 0;
let fail = 0;
const check = (label: string, cond: boolean) => {
  if (cond) ok++;
  else { fail++; console.log(`  ✗ ${label}`); }
};

// ---------------------------------------------------------------------------
// Regression 1: escaped backtick strings keep backtick delimiters in TextMate.
//   token pattern: `(?:\\.|[^`\\])*`   escape: \\.
// ---------------------------------------------------------------------------
{
  const BT = token(
    seq('`', star(altPattern(seq('\\', anyChar()), noneOf(oneOf('`', '\\')))), '`'),
    { scope: 'string.quoted.other', string: true, escape: seq('\\', anyChar()) },
  );
  const File = rule(() => [[BT]]);
  const grammar = defineGrammar({ name: 'backtick-string', tokens: { BT }, rules: { File }, entry: File });

  const tm = generateTmLanguage(grammar);
  const btRepo = tm.repository.bt;
  check('tm: backtick token repository entry exists', !!btRepo);
  check('tm: backtick token begin delimiter is `', btRepo?.begin === '`');
  // (the token takes a `\` and the line end behind it, so a line that ends in one does not end the string)
  check('tm: backtick token end delimiter is `, or the end of a line no `\\` takes', btRepo?.end === '`|(?<!\\n)$');
}

// ---------------------------------------------------------------------------
// Regression 2: indentation grammars without blockScalar must NOT enforce YAML
// multiline quoted-scalar indentation rules.
// ---------------------------------------------------------------------------
{
  const WS = token(plus(oneOf(' ', '\t')), { skip: true });
  const INDENT = token(never(), {});
  const DEDENT = token(never(), {});
  const NEWLINE = token(never(), {});
  // KEY is `[A-Z_][A-Z0-9_]*` immediately followed by `=` (a lookahead).
  const KEY = token(
    seq(oneOf(range('A', 'Z'), '_'), star(oneOf(range('A', 'Z'), range('0', '9'), '_')), followedBy('=')),
    { identifier: true },
  );
  const DQ = token(
    seq('"', star(altPattern(seq('\\', anyChar()), noneOf(oneOf('"', '\\')))), '"'),
    { string: true, escape: seq('\\', anyChar()) },
  );

  const Value = rule(() => [[DQ]]);
  const Statement = rule(() => [[KEY, '=', Value, opt(NEWLINE)]]);
  const File = rule(() => [[many(Statement)]]);

  const grammar = defineGrammar({
    name: 'indent-no-blockscalar',
    tokens: { WS, INDENT, DEDENT, NEWLINE, KEY, DQ },
    rules: { Value, Statement, File },
    indent: {
      indentToken: 'INDENT',
      dedentToken: 'DEDENT',
      newlineToken: 'NEWLINE',
      flowOpen: ['('],
      flowClose: [')'],
    },
    entry: File,
  });

  const parser = createParser(grammar);
  let threw = false;
  try {
    // Regressed when YAML block-scalar continuation checks ran for ALL indentation grammars: KEY="a\nb"
    parser.parse('KEY="line1\nline2"');
  } catch {
    threw = true;
  }
  check('parser: multiline inline quoted value is accepted without blockScalar', !threw);
}


// ---------------------------------------------------------------------------
// Regressions 3–6: structured-comment highlighting — BEHAVIORAL SPEC.
//
// These are written against the *rendered output* (vscode-textmate tokenization
// of a real document), not the generated grammar's internal shape, so they pin
// the desired outcome independently of how the generators achieve it.
//
// The dialect under test is an env-spec-style DSL: comments carry a decorator
// DSL, so the PARSER must tokenize comment bodies — but a comment is still a
// comment to a THEME. The contract, line by line:
//
//   KEY=fn(retry=3, plain)         KEY = env key; retry = option key (attribute,
//                                  contextualScopes); plain = positional value
//   # a note with **bold** mark    prose dims as comment; **bold** = markup
//   # @dec(opt=1)                  decorator comments keep rich token scopes
//   # @import(                     an OPEN bracket continues the construct
//   #   first,                     across `#`-prefixed lines: content keeps its
//   #   pick=[                     token scopes; the line-start `#` is a
//   #     ITEM, # aside            continuation marker; `# aside` dims to EOL
//   #   ],
//   # )
//   # after                        construct closed → plain dim comment again
//
// And all of it is HIGHLIGHT-ONLY: the parser must produce a byte-identical
// CST whether or not the highlight metadata is declared.
// ---------------------------------------------------------------------------
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import vsctm from 'vscode-textmate';
import onigLib from 'vscode-oniguruma';

const { INITIAL, Registry, parseRawGrammar } = vsctm;
const { loadWASM, OnigScanner, OnigString } = onigLib;
const require = createRequire(import.meta.url);
const wasmBin = readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'));
await loadWASM(wasmBin.buffer.slice(wasmBin.byteOffset, wasmBin.byteOffset + wasmBin.byteLength));

function makeDialect(withHighlightMetadata: boolean) {
  const hspace = oneOf(' ', '\t');
  const alnum = oneOf(range('a', 'z'), range('A', 'Z'), range('0', '9'));
  const WS = token(plus(hspace), { skip: true, scope: 'meta.whitespace' });
  const DEC_NAME = token(seq('@', plus(alnum)), { scope: 'variable.annotation' });
  const HASH = token(seq(notPrecededBy(noneOf(' ', '\t', '\n', '\r')), '#'), {
    scope: 'comment.line',
    ...(withHighlightMetadata ? {
      lineComment: {
        richStarters: [DEC_NAME],
        continuationBrackets: [['(', ')'], ['[', ']']] as [string, string][],
        markup: [{ pattern: seq('**', star(noneOf('*', '\n')), '**'), scope: 'markup.bold' }],
      },
    } : {}),
  });
  const KEY = token(seq(plus(alnum), followedBy('=')), { scope: 'entity.name.tag' });
  const FN_NAME = token(seq(plus(alnum), followedBy(seq(star(hspace), '('))), { scope: 'variable.function' });
  const TEXT = token(plus(noneOf(' ', '\t', '\n', '#', '=', '@', '(', ')', '[', ']', ',', '*')), { scope: 'string.unquoted' });
  const ArgKV = rule(() => [[KEY, '=', TEXT]]);
  const Arg = rule(() => [ArgKV, TEXT]);
  const Args = rule(() => [['(', many(alt(Arg, ',', HASH)), ')']]);
  const Call = rule(() => [[FN_NAME, Args]]);
  const Part = rule(() => [DEC_NAME, Call, ArgKV, TEXT, KEY, '=', ',', '(', ')', '[', ']', '**']);
  const Comment = rule(() => [[HASH, many(Part)]]);
  const Item = rule(() => [[KEY, '=', alt(Call, TEXT), opt(Comment)]]);
  const Line = rule(() => [Item, Comment]);
  const File = rule(() => [[many(Line)]]);
  return defineGrammar({
    name: 'env-spec-dialect',
    tokens: { WS, HASH, DEC_NAME, KEY, FN_NAME, TEXT },
    rules: { ArgKV, Arg, Args, Call, Part, Comment, Item, Line, File },
    ...(withHighlightMetadata ? {
      contextualScopes: [{ token: KEY, within: [ArgKV], scope: 'entity.other.attribute-name' }],
    } : {}),
    entry: File,
  });
}

const DOC = [
  'KEY=fn(retry=3, plain)',
  '# a note with **bold** mark',
  '# @dec(opt=1)',
  '# @import(',
  '#   first,',
  '#   pick=[',
  '#     ITEM, # aside',
  '#   ],',
  '# )',
  '# after',
  '# @dec2=someFn(',
  '#   argone,',
  '#   keytwo=v,',
  '# )',
  'NEXT=ok',
];

async function tokenizeDoc(grammarDef: ReturnType<typeof makeDialect>) {
  const tm = generateTmLanguage(grammarDef);
  const registry = new Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (p: string[]) => new OnigScanner(p),
      createOnigString: (str: string) => new OnigString(str),
    }),
    loadGrammar: async (scopeName: string) => scopeName === 'source.env-spec-dialect'
      ? parseRawGrammar(JSON.stringify(tm), 'g.json') : null,
  });
  const grammar = (await registry.loadGrammar('source.env-spec-dialect'))!;
  let stack = INITIAL;
  return DOC.map((line) => {
    const r = grammar.tokenizeLine(line, stack);
    stack = r.ruleStack;
    return r.tokens.map((t) => ({ text: line.slice(t.startIndex, t.endIndex), scopes: t.scopes }));
  });
}

type Span = { text: string; scopes: string[] };
// the scopes painted on `text` in DOC line `lineNo` (1-based); nth occurrence via `skip`
function paint(lines: Span[][], lineNo: number, text: string, skip = 0): string[] {
  let seen = 0;
  for (const span of lines[lineNo - 1]) {
    if (span.text.includes(text) || (text.length > span.text.length && span.text.trim() !== '' && text.includes(span.text.trim()) && span.text.trim().length > 2)) {
      if (seen === skip) return span.scopes;
      seen += 1;
    }
  }
  return [];
}
const has = (scopes: string[], frag: string) => scopes.some((sc) => sc.includes(frag));

{
  const lines = await tokenizeDoc(makeDialect(true));

  // ── Regression 3: contextual scopes — the SAME token, three different paints ──
  check('spec: a top-level env key keeps its declared scope', has(paint(lines, 1, 'KEY'), 'entity.name.tag'));
  check('spec: an option key inside call args paints as an attribute name', has(paint(lines, 1, 'retry'), 'entity.other.attribute-name'));
  check('spec: a positional arg value is NOT an attribute name', !has(paint(lines, 1, 'plain'), 'attribute-name') && has(paint(lines, 1, 'plain'), 'string.unquoted'));
  check('spec: the callee keeps its function scope', has(paint(lines, 1, 'fn'), 'function'));

  // ── Regression 4: plain comments dim; markup highlights ──
  check('spec: plain comment prose paints as comment, not as a value string', has(paint(lines, 2, 'a note with'), 'comment.line') && !has(paint(lines, 2, 'a note with'), 'string.unquoted'));
  check('spec: the comment introducer is comment punctuation', has(paint(lines, 2, '#'), 'punctuation.definition.comment'));
  check('spec: declared markup highlights inside plain comments', has(paint(lines, 2, '**bold**'), 'markup.bold'));

  // ── Regression 5: decorator comments stay rich ──
  check('spec: a decorator in a rich comment keeps its annotation scope', has(paint(lines, 3, '@dec'), 'variable.annotation'));
  check('spec: an option key inside a decorator call paints as an attribute name', has(paint(lines, 3, 'opt'), 'entity.other.attribute-name'));

  // ── Regression 6: multi-line constructs — an open bracket continues the construct ──
  check('spec: construct content on a continuation line keeps its token scope (not dimmed)', has(paint(lines, 5, 'first'), 'string.unquoted'));
  check('spec: the line-start `#` inside a construct is a continuation marker (comment punctuation)', has(paint(lines, 5, '#'), 'punctuation.definition.comment'));
  check('spec: a nested option key on a continuation line paints as an attribute name', has(paint(lines, 6, 'pick'), 'entity.other.attribute-name'));
  check('spec: a nested array element keeps its token scope', has(paint(lines, 7, 'ITEM'), 'string.unquoted'));
  check('spec: an embedded `# aside` after content dims to end-of-line', has(paint(lines, 7, 'aside'), 'comment.line') && !has(paint(lines, 7, 'aside'), 'string.unquoted'));
  check('spec: after the construct closes, a plain comment dims again', has(paint(lines, 10, 'after'), 'comment.line') && !has(paint(lines, 10, 'after'), 'string.unquoted'));

  // ── Regression 7: a CALL opening a construct must not leak past its closer ──
  // `# @dec2=someFn(` … `# )` — the call-args region must be continuation-aware; a
  // naive callee-anchored region would treat `# )` as an embedded comment, never see
  // the closer, and swallow the FOLLOWING config item into the comment.
  check('spec: a call construct keeps continuation content rich', has(paint(lines, 12, 'argone'), 'string.unquoted'));
  check('spec: a nested option key in a call construct paints as an attribute name', has(paint(lines, 13, 'keytwo'), 'entity.other.attribute-name'));
  check('spec: the call construct ends at its `# )` closer', has(paint(lines, 15, 'NEXT'), 'entity.name.tag') && !has(paint(lines, 15, 'NEXT'), 'comment'));
  check('spec: the config item after the construct is not comment-scoped at all', !has(paint(lines, 15, 'ok'), 'comment'));
}

// ── Highlight metadata is HIGHLIGHT-ONLY: identical CSTs with and without it ──
{
  const withMeta = createParser(makeDialect(true));
  const withoutMeta = createParser(makeDialect(false));
  const text = DOC.join('\n');
  const a = JSON.stringify(withMeta.parse(text));
  const b = JSON.stringify(withoutMeta.parse(text));
  check('spec: the parser CST is byte-identical with and without highlight metadata', a === b);
}

// ── Without the metadata, generation is unchanged (the features are opt-in) ──
{
  const plainGrammar = makeDialect(false);
  const tm = generateTmLanguage(plainGrammar);
  check('spec: without lineComment metadata the comment token stays a flat match', typeof tm.repository.hash?.match === 'string' && tm.repository.hash?.begin === undefined);
  check('spec: without contextualScopes no construct regions are derived', !Object.keys(tm.repository).some((k) => k.startsWith('ctx-')));
}

// ── tree-sitter: the same contextualScopes declaration becomes exact queries ──
{
  const ts = generateTreeSitter(makeDialect(true), 'env-spec-dialect');
  check('spec: tree-sitter emits an exact rule-scoped capture for the contextual scope', ts.highlightsScm.includes('(arg_kv (key) @attribute)'));
  check('spec: contextual captures come last (highlight resolution is last-wins)', ts.highlightsScm.lastIndexOf('(arg_kv (key) @attribute)') > ts.highlightsScm.lastIndexOf('] @'));
}

// ── tree-sitter conflicts come only from the grammar's own declaration ──
// Rule names shared with the ECMAScript grammars (`stmt`, `program`, `expr`, `decl`) used to pick up
// their conflict tuples by name; a grammar now gets exactly the tuples it declares.
{
  const Ident = token(plus(range('a', 'z')));
  const make = (treeSitterConflicts?: string[][]) => {
    const Expr = rule(() => [[Ident]]);
    const Decl = rule(() => [['let', Ident]]);
    const Stmt = rule(() => [[Decl], [Expr, ';']]);
    const Program = rule(() => [[many(Stmt)]]);
    return defineGrammar({ name: 'conflict-decl', scopeName: 'source.conflict-decl', tokens: { Ident }, rules: { Expr, Decl, Stmt, Program }, entry: Program, treeSitterConflicts });
  };
  check('conflicts: an undeclared grammar emits none, even with ECMAScript rule names', !generateTreeSitter(make(), 'conflict-decl').grammarJs.includes('conflicts:'));
  check('conflicts: a declared tuple is emitted', generateTreeSitter(make([['stmt', 'decl']]), 'conflict-decl').grammarJs.includes('[$.stmt, $.decl]'));
  let err = '';
  try { generateTreeSitter(make([['stmt', 'type']]), 'conflict-decl'); } catch (e) { err = (e as Error).message; }
  check(`conflicts: a tuple naming an undefined symbol is rejected (${err})`, /undefined symbol\(s\): type$/.test(err));
}

// ── contextualScopes on a LITERAL: one `:` scoped by its enclosing rule ──
// `a: f(b: 1, c: 2)`: the label's `:` has the `scopes` scope (punctuation.separator.label), a named
// argument's `:` the entry's (keyword.operator.assignment, a distinct capture / Monarch token so a
// reader that ignores the entry shows). Each reader either scopes every `:` as declared or refuses.
{
  const Name = token(plus(range('a', 'z')), { identifier: true });
  const Num = token(plus(range('0', '9')));
  const Comment = token(seq('#', star(noneOf('\n'))), { skip: true, scope: 'comment.line' });   // the direct highlighter's trivia needs a skip token
  const Arg = rule(() => [[Name, ':', Num]]);
  const Call = rule(() => [[Name, '(', opt(Arg, many(',', Arg)), ')']]);
  const Label = rule(() => [[Name, ':', alt(Call, Num)]]);
  const File = rule(() => [[many(Label)]]);
  const g = defineGrammar({
    name: 'ctxlit', scopeName: 'source.ctxlit', tokens: { Name, Num, Comment }, rules: { Arg, Call, Label, File }, entry: File,
    scopes: { 'punctuation.separator.label': [':'] },
    contextualScopes: [{ literal: ':', within: Arg, scope: 'keyword.operator.assignment' }],
  });
  const src = 'a: f(b: 1, c: 2)';
  const colons = [...src.matchAll(/:/g)].map((m) => m.index!);
  const want = ['punctuation.separator.label', 'keyword.operator.assignment', 'keyword.operator.assignment'];
  // TextMate
  const tm = generateTmLanguage(g);
  const registry = new Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new OnigScanner(p), createOnigString: (str: string) => new OnigString(str) }),
    loadGrammar: async (scopeName: string) => scopeName === 'source.ctxlit' ? parseRawGrammar(JSON.stringify(tm), 'g.json') : null,
  });
  const toks = (await registry.loadGrammar('source.ctxlit'))!.tokenizeLine(src, INITIAL).tokens;
  const tmAt = (i: number) => toks.find((t) => t.startIndex <= i && i < t.endIndex)!.scopes.at(-1)!;
  check(`ctx-literal: TextMate scopes each \`:\` by its rule (saw ${colons.map(tmAt).join(', ')})`, colons.every((i, k) => tmAt(i) === `${want[k]}.ctxlit`));
  // tree-sitter: the entry is an exact query on the literal, after the flat literal captures
  const scm = generateTreeSitter(g, 'ctxlit').highlightsScm;
  check('ctx-literal: tree-sitter emits `(arg ":" @operator)`, last', scm.includes('(arg ":" @operator)') && scm.lastIndexOf('(arg ":" @operator)') > scm.lastIndexOf('":" @punctuation.delimiter'));
  // the direct highlighter (the emitted TypeScript module, run from a scratch directory)
  const dir = scratchDir('env-spec-ctxlit');
  writeFileSync(join(dir, 'ctxlit-highlight.ts'), emitHighlighter(g));
  const hl = await import(pathToFileURL(join(dir, 'ctxlit-highlight.ts')).href) as { highlight(s: string): { spans: Uint32Array }; HIGHLIGHT_ROLES: readonly string[] };
  const { spans } = hl.highlight(src);
  const roleAt = (i: number) => { for (let k = 0; k < spans.length; k += 3) if (spans[k]! <= i && i < spans[k + 1]!) return hl.HIGHLIGHT_ROLES[spans[k + 2]!]!; return ''; };
  check(`ctx-literal: the direct highlighter scopes each \`:\` by its rule (saw ${colons.map(roleAt).join(', ')})`, colons.every((i, k) => roleAt(i) === want[k]));
  // Monarch renders no rule context for a token-stream grammar: the entry is a recorded refusal
  const refused = monarchRefusals(g);
  check(`ctx-literal: Monarch records a refusal for the entry (saw ${JSON.stringify(refused)})`, refused.some((r) => r.construct.includes('contextualScopes') && r.construct.includes('":"')));
  // TextMate places entries only in its derived call-argument regions: a grammar without one gets
  // the entry as a recorded refusal, not a silent drop
  const NoCall = rule(() => [[Name, ':', Num]]);
  const NoCallFile = rule(() => [[many(NoCall)]]);
  const flat = defineGrammar({ name: 'ctxflat', scopeName: 'source.ctxflat', tokens: { Name, Num, Comment }, rules: { NoCall, NoCallFile }, entry: NoCallFile,
    contextualScopes: [{ literal: ':', within: NoCall, scope: 'keyword.operator.assignment' }] });
  const tmRefused = textmateRefusals(flat);
  check(`ctx-literal: TextMate records a refusal for an entry it places nowhere (saw ${JSON.stringify(tmRefused)})`, tmRefused.some((r) => r.construct === 'contextualScopes ":" within NoCall'));
  check('ctx-literal: TextMate records none for an entry it places (inside call arguments)', textmateRefusals(g).length === 0);
}

// ── A string left open ends with its line unless a backslash takes the line end: an odd number of them ──
{
  const BT = token(seq('`', star(altPattern(seq('\\', anyChar()), noneOf(oneOf('`', '\\')))), '`'), { scope: 'string.quoted.other', string: true, escape: seq('\\', anyChar()) });
  const File = rule(() => [[BT]]), tm = generateTmLanguage(defineGrammar({ name: 'btline', scopeName: 'source.btline', tokens: { BT }, rules: { File }, entry: File }));
  const registry = new Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new OnigScanner(p), createOnigString: (str: string) => new OnigString(str) }),
    loadGrammar: async () => parseRawGrammar(JSON.stringify(tm), 'g.json'),
  });
  const g = (await registry.loadGrammar('source.btline'))!;
  const goesOn = [0, 1, 2, 3].map((n) => g.tokenizeLine('b', g.tokenizeLine('`a' + '\\'.repeat(n), INITIAL).ruleStack).tokens[0]!.scopes.length > 1);
  check(`tm: an open backtick string goes on below after 1 and 3 backslashes, not after 0 and 2 (saw ${goesOn})`, String(goesOn) === 'false,true,false,true');
}

// ── contextualScopes on a KEYWORD, within one named arm of a rule ('Rule.arm') ──
// `go (1)` and `go a` are arms of one rule: TextMate tells them by what follows the word, tree-sitter,
// Monarch and the direct highlighter refuse the arm by its name, and a name that is no arm's is an error.
{
  const Name = token(plus(range('a', 'z')), { identifier: true });
  const Num = token(plus(range('0', '9')));
  const make = (within: string) => {
    const Stmt = rule(() => [arm('jump', 'go', '(', Num, ')'), arm('walk', 'go', Name)]);
    const File = rule(() => [[many(Stmt)]]);
    return defineGrammar({ name: 'ctxarm', scopeName: 'source.ctxarm', tokens: { Name, Num }, rules: { Stmt, File }, entry: File,
      scopes: { 'keyword.control': ['go'] }, contextualScopes: [{ literal: 'go', within, scope: 'keyword.operator.go' }] });
  };
  const g = make('Stmt.jump'), tm = generateTmLanguage(g);
  const registry = new Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new OnigScanner(p), createOnigString: (str: string) => new OnigString(str) }),
    loadGrammar: async () => parseRawGrammar(JSON.stringify(tm), 'g.json'),
  });
  const line = 'go a go (1)', toks = (await registry.loadGrammar('source.ctxarm'))!.tokenizeLine(line, INITIAL).tokens;
  const at = (i: number) => toks.find((t) => t.startIndex <= i && i < t.endIndex)!.scopes.at(-1)!;
  check(`ctx-arm: TextMate scopes the word by its arm (saw ${at(0)}, ${at(5)})`, at(0) === 'keyword.control.ctxarm' && at(5) === 'keyword.operator.go.ctxarm' && textmateRefusals(g).length === 0);
  const named = (r: { construct: string }[]) => r.length === 1 && r[0]!.construct === 'contextualScopes "go" within Stmt.jump';
  check('ctx-arm: Monarch, tree-sitter and the direct highlighter refuse it by name', [monarchRefusals(g), generateTreeSitter(g, 'ctxarm').refusals, directRefusals(g)].every(named));
  const walk = make('Stmt.walk');   // what follows `go` there is a name: no literal tells the arm
  check(`ctx-arm: TextMate refuses a place nothing tells (saw ${JSON.stringify(textmateRefusals(walk))})`, textmateRefusals(walk).some((r) => r.construct === 'contextualScopes "go" within Stmt.walk'));
  for (const [place, says] of [['Stmt.fly', /'Stmt\.fly' names no arm/], ['Go.jump', /'Go\.jump' names no arm/], ['Stmt', /'Stmt' names no arm/]] as const) {
    let err = ''; try { make(place); } catch (e) { err = (e as Error).message; }
    check(`ctx-arm: '${place}' is an error at load (${err})`, says.test(err));
  }
}

// ── An operator that is a word is a keyword where only an expression is read (a template's `{{ wait x }}`) ──
{
  const Name = token(plus(range('a', 'z')), { identifier: true });
  const Expr = rule($ => [[Name], [prefix, $]]);
  const Stmt = rule(() => [['go', Expr]]);
  const File = rule(() => [[many(Stmt)]]);
  const tm = generateTmLanguage(defineGrammar({ name: 'opword', scopeName: 'source.opword', tokens: { Name }, prec: [right(prefix('wait'))], rules: { Expr, Stmt, File }, entry: File, expression: Expr,
    scopes: { 'keyword.control': ['go', 'wait'] } }));
  const host = { scopeName: 'text.host', patterns: [{ include: 'source.opword#expression' }] };
  const registry = new Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new OnigScanner(p), createOnigString: (str: string) => new OnigString(str) }),
    loadGrammar: async (scope: string) => parseRawGrammar(JSON.stringify(scope === 'text.host' ? host : tm), 'g.json'),
  });
  const saw = (await registry.loadGrammar('text.host'))!.tokenizeLine('wait x', INITIAL).tokens[0]!.scopes.at(-1);
  check(`expr-op-word: a word of the precedence table is a keyword in #expression (saw ${saw})`, saw === 'keyword.control.opword');
}

console.log(
  fail === 0
    ? `\n${ok}/${ok} env-spec regression checks pass`
    : `\n${fail} FAILED (of ${ok + fail})`,
);
process.exit(fail === 0 ? 0 : 1);
