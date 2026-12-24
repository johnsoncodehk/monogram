// The lexer generator — the ONE implementation of the grammar's lexical semantics. Every
// consumer runs code this file emits: the interpreter (interpreter.ts) compiles a standalone
// JavaScript tokenizer from it (compileTokenizer), which is also the oracle the portable
// targets' lexers (src/ir/lex-family.ts) are checked against. Nothing dispatches over grammar
// data at runtime: matcher lists, first-char filters and punct-literal groups are baked into
// one `switch (charCode)` whose cases hold exactly the candidate regexes (declaration order)
// and a punct compare-chain (longest-first); regex-vs-division context and paren-head
// tracking are int-table loads on the token's interned k/t. The opt-in modes — markup
// (text / tag / raw-text), indentation (INDENT / DEDENT / NEWLINE, block scalars, raw blocks,
// flow collections, compact notation, tag-handle scope) and newline-only — are emitted only
// for a grammar that declares them, in the same main loop.
//
// Tokens land in struct-of-arrays columns (tkK/tkT/tkOff/tkEnd/tkFl/tkDp/tkPd + tokN) with
// no text: a token's text is always its source span (indent-mode engine tokens are zero-width;
// a newline-mode NEWLINE spans its line break).
// Flag bits: 1 newlineBefore, 2 commentBefore, 4 multilineFlowBefore, 8 '(' heads a control
// group. test/lexer-verify.ts gates the output against the golden token streams.
import { markupOf, codeRegionOf, rootRawTextOf, attributeAssignOf, attributeValueTexts, innerTagTokenPlan, inertPlanOf, type CodeElementRegion, type InertPlan } from '../grammar/markup-view.ts';
import type { Grammar, ElementRegion, IndentConfig, NewlineConfig, TokenDecl, TokenPattern } from '../grammar/types.ts';
import { collectLiterals, gtComposites, isKeywordLiteral, punctNotBeforeOf, tokenGates, type TokenGate } from '../grammar/grammar-utils.ts';
import { type Directives, SIGNATURE_ENDS, SIGNATURE_LOOK, directivesOf, signatureStart, triviaPattern, tagBlankOf, tagOpenInTag, tagOpenOnlyOpensTags, textStopInRun } from '../grammar/grammar-analysis.ts';
import { identifierClassesOf } from '../grammar/uni-ident.ts';
import { type CSet, info as patternInfo, oneChar, union } from '../grammar/lex-match-plan.ts';
import {
  tokenBlockPatternFirstCharSet, tokenBlockPatternSource, tokenPatternCharLoop,
  tokenPatternAnchorKinds, tokenPatternFirstCharSet, tokenPatternSource, tokenPatternToRegex,
} from '../grammar/token-pattern.ts';

// The public token model: fresh objects owned by the caller.
// type = the token decl name, '' for a punctuation literal, or one of the synthetic template
// piece types `$templateHead/$templateMiddle/$templateTail`; text = source.slice(offset, end).
export interface Token {
  type: string;
  text: string;
  offset: number;
  k: number;      // interned TYPE kind
  t: number;      // interned LITERAL kind: keyword int for a named token's text, punct int for a '' token's
  newlineBefore: boolean;        // a line terminator preceded this token (ASI / "no LineTerminator here")
  commentBefore: boolean;        // a comment was skipped before this token (a comment ENDS a plain scalar)
  multilineFlowBefore: boolean;  // the flow collection that closed right before this token spanned >1 line
}

// Everything the lexer reads from a grammar: the token declarations, the literal vocabulary
// (rule literals + operator values — the punctuation table), and the mode configs.
export interface LexSpec {
  tokens: TokenDecl[];
  literals: string[];
  // Literals the lexer never forms (they keep their ids): the parser composes them (gtComposites).
  composed?: string[];
  // Punctuators not formed before a unit of a class (Grammar.punctNotBefore, read by punctNotBeforeOf).
  punctNotBefore?: Readonly<Record<string, TokenPattern>>;
  elements?: ElementRegion | null;
  // How code enters an element region (derived: grammar-analysis.ts tagOpenOnlyOpensTags):
  // 'always' = every `tagOpen` in code opens an element; ABSENT = only one where an operand
  // may start (`!prevIsValue()` and the `typeParameters` vetoes).
  elementEntry?: 'always';
  // Whether a tagOpen can stand in a tag (derived: grammar-analysis.ts tagOpenInTag): then it is code there.
  elementTagOpenInTag?: true;
  // A tag's whitespace when it is not the engine's (derived: grammar-analysis.ts tagBlankOf).
  elementTagBlank?: [number, number][];
  // Whether a text token can start inside a text run (derived: grammar-analysis.ts textStopInRun).
  elementTextStopInRun?: true;
  // The region's directives (derived: grammar-analysis.ts directivesOf); ABSENT when it has none.
  elementDirectives?: Directives;
  // What the lexer reads of the root region's inert elements (derived: markup-view.ts inertPlanOf); ABSENT without `elements.inert`.
  elementInert?: InertPlan;
  indent?: IndentConfig | null;
  newline?: NewlineConfig | null;
  // Whitespace is read by the tokens, not skipped (Grammar.whitespace).
  whitespace?: 'token';
  // The skip tokens read in some goals or at a line's start only (grammar-utils.ts tokenGates); ABSENT when it has none.
  gates?: Record<string, TokenGate>;
}

export function lexSpecOf(grammar: Grammar): LexSpec {
  const lits = new Set<string>();
  for (const rule of grammar.rules) for (const l of collectLiterals(rule.body)) lits.add(l);
  for (const level of grammar.precs) for (const op of level.operators) lits.add(op.value);
  // a root region (a markup file) is lexed as it is declared; a region entered from code also gets
  // its derived entry and directives
  const root = grammar.elements?.entry === 'root' ? grammar.elements : undefined;
  if (grammar.markup && !root) markupOf(grammar);  // refuses markup facts without a root region, by name
  if (root) rootRawTextOf(grammar);  // the root's own raw list, checked
  const region = root ? undefined : codeRegionOf(grammar);
  return { tokens: grammar.tokens, literals: [...lits], composed: gtComposites(grammar),
    ...(grammar.punctNotBefore ? { punctNotBefore: grammar.punctNotBefore } : {}),
    ...(tokenGates(grammar) ? { gates: tokenGates(grammar)! } : {}),
    ...(grammar.elements && tagOpenInTag(grammar, grammar.elements) ? { elementTagOpenInTag: true as const } : {}),
    ...(grammar.elements && tagBlankOf(grammar, grammar.elements) ? { elementTagBlank: tagBlankOf(grammar, grammar.elements)! } : {}),
    ...(grammar.elements && textStopInRun(grammar, grammar.elements) ? { elementTextStopInRun: true as const } : {}),
    ...(root ? { elements: root } : {}),
    ...(root && inertPlanOf(grammar) ? { elementInert: inertPlanOf(grammar)! } : {}),
    ...(region ? { elements: { ...region, ...(region.tagTokens ? { tagTokens: grammar.elements!.tagTokens } : {}) }, ...(tagOpenOnlyOpensTags(grammar, region) ? { elementEntry: 'always' as const } : {}), ...directivesSpec(grammar, region) } : {}), indent: grammar.indent, newline: grammar.newline, ...(grammar.whitespace ? { whitespace: grammar.whitespace } : {}) };
}
// The derived directives, or a loud refusal of every arm the lexer could not find in text.
function directivesSpec(grammar: Grammar, region: CodeElementRegion): { elementDirectives?: Directives } {
  const d = directivesOf(grammar, region);
  if (d === null) return {};
  if (d.refused.length) throw new Error(`elements: ${d.refused.length} directive arm(s) the lexer cannot find in text (docs/REGIONS.md, "Directives"):\n${d.refused.map(r => `  ${r.arm}: ${r.reason}`).join('\n')}`);
  return d.openers.length || d.blocks.length ? { elementDirectives: d } : {};
}

export interface LexerSymtab {
  typeKind: Map<string, number>;
  kwLitKind: Map<string, number>;
  puLitKind: Map<string, number>;
  KIND_PUNCT: number;
  KIND_NAMED_FALLBACK: number;
}

// The interned id spaces for a spec alone (the emitted parser derives a superset from its
// grammar analysis and passes that instead): '' = 1, the three template pieces 2..4, declared
// token names from 5, '$error' (a recovered unexpected character) one past them; literal ints
// keyword-first, punctuation after.
function lexSymtab(spec: LexSpec): LexerSymtab {
  const typeKind = new Map<string, number>([['', 1], ['$templateHead', 2], ['$templateMiddle', 3], ['$templateTail', 4]]);
  let next = 5;
  for (const t of spec.tokens) if (!typeKind.has(t.name)) typeKind.set(t.name, next++);
  typeKind.set('$error', next);
  const kwLitKind = new Map<string, number>(), puLitKind = new Map<string, number>();
  let lit = 1;
  for (const l of spec.literals) if (isKeywordLiteral(l) && !kwLitKind.has(l)) kwLitKind.set(l, lit++);
  for (const l of spec.literals) if (!isKeywordLiteral(l) && !puLitKind.has(l)) puLitKind.set(l, lit++);
  return { typeKind, kwLitKind, puLitKind, KIND_PUNCT: 1, KIND_NAMED_FALLBACK: next };
}

// Column element types: Uint8 when the kind / literal id spaces fit a byte.
function columnTypes(st: LexerSymtab): { kArr: string; tArr: string } {
  const tMax = Math.max(1, ...st.kwLitKind.values(), ...st.puLitKind.values());
  return { kArr: st.KIND_NAMED_FALLBACK <= 255 ? 'Uint8Array' : 'Uint16Array', tArr: tMax <= 255 ? 'Uint8Array' : 'Uint16Array' };
}

// Grammar strings reach the emitted source only through J or as numbers.
const J = (v: unknown) => JSON.stringify(v);

// The token columns the lexer writes, with their growth and the EOF-relative span decode
// (an incremental session stores suffix spans as value − (srcLen + 1); batch lexes are all
// positive).
function emitTokenColumns(st: LexerSymtab): string {
  const { kArr, tArr } = columnTypes(st);
  return String.raw`// ── Token stream: struct-of-arrays (no per-token object, no eager text) ──
// tkK = type kind, tkT = literal kind, tkOff/tkEnd = source span, tkFl = stamp bits
// (1 newlineBefore, 2 commentBefore, 4 multilineFlowBefore, 8 control-head '('). Token text is
// its source span, materialized only on demand. The arrays persist across lexes and grow by
// doubling.
let tkK = new ${kArr}(4096);
let tkT = new ${tArr}(4096);
let tkOff = new Int32Array(4096);
let tkEnd = new Int32Array(4096);
let tkFl = new Uint8Array(4096);
// lexer-state depth records per token (windowed relex restart/resync safety):
// tkDp = template-interp stack depth, tkPd = paren-head stack depth, both AS RECORDED
// at the token's push.
let tkDp = new Uint8Array(4096);
let tkPd = new Uint16Array(4096);
let tkCap = 4096;
let tokN = 0;
let srcLenP1 = 1;
let negFrom = 0x7fffffff;
function toff(i) { const v = tkOff[i]; return v < 0 ? v + srcLenP1 : v; }
function tend(i) { const v = tkEnd[i]; return v < 0 ? v + srcLenP1 : v; }
function growTok() {
  tkCap *= 2;
  const k = new ${kArr}(tkCap); k.set(tkK); tkK = k;
  const t = new ${tArr}(tkCap); t.set(tkT); tkT = t;
  const o = new Int32Array(tkCap); o.set(tkOff); tkOff = o;
  const e2 = new Int32Array(tkCap); e2.set(tkEnd); tkEnd = e2;
  const f = new Uint8Array(tkCap); f.set(tkFl); tkFl = f;
  const d = new Uint8Array(tkCap); d.set(tkDp); tkDp = d;
  const q = new Uint16Array(tkCap); q.set(tkPd); tkPd = q;
}`;
}

// A standalone tokenizer module: columns + the lexer + `tokenize(source): Token[]`.
// The lexer reads `recovering` / `docLex` (recovery is the emitted parser's concern; here it
// is off, so every lex error throws).
export function emitTokenizerModule(spec: LexSpec, st: LexerSymtab = lexSymtab(spec), recovering = false): string {
  const names: string[] = [];
  for (const [n, k] of st.typeKind) names[k] = n;
  return [
    `const K_PUNCT = ${st.KIND_PUNCT};`,
    `const K_NAMES = ${J(names)};`,
    `const recovering = ${recovering};`,
    `const docLex = [];`,
    // The parser's demanded forms (offset -> true: a regex, false: division, or code at a tagOpen), or null:
    // the context rule alone decides (prevIsValue). Set for one tokenize call.
    `let lexForced = null;`,
    // The goal word of the parse (grammar-utils.ts goalWord), which a gated token's test reads. Set for one tokenize call.
    `let lexGoal = 0;`,
    emitTokenColumns(st),
    emitLexer(spec, st).code,
    `function tokenize(source, forced, goal) {`,
    `  lexForced = forced ?? null;`,
    `  lexGoal = goal ?? 0;`,
    `  docLex.length = 0;`,
    `  try { lexFull(source); } finally { lexForced = null; }`,
    `  const out = new Array(tokN);`,
    `  for (let i = 0; i < tokN; i++) {`,
    `    const off = tkOff[i], fl = tkFl[i];`,
    `    out[i] = { type: K_NAMES[tkK[i]] ?? '', text: source.slice(off, tkEnd[i]), offset: off, k: tkK[i], t: tkT[i],`,
    `      newlineBefore: (fl & 1) !== 0, commentBefore: (fl & 2) !== 0, multilineFlowBefore: (fl & 4) !== 0 };`,
    `  }`,
    `  return out;`,
    `}`,
  ].join('\n');
}

// The generated tokenizer, compiled in-process (new Function — needs `unsafe-eval` under a
// Content-Security-Policy; emitted parser modules never evaluate code).
// `forced` (offset -> true: a regex, false: division) replaces the regex context rule at those
// offsets: the parser's demand where it reads a slash (interpreter.ts reslash). False at a tagOpen's
// offset: it opens no element there (interpreter.ts recode).
// `recovering`: a character no token begins with is a one-character token of no kind (and an
// unterminated template ends at the end of the text) instead of an error.
// `goal`: the goal word the text is read in (none: 0, no goal).
export function compileTokenizer(spec: LexSpec, recovering = false): (source: string, forced?: ReadonlyMap<number, boolean>, goal?: number) => Token[] {
  return new Function(emitTokenizerModule(spec, lexSymtab(spec), recovering) + '\nreturn tokenize;')();
}

// The non-ASCII members of JS \s (the /u-free set), baked as a charCode test so a
// non-whitespace cc>127 (e.g. a Unicode identifier char) skips the LX_WS regex entirely. The
// regex `/\s+/y` matches at pos iff the lead char is \s, and ASCII \s is handled by the char
// loop, so `cc>127 && lxNonAsciiWs(cc)` is EXACTLY "the regex would match here" (#45 B4).
const NON_ASCII_WS_FN =
  `function lxNonAsciiWs(cc) { return cc === 0xa0 || cc === 0x1680 || (cc >= 0x2000 && cc <= 0x200a) || cc === 0x2028 || cc === 0x2029 || cc === 0x202f || cc === 0x205f || cc === 0x3000 || cc === 0xfeff; }`;
// The non-ASCII whitespace fallback, emitted at the two sites that need it (after an ASCII run,
// and as the lead char). `cont` appends the `continue` the lead-char site needs.
const nonAsciiWsConsume = (v: string, cont: boolean, indent: string): string =>
  `${indent}if (${v} > 127 && lxNonAsciiWs(${v})) { LX_WS.lastIndex = pos; const m = LX_WS.exec(source); if (m !== null) { if (/[\\n\\r\\u2028\\u2029]/.test(m[0])) pendingNl = true; pos += m[0].length;${cont ? ' continue;' : ''} } }`;

type FirstSet = { ascii: Set<number>; nonAscii: boolean } | null;

// Whether UTF-16 unit `v` is one of `set` (EOF, -1, is never tested: callers bound v first).
function unitIn(v: string, set: CSet): string {
  const rs = set.map(([a, b]): [number, number] => [Math.max(0, a), Math.min(0xffff, b)]).filter(([a, b]) => a <= b);
  if (rs.length === 1 && rs[0][0] === 0 && rs[0][1] === 0xffff) return 'true';
  return rs.length ? `(${rs.map(([a, b]) => (a === b ? `${v} === ${a}` : `(${v} >= ${a} && ${v} <= ${b})`)).join(' || ')})` : 'false';
}
// Emit the lexer for `spec` over the id spaces of `st`.
// Reads from its host: tkK… columns (emitTokenColumns), K_PUNCT, recovering, docLex, lexForced.
function emitLexer(spec: LexSpec, st: LexerSymtab): { code: string; stateful: boolean } {
  if ((spec as { markup?: unknown }).markup) throw new Error('lexer: markup mode is gone: a markup file is a root element region (elements.entry: \'root\', docs/REGIONS.md)');
  const indent = spec.indent ?? undefined;
  const newline = spec.newline ?? undefined;
  // Element regions (JSX): frames on the template-hole stack. Encoding of one frame (number):
  // low 2 bits = kind (0 template hole, 1 element hole, 2 element text frame); a hole keeps its
  // brace count in the bits above (step 4); a text frame keeps its sub-state in bits 2-3
  // (0 children text, 1 open tag, 2 close tag) and its open-element count above (step 16).
  // Without `elements` every frame is a template hole and the encoding is the plain count.
  const el = spec.elements ?? undefined;
  // a root region: the file is its children, in a frame that never pops (ElementRegion.entry)
  const root = el?.entry === 'root';
  // the root's own raw list (ElementRegion.root.rawText): with it the root frame counts open elements
  const rootRaw = root ? el!.root?.rawText ?? [] : [];
  if (root && (el!.typeParameters || spec.elementDirectives)) throw new Error('elements (root): type parameters and directives are read only in a region entered from code');
  if (el && !root && (el.closeTag === undefined || el.selfClose === undefined || el.hole === undefined)) throw new Error('elements: a region entered from code needs closeTag, selfClose and hole');
  if (el?.voidTags && el.tagName === undefined) throw new Error('elements.voidTags: needs elements.tagName (the void test reads the tag name)');
  // The root region's inert elements (LexSpec.elementInert). The root text frame then has bit 30 while the open tag being
  // lexed carries the attribute (its attributes are the inert ones, before the attribute too) and inside the inert
  // element. There the frame counts the element's own open elements, itself included, and the frame outside it waits in
  // lxInertRoot (-1: none, also in that open tag). The element
  // count of the root's own raw list stays below (bits 4 to 17).
  const inert = root ? spec.elementInert : undefined;
  // a tag token's name; an entry with \`after\` is tried only right after that literal
  const tagTokName = (e: string | { token: string; after: string; inner?: true }) => (typeof e === 'string' ? e : e.token);
  // every tagOpen in code opens an element (the grammar uses it for nothing else)
  const enterAlways = !!el && spec.elementEntry === 'always';
  if (enterAlways && el!.typeParameters) throw new Error(`elements.typeParameters: this grammar uses '${el!.tagOpen}' only to open tags, so no '${el!.tagOpen}' can begin a type-parameter list`);
  const lineSensitive = !!indent || !!newline;
  const stateful = lineSensitive;

  const out: string[] = [];
  const emit = (s = '') => out.push(s);

  const composed = new Set(spec.composed ?? []);
  const punctLiterals = [...new Set(spec.literals)].filter(l => !isKeywordLiteral(l) && !composed.has(l)).sort((a, b) => b.length - a.length);
  const punctByFirstCc = new Map<number, string[]>();
  for (const lit of punctLiterals) {
    const cc = lit.charCodeAt(0);
    if (!punctByFirstCc.has(cc)) punctByFirstCc.set(cc, []);
    punctByFirstCc.get(cc)!.push(lit);
  }
  const punctNotBefore = punctNotBeforeOf(spec, punctLiterals);

  const identTokenName = spec.tokens.find(t => t.identifier)?.name;
  const prefixedIdent = spec.tokens
    .filter(t => t.identifierPrefix)
    .map(t => ({ name: t.name, prefix: t.identifierPrefix as string }));
  const identPrefixByName = new Map<string, string>(prefixedIdent.map(t => [t.name, t.prefix]));
  const identLike = new Set<string>([identTokenName, ...prefixedIdent.map(t => t.name)].filter(Boolean) as string[]);

  const templateToken = spec.tokens.find(t => t.template);
  const tplOpen = templateToken?.template?.open ?? '';
  const tplInterpOpen = templateToken?.template?.interpOpen ?? '';
  const tplInterpClose = templateToken?.template?.interpClose ?? '';
  const tplBraceOpen = tplInterpOpen.slice(-1);

  const regexCtx = spec.tokens.find(t => t.regexContext)?.regexContext;
  const kOf = (name: string) => st.typeKind.get(name) ?? st.KIND_NAMED_FALLBACK;
  const tOf = (text: string) => (isKeywordLiteral(text) ? st.kwLitKind.get(text) : st.puLitKind.get(text)) ?? 0;
  const puT = (text: string) => st.puLitKind.get(text) ?? 0;
  let tSize = 1;
  for (const v of st.kwLitKind.values()) tSize = Math.max(tSize, v + 1);
  for (const v of st.puLitKind.values()) tSize = Math.max(tSize, v + 1);
  const kSize = st.KIND_NAMED_FALLBACK + 1;

  // ── Mode configuration (all dormant unless declared) ──
  // Region tokens: lexed only inside their element region, never by the ordinary scan (a root list's raw token included).
  const elTokenNames = new Set<string>(el ? [el.text, el.closeTag, el.selfClose, ...(el.tagTokens ?? []).map(tagTokName), ...(el.rawText ?? []).map(r => r.token), ...rootRaw.map(r => r.token), el.voidTags?.token, el.tagName, ...(inert?.only ?? [])].filter((x): x is string => !!x) : []);
  const lineTokenNames = new Set<string>(
    indent ? [indent.indentToken, indent.dedentToken, indent.newlineToken].filter(Boolean)
           : newline ? [newline.token] : [],
  );
  // The structural (non-content) token types: a push of one leaves `emittedContent` /
  // `atLineLead` untouched. A block scalar counts as structural here while still being a regular
  // scan matcher; a raw block is content, so the line after one that begins the text gets its Newline.
  const structTokenNames = new Set<string>([...lineTokenNames,
    ...(indent?.blockScalar ? [indent.blockScalar.token] : [])]);
  const flowOpen = (indent ?? newline)?.flowOpen ?? [];
  const flowClose = (indent ?? newline)?.flowClose ?? [];
  const lineComment = indent?.comment;
  const keyValueSep = indent?.keyValueSeparator ?? ':';
  const foldTokens = indent?.foldTokens ?? [];
  const plainContName = foldTokens.length ? foldTokens[foldTokens.length - 1] : null;
  const plainContDecl = plainContName ? spec.tokens.find(t => t.name === plainContName) : undefined;
  const docMarkers = indent?.blockScalar?.documentMarkers ?? [];
  const compactIndicators = indent?.compactIndicators ?? [];
  const tagScope = indent?.tagScope;
  const indentComment = indent?.comment;

  // A 0/1 byte table over the t space (literal texts) or k space (token-type names).
  const litTable = (name: string, texts: Iterable<string>) => {
    const a = new Array<number>(tSize).fill(0);
    for (const x of texts) { const t = tOf(x); if (t > 0) a[t] = 1; }
    emit(`const ${name} = Uint8Array.from([${a.join(',')}]);`);
  };
  const typeTable = (name: string, types: Iterable<string>) => {
    const a = new Array<number>(kSize).fill(0);
    for (const x of types) { const k = st.typeKind.get(x); if (k !== undefined) a[k] = 1; }
    emit(`const ${name} = Uint8Array.from([${a.join(',')}]);`);
  };
  // A punctuation token i whose text is one of `lits` (false when none is in the vocabulary).
  const punctIs = (i: string, lits: string[]) => {
    const ts = [...new Set(lits.map(puT).filter(t => t > 0))];
    return ts.length ? `(tkK[${i}] === K_PUNCT && (${ts.map(t => `tkT[${i}] === ${t}`).join(' || ')}))` : 'false';
  };
  const ccIn = (v: string, chars: string[]) => {
    const cs = [...new Set(chars.filter(c => c.length === 1).map(c => c.charCodeAt(0)))];
    return cs.length ? `(${cs.map(c => `${v} === ${c}`).join(' || ')})` : 'false';
  };

  // A regex's `^` is the start of the text (start()) without the multiline flag and the start of a
  // line (lineStart()) with it; one regex cannot hold both.
  const anchorFlags = (t: (typeof spec.tokens)[number]): string => {
    const ks = tokenPatternAnchorKinds(t.pattern);
    if (ks.has('start') && ks.has('lineStart')) throw new Error(`lexer: token ${t.name} has both a start() and a lineStart() anchor`);
    return ks.has('lineStart') ? 'ym' : 'y';
  };
  // The scan matchers, in declaration order, with their baked regexes and per-matcher facts.
  const matchers = spec.tokens
    .filter(t => t.name !== templateToken?.name && !lineTokenNames.has(t.name) && !elTokenNames.has(t.name))
    .map((t, idx) => {
      const blockPattern = tokenBlockPatternSource(t);
      const id = `${idx}_${t.name.replace(/[^A-Za-z0-9_]/g, '_')}`;
      return {
        name: t.name,
        re: `LXRE_${id}`,
        blockRe: blockPattern ? `LXRB_${id}` : null,
        pattern: tokenPatternSource(t),
        blockPattern,
        flags: anchorFlags(t),
        skip: t.flags.includes('skip'),
        isRegex: t.flags.includes('regex'),
        isString: !!t.string,
        blockOnly: !!t.blockOnly,
        first: tokenPatternFirstCharSet(t) as FirstSet,
        blockFirst: (blockPattern ? tokenBlockPatternFirstCharSet(t) : null) as FirstSet,
        k: kOf(t.name),
        identLike: identLike.has(t.name),
        loop: tokenPatternCharLoop(t),
        tokenPattern: t.pattern,
      };
    });
  type M = (typeof matchers)[number];

  emit(`// ── Emitted lexer (lexer.ts): specialized tokenize for this grammar ──`);
  for (const m of matchers) {
    emit(`const ${m.re} = new RegExp(${J(`(?:${m.pattern})`)}, ${J(m.flags)});`);
    if (m.blockRe) emit(`const ${m.blockRe} = new RegExp(${J(`(?:${m.blockPattern})`)}, ${J(m.flags)});`);
  }
  const dirs = el && spec.elementDirectives ? spec.elementDirectives : null;
  emit(`const LX_WS = /\\s+/y;`);
  emit(NON_ASCII_WS_FN);
  emit(`// window-truncation retry: a matcher failing at the WINDOW edge is not a lex`);
  emit(`// error — the caller re-materializes a larger window`);
  emit(`const LEX_RETRY = { retry: true };`);
  // a lexer error says where, as the emitted parsers' SyntaxError does (docs/TARGETS.md "Errors and tokens")
  emit(`const lexFail = (message, offset) => Object.assign(new Error(message), { offset });`);
  emit(`let lexWindowMore = false;`);
  emit(`let lexSrcBase = 0;`);
  emit(`let lexDiagBase = 0;   // docLex floor for the current window (its own emissions sit above)`);
  emit(`// ')' pops that found an empty stack, in THIS lexCore call's token indices`);
  emit(`let lexEmptyPops = [];`);
  const idc = identifierClassesOf(spec.tokens);   // the language's Unicode identifier characters
  emit(`const LX_UNI_IDENT = /${idc.start}${idc.continue}*/uy;`);
  // The extension of an identifier the ASCII pattern cut short: it begins only at a unit BEYOND
  // ASCII (an ASCII unit the pattern leaves out where it stopped, `$` in `[A-Za-z_]\w*`, is not
  // part of the token: the token's own pattern decides ASCII), then takes the whole IdentifierPart
  // run, ASCII included (`na|ïve` is one identifier), as the portable lexers' lxExt does
  // (docs/TARGETS.md).
  emit(`const LX_UNI_CONT = /(?![\\0-\\x7f])${idc.continue}+/uy;`);
  emit(`const LX_UNI_FULL = /^${idc.start}${idc.continue}*/u;`);
  emit(`const LX_DECODE_ESC = /\\\\u\\{([0-9a-fA-F]+)\\}|\\\\u([0-9a-fA-F]{4})/g;`);
  // Regex-vs-division context tables (over interned k / t ints).
  litTable(`LX_PFXV`, regexCtx?.postfixAfterValueTexts ?? []);
  litTable(`LX_EXPRKW`, regexCtx?.regexAfterTexts ?? []);
  litTable(`LX_DIVT`, regexCtx?.divisionAfterTexts ?? []);
  typeTable(`LX_DIVK`, [...(regexCtx?.divisionAfterTypes ?? []), ...spec.tokens.filter(t => t.flags.includes('regex')).map(t => t.name), '$templateTail']);
  litTable(`LX_PARENKW`, regexCtx?.regexAfterParenKeywords ?? []);
  litTable(`LX_MEMBER`, regexCtx?.memberAccessTexts ?? []);
  if (indent) typeTable(`LX_STRUCT`, structTokenNames);
  if (lineSensitive) {
    litTable(`LX_FLOWOPEN`, flowOpen);
    litTable(`LX_FLOWCLOSE`, flowClose);
  }
  if (indent) {
    typeTable(`LX_FOLD`, foldTokens);
    typeTable(`LX_FLOWSEP`, indent.flowSeparatorAfterTokens ?? []);
  }
  if (el) {
    const reEsc = (x: string) => x.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    if (el.text !== undefined) {
      const textDecl = spec.tokens.find(t => t.name === el.text);
      if (!textDecl) throw new Error(`elements.text: no token named '${el.text}'`);
      // The children text run is the text token's own pattern (a run of a character class).
      emit(`const LX_EL_TEXT = new RegExp(${J(`(?:${tokenPatternSource(textDecl)})`)}, 'y');`);
    }
    (el.tagTokens ?? []).map(tagTokName).forEach((name, i) => {
      const d = spec.tokens.find(t => t.name === name);
      if (!d) throw new Error(`elements.tagTokens: no token named '${name}'`);
      emit(`const LX_EL_TAG_${i} = new RegExp(${J(`(?:${tokenPatternSource(d)})`)}, 'y');`);
    });
    if (inert) {
      inert.tagTokens.forEach(({ token }, i) => {
        const d = spec.tokens.find(t => t.name === token);
        if (!d) throw new Error(`elements.inert: no token named '${token}'`);
        emit(`const LX_EL_INERT_${i} = new RegExp(${J(`(?:${tokenPatternSource(d)})`)}, 'y');`);
      });
      emit(`const LX_INERT_ATTR = new RegExp(${J(`^(?:${tokenPatternToRegex(inert.attributeName)})$`)});`);
    }
    if (el.rawText?.length) {
      // raw-text tag names → the raw token's kind: exact names, and ASCII-case-folded ones
      const exact: [string, number][] = [], fold: [string, number][] = [];
      for (const r of el.rawText) {
        if (!spec.tokens.some(t => t.name === r.token)) throw new Error(`elements.rawText: no token named '${r.token}'`);
        for (const tag of r.tags) (r.ignoreCase ? fold : exact).push([r.ignoreCase ? tag.toLowerCase() : tag, kOf(r.token)]);
      }
      emit(`const LX_RAW_EXACT = new Map(${J(exact)});`);
      // the raw-text names whose open tag ignores a self-close (rawText[].ignoreSelfClose)
      if (el.rawText.some(r => r.ignoreSelfClose)) emit(`const LX_RAW_NO_SELF = new Set(${J(el.rawText.filter(r => r.ignoreSelfClose).flatMap(r => r.tags.map(t => (r.ignoreCase ? t.toLowerCase() : t))))});`);
      emit(`const LX_RAW_FOLD = new Map(${J(fold)});`);
      // the NAME of a case-folded raw-text element's close tag, in any ASCII case (tested right
      // after each \`tagOpen closeMarker\`: the search reads up to the close tag, not the rest)
      emit(`const LX_RAW_FOLD_END = new Map([${fold.map(([tag]) => `[${J(tag)}, new RegExp(${J(reEsc(tag))}, 'iy')]`).join(', ')}]);`);
      if (el.rawText.some(r => r.unlessBodyStarts !== undefined)) {
        // per raw-text name (exact, or case-folded): the body-start pattern under which its body is
        // ordinary children, not raw
        const un = (fold: boolean) => el.rawText!.filter(r => !!r.ignoreCase === fold && r.unlessBodyStarts !== undefined)
          .flatMap(r => r.tags.map(tag => `[${J(fold ? tag.toLowerCase() : tag)}, new RegExp(${J(`(?:${tokenPatternSource({ pattern: r.unlessBodyStarts! })})`)}, 'y')]`)).join(', ');
        emit(`const LX_RAW_UNLESS_EXACT = new Map([${un(false)}]);`);
        emit(`const LX_RAW_UNLESS_FOLD = new Map([${un(true)}]);`);
      }
    }
    if (rootRaw.length) {
      // the root's own raw list (ElementRegion.root.rawText): [tags or '*', the raw kind, whether
      // its attribute condition applies], in order: the first entry holding the name decides
      emit(`const LX_ROOT_RAW = ${J(rootRaw.map(r => [r.tags, kOf(r.token), r.unlessAttribute ? 1 : 0]))};`);
      const ua = rootRaw.find(r => r.unlessAttribute)?.unlessAttribute;
      if (ua) emit(`const LX_ROOT_ATTR = ${J(ua.name)}, LX_ROOT_VALUES = new Set(${J(attributeValueTexts(el, ua.values))}), LX_ROOT_NULL = ${ua.values.includes(null)};`);
    }
    if (el.tagName !== undefined) {
      // the tag-name position's one token: its own pattern, tried there alone
      const d = spec.tokens.find(t => t.name === el.tagName);
      if (!d) throw new Error(`elements.tagName: no token named '${el.tagName}'`);
      emit(`const LX_EL_NAME = new RegExp(${J(`(?:${tokenPatternSource(d)})`)}, 'y');`);
    }
    if (el.voidTags) emit(`const LX_EL_VOID = new Set(${J(el.voidTags.tags.map(t => (el.voidTags!.ignoreCase ? t.toLowerCase() : t)))});`);
    if (el.tagStart !== undefined) {
      // a tagOpen opens a tag only when the unit after it is one of the tag-start class
      if (!oneChar(el.tagStart)) throw new Error('elements.tagStart: must be a one-unit class');
      emit(`function lxTagStart(s, p) { if (p >= s.length) return false; const c = s.charCodeAt(p); return ${unitIn('c', patternInfo(el.tagStart).first)}; }`);
    }
    const dd = spec.elementDirectives;
    if (dd) {
      // the derived directives (grammar-analysis.ts directivesOf): [literal, 1 = a word literal /
      // 2 = a code block opener / 0, the required literal sequences ([literal, word])]
      const idc = patternInfo(spec.tokens.find(t => t.identifier)?.pattern ?? '').chars;
      const word = (l: string) => { const u = l.charCodeAt(l.length - 1); return idc.some(([a, b]) => u >= a && u <= b) ? 1 : 0; };
      const row = (d: { lit: string; nexts: string[][] }, block = false) => [d.lit, block ? 2 : word(d.lit), d.nexts.map(n => n.map(l => [l, word(l)]))];
      emit(`const LX_DIR_OPEN = ${J([...dd.openers.map(d => row(d)), ...dd.blocks.map(b => row({ lit: b, nexts: [[]] }, true))])};`);
      emit(`const LX_DIR_CONT = ${J(dd.continuations.map(d => row(d)))};`);
      emit(`function lxIdCont(c) { return ${unitIn('c', idc)}; }`);
    }
    const tp = el.typeParameters;
    if (tp?.signature) {
      const re = (p: TokenPattern) => `new RegExp(${J(`(?:${tokenPatternSource({ pattern: p })})`)}, 'y')`, sg = tp.signature;
      emit(`const LX_SIG = new RegExp(${J(signatureStart(spec.tokens, sg))}, 'y'), LX_TRIVIA = ${re(triviaPattern(spec.tokens))}, LX_SIG_SURE = ${re(sg.certain)}, LX_SIG_UNCLOSED = ${re(sg.unclosed)};`);
    }
    if (tp?.head) emit(`const LX_TP_HEAD = new RegExp(${J(`(?:${tokenPatternSource({ pattern: tp.head })})`)}, 'y');`);
  }
  if (indent?.blockScalar) {
    // Block-scalar header signature: introducer + indicators + optional ` #` comment to EOL.
    emit(`const LX_BS_SIG = /[|>](?:[1-9][+-]?|[+-][1-9]?|[+-]|)[ \\t]*(?:(?<=[ \\t])#[^\\n]*)?(?:\\r?\\n|$)/y;`);
    emit(`const LX_BS_IND = /[+-]?([1-9])/y;`);
  }
  if (indent?.rawBlock) {
    emit(`const LX_RB_SIG = new RegExp(${J(indent.rawBlock.signature ?? ':(?:[A-Za-z][A-Za-z0-9-]*)?[ \\t]*(?:\\r?\\n|$)')}, 'y');`);
  }
  if (tagScope) {
    emit(`const LX_TAG_BUILTINS = new Set(${J(tagScope.builtinHandles)});`);
    // The handle a tag begins with (group 1); in a directive, the lead matched on its own (the
    // lookahead and its back-reference: no backing up into it) and then the handle (group 2).
    const handleSrc = tokenPatternSource({ pattern: tagScope.handle });
    emit(`const LX_TAG_HANDLE = new RegExp(${J(`^(${handleSrc})`)});`);
    emit(`const LX_TAG_DIRECTIVE = new RegExp(${J(`(?=(${tokenPatternSource({ pattern: tagScope.directiveLead })}))\\1(${handleSrc})`)});`);
  }
  if (indent && plainContDecl) emit(`const LX_PLAIN_FLOW = new RegExp(${J(`^(?:${tokenPatternSource(plainContDecl)})`)});`);

  const kwFirstCcs = new Set([...st.kwLitKind.keys()].map(k => k.charCodeAt(0)));
  // An identifier the ASCII pattern cut short goes on in the same match, before another token or literal is asked at that
  // place. Not in a root region: its scan runs in tags, whose own tokens take what is beyond ASCII first (parser-ir.ts
  // elementPlanOf); there the shared tail extends a name only where nothing matched.
  const extendsAtOnce = (m: { identLike: boolean }): boolean => m.identLike && !root;
  if (identLike.size > 0 && !root) emit(`function lxNameEnd(source, e) { if (!(source.charCodeAt(e) > 127)) return e; LX_UNI_CONT.lastIndex = e; return LX_UNI_CONT.test(source) ? LX_UNI_CONT.lastIndex : e; }`);
  const canBeKw = (first: FirstSet) => !first || [...first.ascii].some(cc => kwFirstCcs.has(cc));   // keywords are ASCII-initial
  const kIdent = identTokenName ? kOf(identTokenName) : 0;
  const tRParen = tOf(')');
  emit(``);
  // ── Baked keyword recognizer over a SOURCE SPAN: t-intern with no slice and no hash.
  // Length window → first-charCode switch → per-keyword compare chains (shortest first);
  // returns exactly what LIT_KW.get(source.slice(a, b)) ?? 0 would.
  emit(`function lexKwT(source, a, b) {`);
  const kwEntries = [...st.kwLitKind.entries()];
  if (kwEntries.length === 0) {
    emit(`  return 0;`);
  } else {
    const minKw = Math.min(...kwEntries.map(([k]) => k.length));
    const maxKw = Math.max(...kwEntries.map(([k]) => k.length));
    emit(`  const n = b - a;`);
    emit(`  if (n < ${minKw} || n > ${maxKw}) return 0;`);
    emit(`  switch (source.charCodeAt(a)) {`);
    const byC0 = new Map<number, Array<[string, number]>>();
    for (const e of kwEntries) {
      const c0 = e[0].charCodeAt(0);
      if (!byC0.has(c0)) byC0.set(c0, []);
      byC0.get(c0)!.push(e);
    }
    for (const [c0, entries] of [...byC0.entries()].sort((a, b) => a[0] - b[0])) {
      emit(`    case ${c0}:`);
      for (const [text, t] of entries.sort((a, b) => a[0].length - b[0].length)) {
        const conds = [`n === ${text.length}`];
        for (let i = 1; i < text.length; i++) conds.push(`source.charCodeAt(a + ${i}) === ${text.charCodeAt(i)}`);
        emit(`      if (${conds.join(' && ')}) return ${t};`);
      }
      emit(`      return 0;`);
    }
    emit(`    default: return 0;`);
    emit(`  }`);
  }
  emit(`}`);
  // identTextValid: an identifier's `\u` escapes must decode to a well-formed IdentifierName.
  emit(`function lexIdentValid(text, prefixLen) {`);
  emit(`  const body = prefixLen > 0 ? text.slice(prefixLen) : text;`);
  emit(`  if (!body.includes('\\\\')) return true;`);
  emit(`  let bad = false;`);
  emit(`  const decoded = body.replace(LX_DECODE_ESC, (_m, braced, fixed) => {`);
  emit(`    const cp = parseInt(braced ?? fixed, 16);`);
  emit(`    if (cp > 0x10FFFF) { bad = true; return ''; }`);
  emit(`    return String.fromCodePoint(cp);`);
  emit(`  });`);
  emit(`  if (bad) return false;`);
  emit(`  const m = decoded.match(LX_UNI_FULL);`);
  emit(`  return m !== null && m[0].length === decoded.length;`);
  emit(`}`);
  if (templateToken) {
    // A backslash takes the next unit, whatever follows it: whether the escape is well formed is
    // the parser's question (a `cooked` template reference), never the lexer's.
    emit(`function lexTplSpan(source, pos) {`);
    emit(`  const tplFrom = pos;`);
    emit(`  while (pos < source.length) {`);
    emit(`    if (${startsWithExpr('source', 'pos', tplInterpOpen)}) return { endsWithInterp: true, end: pos + ${tplInterpOpen.length} };`);
    emit(`    if (source.charCodeAt(pos) === 92) {`);
    emit(`      pos += 2;`);
    emit(`      continue;`);
    emit(`    }`);
    emit(`    if (${startsWithExpr('source', 'pos', tplOpen)}) return { endsWithInterp: false, end: pos + ${tplOpen.length} };`);
    emit(`    pos++;`);
    emit(`  }`);
    emit(`  if (lexWindowMore) throw LEX_RETRY;`);
    emit(`  if (recovering) {`);
    emit(`    docLex.push({ offset: tplFrom + lexSrcBase, end: source.length + lexSrcBase, kind: 2, ch: '' });`);
    emit(`    return { endsWithInterp: false, end: source.length };`);
    emit(`  }`);
    // At the end of the input, where the closer is missing (pos may be one past it: an escape's
    // backslash as the last character skipped two units).
    emit(`  throw lexFail('Unterminated template literal at offset ' + source.length, source.length);`);
    emit(`}`);
  }
  if (indent) emitIndentHelpers(emit, indent, keyValueSep, compactIndicators, docMarkers);
  emit(``);
  emit(`function lexFull(source) {`);
  emit(`  tokN = 0;`);
  emit(`  srcLenP1 = source.length + 1;`);
  emit(`  negFrom = 0x7fffffff;`);
  emit(`  lexCore(source, 0, -1, 0, -1, 0, 0);`);
  emit(`  return tokN;`);
  emit(`}`);
  emit(`// The lexer core, parameterized for WINDOWED re-lexing: start at startPos with`);
  emit(`// the previous token's (k, t) as the regex-context seed (-1 = none / file start)`);
  emit(`// and EMPTY template/paren stacks (the caller restarts only at depth-0 safe`);
  emit(`// points). In window mode (wndPtr0 >= 0) the OLD stream sits in the alt buffers;`);
  emit(`// after each token pushed at/past wndMinOff, resync fires when it aligns with an`);
  emit(`// old token (same k/t, offsets shifted by wndDelta, both depth records 0) while`);
  emit(`// the window's own stacks are empty — returns that OLD index (the duplicate push`);
  emit(`// is retracted), or -1 when lexing ran to EOF.`);
  emit(`function lexCore(source, startPos, pvK, pvT, wndPtr0, wndMinOff, wndDelta, wndCs, initParens, srcBase, hasMore) {`);
  emit(`  if (srcBase === undefined) srcBase = 0;`);
  emit(`  lexWindowMore = hasMore === true;`);
  emit(`  lexSrcBase = srcBase;`);
  emit(`  const n = source.length;`);
  emit(`  let pos = startPos;`);
  emit(`  let pendingNl = false;`);
  emit(`  let extraFl = 0;`);
  emit(`  let lastBangWasPostfix = false;`);
  emit(`  let lastCloseWasParenHead = false;`);
  emit(`  const templateStack = [];`);
  emit(`  const parenHeadStack = initParens !== undefined && initParens !== null ? initParens : [];`);
  emit(`  lexEmptyPops.length = 0;`);
  if (lineSensitive) emit(`  let flowDepth = 0;               // >0 inside flow delimiters: line structure suspended`);
  if (indent) {
    emit(`  // line-boundary state: a comment was skipped / the outermost flow spanned >1 line /`);
    emit(`  // a multi-line flow just closed (stamped on the next token as flag bits 2 / 4)`);
    emit(`  let pendingComment = false;`);
    emit(`  let pendingMultilineFlow = false;`);
    emit(`  let flowSawNewline = false;`);
    emit(`  let lineStart = true;            // at a block-context line boundary (file start counts)`);
    emit(`  let emittedContent = false;      // a content token was emitted (suppresses a leading NEWLINE)`);
    emit(`  let atLineLead = false;          // the next content token is the first of its line`);
  }
  if (indent) {
    emit(`  let currentLineCol = 0;          // leading-space column of the current logical line`);
    emit(`  const explicitKeyCols = [];      // columns of the line-lead \`?\`s awaiting their \`:\` value half, the innermost last`);
    emit(`  const indentStack = [0];`);
    emit(`  let nodeParent = -1;             // the column of the node that holds the one begun last: its further lines are indented more (-1: none)`);
    if (plainContName) emit(`  let foldOpen = false;            // the last token is a further line of a plain scalar`);
    emit(`  let flowValueIndent = -1;        // §7.4: a value/item-position flow's enclosing block column`);
  }
  if (tagScope) {
    emit(`  const declaredHandles = new Set(LX_TAG_BUILTINS);`);
    emit(`  let pendingHandles = new Set();`);
  }
  if (el) {
    emit(`  let tagAngle = 0;               // type-argument depth inside the current tag (\`<List<string>>\`)`);
    if (inert) emit(`  let lxInertRoot = -1;`);
    if (el.rawText?.length || rootRaw.length || inert) emit(`  let lxTagAt = [];     // per element frame: the index of its current tag's tagOpen token`);
    if (el.tagName !== undefined) emit(`  let lxNameAt = -1;    // the index the tag's name takes (the tag-name position), or -1`);
    // the root region's frame: the file is its children; it never pops
    if (root) emit(`  templateStack.push(2);`);
  }
  // ── push ──
  emit(`  function tkPush(k, t, off, end) {`);
  if (el?.tagName !== undefined) {
    // the token at a tag's name position: a further closeMarker keeps the position (\`<//a>\`);
    // in an open tag a void name is of the void type
    emit(`    if (lxNameAt === tokN) {`);
    emit(`      lxNameAt = -1;`);
    emit(`      if (k === K_PUNCT && t === ${puT(el.closeMarker)}) lxNameAt = tokN + 1;`);
    if (el.voidTags) emit(`      else if (k === ${kOf(el.tagName)} && ((templateStack[templateStack.length - 1] >> 2) & 3) === 1 && LX_EL_VOID.has(${el.voidTags.ignoreCase ? 'source.slice(off, end).toLowerCase()' : 'source.slice(off, end)'})) k = ${kOf(el.voidTags.token)};`);
    emit(`    }`);
  }
  if (tagScope) emit(`    const rawOff = off, rawEnd = end;`);
  emit(`    off += srcBase; end += srcBase;`);
  emit(`    if (tokN === tkCap) growTok();`);
  emit(`    tkK[tokN] = k; tkT[tokN] = t; tkOff[tokN] = off; tkEnd[tokN] = end;`);
  if (indent) {
    emit(`    tkFl[tokN] = (pendingNl ? 1 : 0) | (pendingComment ? 2 : 0) | (pendingMultilineFlow ? 4 : 0) | extraFl;`);
    emit(`    pendingComment = false; pendingMultilineFlow = false;`);
  } else {
    emit(`    tkFl[tokN] = (pendingNl ? 1 : 0) | extraFl;`);
  }
  emit(`    extraFl = 0;`);
  if (el) {
    // the frame depth saturates (only a zero record is read: restart / resync points)
    emit(`    tkDp[tokN] = templateStack.length > 255 ? 255 : templateStack.length;`);
  } else {
    // the frame depth saturates: the record is a byte and only a zero is read (restart / resync
    // points), so a wrap at 256 nested holes would make a token inside them an anchor
    emit(`    tkDp[tokN] = templateStack.length > 255 ? 255 : templateStack.length;`);
  }
  emit(`    tkPd[tokN] = parenHeadStack.length;`);
  emit(`    pendingNl = false;`);
  emit(`    pvK = k; pvT = t;`);
  emit(`    tokN++;`);
  if (lineSensitive) {
    if (indent) emit(`    if (LX_STRUCT[k] === 0) { emittedContent = true; atLineLead = false; }`);
    emit(`    if (k === K_PUNCT) {`);
    emit(`      if (LX_FLOWOPEN[t] !== 0) {`);
    if (indent) {
      // Entering the OUTERMOST flow right after a `:` / `-` block indicator arms the §7.4
      // indent rule with the enclosing block column.
      emit(`        if (flowDepth === 0) {`);
      emit(`          flowValueIndent = tokN >= 2 && ${punctIs('tokN - 2', [keyValueSep, '-'])} ? indentStack[indentStack.length - 1] : -1;`);
      emit(`          flowSawNewline = false;`);
      emit(`        }`);
    }
    emit(`        flowDepth++;`);
    emit(`      } else if (LX_FLOWCLOSE[t] !== 0) {`);
    emit(`        flowDepth = flowDepth > 0 ? flowDepth - 1 : 0;`);
    if (indent) {
      emit(`        if (flowDepth === 0) {`);
      emit(`          flowValueIndent = -1;`);
      emit(`          if (flowSawNewline) pendingMultilineFlow = true;`);
      emit(`          flowSawNewline = false;`);
      emit(`        }`);
    }
    emit(`      }`);
    emit(`    }`);
  }
  if (tagScope) {
    // Tag-handle per-document membership: a directive stages its handle, `---` activates the
    // staged prologue, `...` resets to the builtins; a tag's named handle must be declared.
    const ks = (names: string[]) => { const v = names.map(n => st.typeKind.get(n)).filter((k): k is number => k !== undefined); return v.length ? v.map(k => `k === ${k}`).join(' || ') : 'false'; };
    emit(`    if (${ks(tagScope.directiveTokens)}) {`);
    emit(`      const m = LX_TAG_DIRECTIVE.exec(source.slice(rawOff, rawEnd));`);
    emit(`      if (m && m[2]) pendingHandles.add(m[2]);`);
    emit(`    } else if (${ks(tagScope.activateTokens)}) {`);
    emit(`      declaredHandles.clear();`);
    emit(`      for (const h of LX_TAG_BUILTINS) declaredHandles.add(h);`);
    emit(`      for (const h of pendingHandles) declaredHandles.add(h);`);
    emit(`      pendingHandles = new Set();`);
    emit(`    } else if (${ks(tagScope.resetTokens)}) {`);
    emit(`      declaredHandles.clear();`);
    emit(`      for (const h of LX_TAG_BUILTINS) declaredHandles.add(h);`);
    emit(`      pendingHandles = new Set();`);
    emit(`    } else if (${ks([tagScope.tagToken])}) {`);
    emit(`      const m = LX_TAG_HANDLE.exec(source.slice(rawOff, rawEnd));`);
    emit(`      const handle = m ? m[1] : null;`);
    emit(`      if (handle && !LX_TAG_BUILTINS.has(handle) && !declaredHandles.has(handle)) {`);
    emit(`        throw lexFail("Undeclared tag handle '" + handle + "' at offset " + off, off);`);
    emit(`      }`);
    emit(`    }`);
  }
  emit(`  }`);
  emit(`  // prevIsValue, baked: postfix-ambiguous op → its recorded position; an expression-`);
  emit(`  // head keyword or a control-head ')' is NOT a value; else division-prev type/text.`);
  emit(`  function prevIsValue() {`);
  if (el) {
    // inside a tag nothing is a regex; the token that ends an element entered from code is a value
    emit(`    if (templateStack.length > 0 && (templateStack[templateStack.length - 1] & 3) === 2 && (templateStack[templateStack.length - 1] & 12) !== 0${dirs ? ' && (templateStack[templateStack.length - 1] & 12) !== 12' : ''}) return true;`);
    emit(`    if (tokN > 0 && (tkFl[tokN - 1] & 16) !== 0) return true;`);
  }
  emit(`    const k = tokN > 0 ? tkK[tokN - 1] : pvK;`);
  emit(`    if (k < 0) return false;`);
  emit(`    const t = tokN > 0 ? tkT[tokN - 1] : pvT;`);
  emit(`    if (LX_PFXV[t] !== 0) return lastBangWasPostfix;`);
  // an expression-head keyword heads an expression, except as a member name (`a.new / 2`)
  emit(`    if (k === ${kIdent} && LX_EXPRKW[t] !== 0 && !(tokN >= 2 && LX_MEMBER[tkT[tokN - 2]] !== 0)) return false;`);
  emit(`    if (t === ${tRParen} && lastCloseWasParenHead) return false;`);
  emit(`    return LX_DIVK[k] !== 0 || LX_DIVT[t] !== 0;`);
  emit(`  }`);
  if (el && !enterAlways) {
    // where an operand may start: not after a value, nor after a member accessor (`.`, `?.`:
    // regexContext.memberAccessTexts), which a name follows (`a?.<T>(x)` opens no element)
    emit(`  function lxOperandStarts() {`);
    emit(`    if (prevIsValue()) return false;`);
    emit(`    const k = tokN > 0 ? tkK[tokN - 1] : pvK;`);
    emit(`    return k < 0 || LX_MEMBER[tokN > 0 ? tkT[tokN - 1] : pvT] === 0;`);
    emit(`  }`);
  }
  // the children's text tokens (ElementRegion.textTokens): each is an ordinary scan matcher, tried
  // first in the children; `after` bounds where it may stop a run
  const textTokens: TextTokenPlan[] = (el?.textTokens ?? []).map(({ token, after }) => {
    if (el!.text === undefined) throw new Error('elements.textTokens: needs a text token (elements.text)');
    const m = matchers.find(x => x.name === token);
    if (!m) throw new Error(`elements.textTokens: no scanned token named '${token}'`);
    if (after !== undefined && !oneChar(after)) throw new Error(`elements.textTokens: '${token}'.after must be a one-unit class`);
    return { name: token, re: m.re, k: m.k, skip: m.skip, pattern: m.tokenPattern, first: patternInfo(m.tokenPattern).first, after: after === undefined ? null : patternInfo(after).first };
  });
  const dirCtx = dirs ? {
    // the identifier's units: a word literal must not run on into one (\`@iffy\`)
    idCont: patternInfo(spec.tokens.find(t => t.identifier)?.pattern ?? '').chars,
    skips: matchers.filter(m => m.skip).map(m => ({ re: m.re, first: patternInfo(m.tokenPattern).first })),
  } : null;
  if (el) emitElementHelpers(emit, el, enterAlways, { kOf, puT, startsWithExpr, J, punctIs, textTokens, dirs, dirCtx, inert, doubled: composed.has(el.tagOpen + el.tagOpen) });
  const CONT = `continue;`;
  // In a template's hole the indentation is suspended: a line break is white space there and no block construct begins.
  const inHole = !indent || !templateToken ? '' : el ? 'templateStack.length > 0 && (templateStack[templateStack.length - 1] & 3) === 0' : 'templateStack.length > 0';
  const notInHole = inHole && ` && !(${inHole})`;
  emit(`  while (pos < n) {`);
  emit(`    const cc = source.charCodeAt(pos);`);
  if (el) emitElementFrame(emit, el, { kOf, puT, tOf, startsWithExpr, punctIs, textTokens, dirs, inert, tokens: spec.tokens,
    textStopInRun: !!spec.elementTextStopInRun,
    // a tag token whose first units hold a keyword's carries the keyword's literal id, as the
    // ordinary scan's tokens do (an unquoted attribute value \`true\`)
    tagOpenInTag: !!spec.elementTagOpenInTag, tagBlank: spec.elementTagBlank ?? null, tagKw: (el.tagTokens ?? []).map(e => { const f = patternInfo(spec.tokens.find(t => t.name === tagTokName(e))!.pattern).first; return [...kwFirstCcs].some(cc => f.some(([a, b]) => cc >= a && cc <= b)); }) });
  if (indent) emitLineStart(emit, indent, lineComment, kOf, plainContName);
  // ── whitespace ──
  if (lineSensitive) {
    emit(`    // inline spaces/tabs are skipped; a newline is a block-context line boundary (flow: insignificant)`);
    emit(`    if (cc === 32 || cc === 9) {`);
    if (indent) {
      // A TAB between a block indicator and the nested block-structural node it introduces is
      // the nested node's indentation (§6.1).
      const indicatorLits = [...compactIndicators, keyValueSep];
      emit(`      if (flowDepth === 0${notInHole} && tokN > 0 && ${punctIs('tokN - 1', indicatorLits)}) {`);
      emit(`        let q = pos; while (q < n && (source.charCodeAt(q) === 32 || source.charCodeAt(q) === 9)) q++;`);
      emit(`        if (source.slice(pos, q).includes('\\t') && lxStartsBlock(source, q, tkT[tokN - 1] !== ${puT(keyValueSep)})) {`);
      emit(`          throw lexFail('Tab character used in indentation at offset ' + pos, pos);`);
      emit(`        }`);
      emit(`      }`);
    }
    emit(`      pos++; continue;`);
    emit(`    }`);
    emit(`    if (cc === 10 || cc === 13) {`);
    if (!indent) {
      emit(`      const s = pos;`);
      emit(`      pos++; if (cc === 13 && source.charCodeAt(pos) === 10) pos++;`);
      emit(`      if (flowDepth === 0) tkPush(${kOf(newline!.token)}, 0, s, pos);`);
      emit(`      pendingNl = true;`);
      emit(`      continue;`);
      emit(`    }`);
    } else {
      emit(`      pos++; if (cc === 13 && source.charCodeAt(pos) === 10) pos++;`);
      if (inHole) emit(`      if (${inHole}) continue;`);
      emit(`      if (flowDepth === 0) lineStart = true;`);
      emit(`      else {`);
      emit(`        flowSawNewline = true;`);
      emit(`        // §7.4: inside a value/item-position flow a CONTENT line must be indented more`);
      emit(`        // than the enclosing block column (blank / comment / closer lines exempt)`);
      emit(`        if (flowValueIndent >= 0) {`);
      emit(`          let col = 0; while (source.charCodeAt(pos + col) === 32) col++;`);
      emit(`          let q = pos + col; while (source.charCodeAt(q) === 32 || source.charCodeAt(q) === 9) q++;`);
      emit(`          const fc = source.charCodeAt(q);`);
      emit(`          const blank = q >= n || fc === 10 || fc === 13;`);
      emit(`          const isComment = ${indentComment !== undefined ? startsWithExpr('source', 'q', indentComment) : 'false'};`);
      emit(`          const isClose = q < n && ${ccIn('fc', flowClose)};`);
      emit(`          if (!blank && !isComment && !isClose && col <= flowValueIndent) {`);
      emit(`            throw lexFail('Flow collection line is not sufficiently indented at offset ' + q, q);`);
      emit(`          }`);
      emit(`        }`);
      emit(`      }`);
      emit(`      continue;`);
      emit(`    }`);
    }
  } else if (spec.whitespace !== 'token') {
    emit(`    // whitespace: ASCII \\s run by char loop; a non-ASCII candidate falls back to the regex`);
    emit(`    if (cc === 32 || (cc >= 9 && cc <= 13)) {`);
    emit(`      let wc = cc;`);
    emit(`      do {`);
    emit(`        if (wc === 10 || wc === 13) pendingNl = true;`);   // JS line terminators LF/CR (LS/PS via the \\s regex below)
    emit(`        pos++;`);
    emit(`        wc = source.charCodeAt(pos);`);
    emit(`      } while (wc === 32 || (wc >= 9 && wc <= 13));`);
    emit(`${nonAsciiWsConsume('wc', false, '      ')}`);
    emit(`      continue;`);
    emit(`    }`);
    emit(`${nonAsciiWsConsume('cc', true, '    ')}`);
  }
  if (indent?.blockScalar) emitBlockScalar(emit, indent, kOf(indent.blockScalar.token), notInHole);
  if (indent?.rawBlock) emitRawBlock(emit, indent, kOf(indent.rawBlock.token), notInHole);
  if (el?.hole) {
    // an element hole: its closer at brace count 0 ends it (the token is pushed inside the frame)
    emit(`    if (templateStack.length > 0 && (templateStack[templateStack.length - 1] & 3) === 1) {`);
    emit(`      const fv = templateStack[templateStack.length - 1];`);
    emit(`      if (${startsWithExpr('source', 'pos', el.hole.close, 'cc')}) {`);
    emit(`        if (fv === 1) {`);
    emit(`          tkPush(K_PUNCT, ${tOf(el.hole.close)}, pos, pos + ${el.hole.close.length});`);
    emit(`          pos += ${el.hole.close.length};`);
    emit(`          templateStack.pop();`);
    emit(`          continue;`);
    emit(`        }`);
    emit(`        templateStack[templateStack.length - 1] = fv - 4;`);
    emit(`      } else if (${startsWithExpr('source', 'pos', el.hole.open, 'cc')}) {`);
    emit(`        templateStack[templateStack.length - 1] = fv + 4;`);
    emit(`      }`);
    emit(`    }`);
  }
  if (templateToken) {
    const tplCloseT = kwFirstCcs.has(tplInterpClose.charCodeAt(0)) ? 'lexKwT(source, startPos, r.end)' : '0';
    const tplOpenT = kwFirstCcs.has(tplOpen.charCodeAt(0)) ? 'lexKwT(source, startPos, r.end)' : '0';
    emit(el ? `    if (templateStack.length > 0 && (templateStack[templateStack.length - 1] & 3) === 0) {` : `    if (templateStack.length > 0) {`);
    emit(`      if (${startsWithExpr('source', 'pos', tplInterpClose, 'cc')}) {`);
    emit(`        const depth = templateStack[templateStack.length - 1];`);
    emit(`        if (depth === 0) {`);
    // A token that opens or continues a hole is recorded INSIDE its frame (the frame is on the
    // stack at its push); only the tail, which closes it, is recorded outside. A window
    // re-lex restarts and resyncs at depth-0 tokens only, so it never starts inside a hole.
    emit(`          const startPos = pos;`);
    emit(`          const r = lexTplSpan(source, pos + ${tplInterpClose.length});`);
    emit(`          if (r.endsWithInterp) {`);
    emit(`            tkPush(${kOf('$templateMiddle')}, ${tplCloseT}, startPos, r.end);`);
    emit(`          } else {`);
    emit(`            templateStack.pop();`);
    emit(`            tkPush(${kOf('$templateTail')}, ${tplCloseT}, startPos, r.end);`);
    emit(`          }`);
    emit(`          pos = r.end;`);
    emit(`          continue;`);
    emit(`        }`);
    emit(el ? `        templateStack[templateStack.length - 1] = depth - 4;` : `        templateStack[templateStack.length - 1] = depth - 1;`);
    emit(`      } else if (cc === ${tplBraceOpen.charCodeAt(0)}) {`);
    emit(el ? `        templateStack[templateStack.length - 1] += 4;` : `        templateStack[templateStack.length - 1]++;`);
    emit(`      }`);
    emit(`    }`);
    emit(`    if (${startsWithExpr('source', 'pos', tplOpen, 'cc')}) {`);
    emit(`      const startPos = pos;`);
    emit(`      const r = lexTplSpan(source, pos + ${tplOpen.length});`);
    emit(`      if (r.endsWithInterp) {`);
    emit(`        templateStack.push(0);`);
    emit(`        tkPush(${kOf('$templateHead')}, ${tplOpenT}, startPos, r.end);`);
    emit(`      } else {`);
    emit(`        tkPush(${kOf(templateToken.name)}, ${tplOpenT}, startPos, r.end);`);
    emit(`      }`);
    emit(`      pos = r.end;`);
    emit(`      continue;`);
    emit(`    }`);
  }
  if (indent && (indent.flowSeparatorAfterTokens ?? []).length) {
    emit(`    // flow \`key: value\` separator glued to a quoted key or a flow close`);
    emit(`    if (flowDepth > 0 && tokN > 0 && ${startsWithExpr('source', 'pos', keyValueSep, 'cc')}`);
    emit(`        && (LX_FLOWSEP[tkK[tokN - 1]] !== 0 || (tkK[tokN - 1] === K_PUNCT && LX_FLOWCLOSE[tkT[tokN - 1]] !== 0))) {`);
    emit(`      tkPush(K_PUNCT, ${puT(keyValueSep)}, pos, pos + ${keyValueSep.length});`);
    emit(`      pos += ${keyValueSep.length};`);
    emit(`      nodeParent = indentStack[indentStack.length - 1];`);
    emit(`      continue;`);
    emit(`    }`);
  }

  // ── The per-charCode dispatch switch: matcher candidates (declaration order) then
  // the punct compare-chain, identical action lists clustered into one case group. ──
  // A matcher's variant at a cc: in block context (flowDepth 0) its block regex when it has one;
  // in flow its plain regex unless block-only. A grammar without line structure is always at
  // flowDepth 0.
  const admitsF = (f: FirstSet, cc: number) => !f || (cc > 127 ? f.nonAscii : f.ascii.has(cc));
  const variantAt = (m: M, cc: number, inFlow: boolean): 'R' | 'B' | null => {
    if (!inFlow) return m.blockRe ? (admitsF(m.blockFirst, cc) ? 'B' : null) : (admitsF(m.first, cc) ? 'R' : null);
    return m.blockOnly ? null : (admitsF(m.first, cc) ? 'R' : null);
  };
  type Act = { m: M; v0: 'R' | 'B' | null; v1: 'R' | 'B' | null };
  // a text token that is not a skip token is a children item: lexed only in the children
  const childrenOnly = new Set(textTokens.filter(t => !t.skip).map(t => t.name));
  const actsAt = (cc: number): Act[] => matchers
    .filter(m => !childrenOnly.has(m.name))
    .map(m => ({ m, v0: variantAt(m, cc, false), v1: lineSensitive ? variantAt(m, cc, true) : variantAt(m, cc, false) }))
    .filter(a => a.v0 !== null || a.v1 !== null);
  const needsLabel = !!indentComment;
  const fastOk = (cc: number, acts: Act[]) => {
    if (acts.length === 0) return false;
    const a = acts[0], m = a.m;
    return a.v0 === 'R' && a.v1 === 'R' && m.loop !== null && !m.skip && !m.isRegex && m.loop.first.includes(cc)
      && !(m.isString && indent?.blockScalar) && !(indentComment && cc === indentComment.charCodeAt(0));
  };
  const caseCcs = new Set<number>();
  for (let cc = 0; cc < 128; cc++) caseCcs.add(cc);
  for (const cc of punctByFirstCc.keys()) caseCcs.add(cc);
  const groups = new Map<string, { ccs: number[]; acts: Act[]; ps: string[]; fast: boolean }>();
  for (const cc of [...caseCcs].sort((a, b) => a - b)) {
    const acts = actsAt(cc);
    const ps = punctByFirstCc.get(cc) ?? [];
    if (acts.length === 0 && ps.length === 0) continue;
    const fast = fastOk(cc, acts);
    const sig = acts.map(a => `${a.m.name}:${a.v0}:${a.v1}`).join(',') + '|' + ps.join('\u0000') + (fast ? '|F' : '');
    if (!groups.has(sig)) groups.set(sig, { ccs: [], acts, ps, fast });
    groups.get(sig)!.ccs.push(cc);
  }

  const emitMatcherTry = (m: M, re: string, ind: string) => {
    emit(`${ind}${re}.lastIndex = pos;`);
    emit(`${ind}{ const m = ${re}.exec(source);`);
    emit(`${ind}  if (m !== null) {`);
    const i2 = ind + '    ';
    if (m.isString && indent?.blockScalar) {
      emit(`${i2}if (m[0].includes('\\n')) {`);
      // A col-0 document marker inside a multi-line quoted scalar is a document boundary:
      // truncate the match just before that line.
      emit(`${i2}  let cut = -1;`);
      emit(`${i2}  for (let k = 0; k < m[0].length; k++) if (m[0].charCodeAt(k) === 10 && lxMarkerAt(source, pos + k + 1)) { cut = k; break; }`);
      emit(`${i2}  if (cut >= 0) {`);
      emit(`${i2}    tkPush(${m.k}, lexKwT(source, pos, pos + cut), pos, pos + cut);`);
      emit(`${i2}    pos += cut;`);
      emit(`${i2}    ${CONT}`);
      emit(`${i2}  }`);
      // Each non-blank continuation line must be indented more than the scalar's parent node.
      emit(`${i2}  if (flowDepth === 0) {`);
      emit(`${i2}    const s = m[0];`);
      emit(`${i2}    let bad = -1;`);
      emit(`${i2}    for (let k = 0; k < s.length; k++) {`);
      emit(`${i2}      if (s.charCodeAt(k) !== 10) continue;`);
      emit(`${i2}      let e = k + 1; while (e < s.length && s.charCodeAt(e) !== 10) e++;`);
      emit(`${i2}      const line = s.slice(k + 1, e);`);
      emit(`${i2}      if (line.trim() === '') continue;`);
      emit(`${i2}      const sp = line.length - line.replace(/^ +/, '').length;`);
      emit(`${i2}      if (sp <= nodeParent) { bad = pos + k + 1; break; }`);
      emit(`${i2}    }`);
      emit(`${i2}    if (bad >= 0) throw lexFail('Multi-line quoted scalar continuation is not sufficiently indented at offset ' + bad, bad);`);
      emit(`${i2}  }`);
      emit(`${i2}}`);
    }
    if (indentComment) {
      // A comment indicator opens a comment only at line start or after whitespace (§6.6):
      // a glued one refuses the match (falls through to the punct chain).
      emit(`${i2}if (m[0].startsWith(${J(indentComment)}) && pos > 0) { const b = source.charCodeAt(pos - 1); if (b !== 32 && b !== 9 && b !== 10 && b !== 13) break mt; }`);
    }
    if (m.identLike) {
      const plen = (identPrefixByName.get(m.name) ?? '').length;
      emit(`${i2}if (!lexIdentValid(m[0], ${plen})) {`);
      emit(`${i2}  if (lexWindowMore) throw LEX_RETRY;`);
      emit(`${i2}  if (!recovering) throw lexFail("Invalid identifier escape at offset " + pos + ": '" + m[0] + "'", pos);`);
      emit(`${i2}  docLex.push({ offset: pos + lexSrcBase, end: pos + lexSrcBase + m[0].length, kind: 3, ch: m[0] });`);
      emit(`${i2}}`);
    }
    if (m.skip) {
      emit(`${i2}if (/[\\n\\r\\u2028\\u2029]/.test(m[0])) pendingNl = true;`);
      if (indentComment) emit(`${i2}if (m[0].startsWith(${J(indentComment)})) pendingComment = true;`);
      emit(`${i2}pos += m[0].length;`);
    } else {
      const first = re === m.blockRe ? m.blockFirst : m.first;
      emit(`${i2}const _e = ${extendsAtOnce(m) ? 'lxNameEnd(source, pos + m[0].length)' : 'pos + m[0].length'};`);
      emit(`${i2}tkPush(${m.k}, ${canBeKw(first) ? 'lexKwT(source, pos, _e)' : '0'}, pos, _e);`);
      emit(`${i2}pos = _e;`);
    }
    emit(`${i2}${CONT}`);
    emit(`${ind}  } }`);
  };
  const gateTest = (g: TokenGate): string => [...(g.mask ? [`(lexGoal & ${g.mask}) === ${g.val}`] : []), ...(g.first ? ['(pendingNl || tokN === 0)'] : [])].join(' && ');
  const emitAct = (a: Act, ind: string) => {
    const reOf = (v: 'R' | 'B') => (v === 'B' ? a.m.blockRe! : a.m.re);
    const body = (v: 'R' | 'B', i: string) => {
      if (a.m.isRegex) {
        // A forced decision at this offset (lexForced: the parser's demand, tokenize's second
        // argument) replaces the context rule's (src/ir/trail.algo.ts, "The stream").
        emit(`${i}if (lexForced === null || !lexForced.has(pos) ? !prevIsValue() : lexForced.get(pos)) {`);
        emitMatcherTry(a.m, reOf(v), i + '  ');
        emit(`${i}}`);
      } else if (spec.gates?.[a.m.name]) {
        emit(`${i}if (${gateTest(spec.gates[a.m.name]!)}) {`);
        emitMatcherTry(a.m, reOf(v), i + '  ');
        emit(`${i}}`);
      } else emitMatcherTry(a.m, reOf(v), i);
    };
    if (a.v0 === a.v1) { body(a.v0!, ind); return; }
    if (a.v0 && a.v1) {
      emit(`${ind}if (flowDepth === 0) {`); body(a.v0, ind + '  ');
      emit(`${ind}} else {`); body(a.v1, ind + '  ');
      emit(`${ind}}`);
    } else if (a.v0) {
      emit(`${ind}if (flowDepth === 0) {`); body(a.v0, ind + '  '); emit(`${ind}}`);
    } else {
      emit(`${ind}if (flowDepth !== 0) {`); body(a.v1!, ind + '  '); emit(`${ind}}`);
    }
  };
  const emitPunct = (lit: string, ind: string) => {
    // Chars 1..len-1 already known to match when this leaf is reached via the chain below.
    if (lit === '(') {
      emit(`${ind}{ const isMemberName = tokN >= 2 && LX_MEMBER[tkT[tokN - 2]] !== 0;`);
      emit(`${ind}  const _ph = !isMemberName && tokN >= 1 && tkK[tokN - 1] === ${kIdent} && LX_PARENKW[tkT[tokN - 1]] !== 0;`);
      emit(`${ind}  parenHeadStack.push(_ph);`);
      emit(`${ind}  extraFl = _ph ? 8 : 0; }`);
    } else if (lit === ')') {
      emit(`${ind}if (parenHeadStack.length === 0) { lastCloseWasParenHead = false; lexEmptyPops.push(tokN); }`);
      emit(`${ind}else lastCloseWasParenHead = parenHeadStack.pop();`);
    }
    if (regexCtx?.postfixAfterValueTexts?.includes(lit)) {
      emit(`${ind}lastBangWasPostfix = prevIsValue();`);
    }
    const isKv = !!indent && lit === keyValueSep;
    const isCompact = !!indent && compactIndicators.includes(lit);
    const isQ = !!indent && lit === '?';
    if (isKv || isCompact || isQ) emit(`${ind}const wasLineLead = atLineLead;`);
    if (isQ) emit(`${ind}if (flowDepth === 0 && wasLineLead && explicitKeyCols[explicitKeyCols.length - 1] !== currentLineCol) explicitKeyCols.push(currentLineCol);`);
    emit(`${ind}tkPush(K_PUNCT, ${tOf(lit)}, pos, pos + ${lit.length});`);
    emit(`${ind}pos += ${lit.length};`);
    if (isKv || isCompact) emit(`${ind}nodeParent = indentStack[indentStack.length - 1];`);
    if (isKv) {
      // The explicit-value half of a line-lead `? key` (same column) whose value is a `-`
      // sequence on the same line gets the compact push; the pairing is used up once.
      emit(`${ind}const compactColon = wasLineLead && currentLineCol === explicitKeyCols[explicitKeyCols.length - 1];`);
      emit(`${ind}if (compactColon) explicitKeyCols.pop();`);
    }
    if (isKv || isCompact) {
      // Compact notation: a line-lead indicator whose nested node begins inline with block-
      // structural content nests at that content's column (push + INDENT).
      const conds = [isKv ? 'compactColon' : '', isCompact ? 'wasLineLead' : ''].filter(Boolean).join(' || ');
      emit(`${ind}if (flowDepth === 0 && (${conds})) {`);
      emit(`${ind}  let q = pos; while (q < n && source.charCodeAt(q) === 32) q++;`);
      emit(`${ind}  const contentCol = currentLineCol + (q - (pos - ${lit.length}));`);
      emit(`${ind}  const c = source.charCodeAt(q);`);
      emit(`${ind}  if (q > pos && q < n && c !== 9 && c !== 10 && c !== 13${indentComment !== undefined ? ` && !(${startsWithExpr('source', 'q', indentComment)})` : ''}`);
      emit(`${ind}      && contentCol > indentStack[indentStack.length - 1] && lxCompactNests(source, q)) {`);
      emit(`${ind}    indentStack.push(contentCol);`);
      emit(`${ind}    tkPush(${kOf(indent!.indentToken)}, 0, q, q);`);
      emit(`${ind}    atLineLead = true;`);
      emit(`${ind}    currentLineCol = contentCol;`);
      emit(`${ind}  }`);
      emit(`${ind}}`);
    }
    emit(`${ind}${CONT}`);
  };
  const emitPunctChain = (ps: string[], ind: string) => {
    // Longest-first (the group is pre-sorted): each literal = a charCode compare chain
    // over chars 1..len-1 (char 0 is the case label).
    for (const lit of ps) {
      const conds = [];
      for (let i = 1; i < lit.length; i++) conds.push(`source.charCodeAt(pos + ${i}) === ${lit.charCodeAt(i)}`);
      // a declared lookahead: not formed before a unit of its class (NaN past the end is in none)
      const notBefore = punctNotBefore.get(lit);
      if (notBefore) conds.push(`!(${notBefore.map(([a, b]) => (a === b ? `lxNb === ${a}` : `(lxNb >= ${a} && lxNb <= ${b})`)).join(' || ')})`.replace(/lxNb/g, `source.charCodeAt(pos + ${lit.length})`));
      if (conds.length > 0) {
        emit(`${ind}if (${conds.join(' && ')}) {`);
        emitPunct(lit, ind + '  ');
        emit(`${ind}}`);
      } else {
        emit(`${ind}{`);
        emitPunct(lit, ind + '  ');
        emit(`${ind}}`);
      }
    }
  };

  // Range-condensed charCode condition over a sorted code list, hottest-first
  // (descending range start puts lowercase before uppercase before digits).
  const ccCond = (v: string, codes: number[]) => {
    const rs: Array<[number, number]> = [];
    for (const c of codes) {
      if (rs.length > 0 && rs[rs.length - 1][1] === c - 1) rs[rs.length - 1][1] = c;
      else rs.push([c, c]);
    }
    rs.sort((a, b) => b[0] - a[0]);
    return rs.map(([a, b]) => (a === b ? `${v} === ${a}` : `(${v} >= ${a} && ${v} <= ${b})`)).join(' || ');
  };

  if (el) {
    // an element entered from code, outside a tag: every tagOpen (the grammar uses it only to
    // open tags), or else one where an operand may start (the regex-literal position) unless it
    // begins a type-parameter list. None opens in a hole of a tag's type arguments (`<a<`${<T>() => T}`>>`): types
    // hold no element, and one would lose the arguments' depth
    emit(`    if (${startsWithExpr('source', 'pos', el.tagOpen, 'cc')}${el.tagStart !== undefined ? ` && lxTagStart(source, pos + ${el.tagOpen.length})` : ''} && (templateStack.length === 0 || (templateStack[templateStack.length - 1] & 3) !== 2)${enterAlways ? '' : ` && ${el.typeParameters?.signature ? 'tagAngle === 0 && ' : ''}lxOperandStarts() && lxOpensElement(pos)`}) {`);
    emit(`      templateStack.push(6);`);
    if (el.rawText?.length) emit(`      lxTagAt[templateStack.length - 1] = tokN;`);
    emit(`      tkPush(K_PUNCT, ${puT(el.tagOpen)}, pos, pos + ${el.tagOpen.length});`);
    emit(`      pos += ${el.tagOpen.length};`);
    emit(`      tagAngle = 0;`);
    emit(`      continue;`);
    emit(`    }`);
  }
  emit(`    switch (cc) {`);
  for (const g of groups.values()) {
    emit(`      ${g.ccs.map(c => `case ${c}:`).join(' ')} {`);
    if (g.fast) {
      // Char-loop fast path: consume the plain continuation class; a bail stop char
      // (escape opener) falls through to the regex try below, which re-scans from pos.
      const m0 = g.acts[0].m;
      const lp = m0.loop!;
      const bails = lp.bail.map(c => `c === ${c}`);
      if (lp.bailNonAscii) bails.push(`c > 127`);
      emit(`        let p = pos + 1;`);
      emit(`        let c = source.charCodeAt(p);`);
      emit(`        while (${ccCond('c', lp.cont)}) { p++; c = source.charCodeAt(p); }`);
      if (bails.length === 0) {
        // nothing stops the loop short: the token is always taken, the rest is unreachable
        if (extendsAtOnce(m0)) emit(`        p = lxNameEnd(source, p);`);
        emit(`        tkPush(${m0.k}, ${canBeKw(m0.first) ? 'lexKwT(source, pos, p)' : '0'}, pos, p);`);
        emit(`        pos = p;`);
        emit(`        ${CONT}`);
        emit(`      }`);
        continue;
      }
      emit(`        if (!(${bails.join(' || ')})) {`);
      if (extendsAtOnce(m0)) emit(`          p = lxNameEnd(source, p);`);
      emit(`          tkPush(${m0.k}, ${canBeKw(m0.first) ? 'lexKwT(source, pos, p)' : '0'}, pos, p);`);
      emit(`          pos = p;`);
      emit(`          ${CONT}`);
      emit(`        }`);
    }
    if (needsLabel && g.acts.length > 0) {
      emit(`        mt: {`);
      for (const a of g.acts) emitAct(a, '          ');
      emit(`        }`);
    } else {
      for (const a of g.acts) emitAct(a, '        ');
    }
    emitPunctChain(g.ps, '        ');
    emit(`        break;`);
    emit(`      }`);
  }
  // Any other char: only a matcher whose first-char set admits non-ASCII can start here
  // (an unproven set admits every ASCII char, so those all took a case above).
  const defaultActs = actsAt(0x10000);
  emit(`      default: {`);
  if (defaultActs.length > 0) {
    emit(`        if (cc > 127) {`);
    if (needsLabel) emit(`        mt: {`);
    for (const a of defaultActs) emitAct(a, '          ');
    if (needsLabel) emit(`        }`);
    emit(`        }`);
  }
  emit(`        break;`);
  emit(`      }`);
  emit(`    }`);
  // Shared tail: identifier extension (root region) → Unicode identifier fallback → prefixed → error.
  if (identLike.size > 0 && root) {
    emit(`    if (tokN > 0) {`);
    emit(`      const _li = tokN - 1;`);
    const likeKs = [...identLike].map(kOf);
    const likeCond = likeKs.map(k => `tkK[_li] === ${k}`).join(' || ');
    emit(`      if ((${likeCond}) && tkEnd[_li] === pos + srcBase) {`);
    emit(`        LX_UNI_CONT.lastIndex = pos;`);
    emit(`        const cont = LX_UNI_CONT.exec(source);`);
    emit(`        if (cont !== null) {`);
    emit(`          pos += cont[0].length;`);
    emit(`          tkEnd[_li] = pos + srcBase;`);
    emit(`          tkT[_li] = lexKwT(source, tkOff[_li] - srcBase, pos);`);
    emit(`          ${CONT}`);
    emit(`        }`);
    emit(`      }`);
    emit(`    }`);
  }
  // The Unicode fallback begins only at a character beyond ASCII (uni-ident.ts): an ASCII one is the
  // token pattern's to take or refuse (`$` is an ECMAScript IdentifierStart, not cappedcalc's).
  if (identTokenName) {
    emit(`    LX_UNI_IDENT.lastIndex = pos;`);
    emit(`    if (source.charCodeAt(pos) > 127) { const im = LX_UNI_IDENT.exec(source);`);
    emit(`      if (im !== null) {`);
    emit(`        const _e = pos + im[0].length;`);
    emit(`        tkPush(${kOf(identTokenName)}, lexKwT(source, pos, _e), pos, _e);`);
    emit(`        pos = _e;`);
    emit(`        ${CONT}`);
    emit(`      } }`);
  }
  for (const pt of prefixedIdent) {
    emit(`    if (${startsWithExpr('source', 'pos', pt.prefix)}) {`);
    emit(`      LX_UNI_IDENT.lastIndex = pos + ${pt.prefix.length};`);
    emit(`      const pm = LX_UNI_IDENT.exec(source);`);
    emit(`      if (pm !== null) {`);
    emit(`        const _e = pos + ${pt.prefix.length} + pm[0].length;`);
    emit(`        tkPush(${kOf(pt.name)}, ${kwFirstCcs.has(pt.prefix.charCodeAt(0)) ? 'lexKwT(source, pos, _e)' : '0'}, pos, _e);`);
    emit(`        pos = _e;`);
    emit(`        ${CONT}`);
    emit(`      }`);
    emit(`    }`);
  }
  if (indent && plainContName && plainContDecl) {
    // A char no token can START here, right after a plain scalar inside a flow collection, is
    // mid-scalar content: consume it plus the plain body that follows (the merge pass joins it).
    emit(`    if (flowDepth > 0 && tokN > 0 && LX_FOLD[tkK[tokN - 1]] !== 0) {`);
    emit(`      const bodyM = source.slice(pos + 1).match(LX_PLAIN_FLOW);`);
    emit(`      const _e = pos + 1 + (bodyM !== null ? bodyM[0].length : 0);`);
    emit(`      tkPush(${kOf(plainContName)}, lexKwT(source, pos, _e), pos, _e);`);
    emit(`      pos = _e;`);
    emit(`      ${CONT}`);
    emit(`    }`);
  }
  emit(`    if (lexWindowMore) throw LEX_RETRY;`);
  emit(`    if (recovering) {`);
  emit(`      docLex.push({ offset: pos + srcBase, end: pos + srcBase + 1, kind: 0, ch: source[pos] });`);
  emit(`      tkPush(${st.KIND_NAMED_FALLBACK}, 0, pos, pos + 1);`);
  emit(`      pos += 1;`);
  emit(`      ${CONT}`);
  emit(`    }`);
  emit(`    throw lexFail("Unexpected character at offset " + pos + ": '" + String.fromCodePoint(source.codePointAt(pos)) + "'", pos);`);
  emit(`  }`);
  if (indent) {
    emit(`  while (indentStack.length > 1) { indentStack.pop(); tkPush(${kOf(indent.dedentToken)}, 0, pos, pos); }`);
    if (foldTokens.length) {
      // A plain scalar folded across a flow-internal newline arrives as ADJACENT plain tokens;
      // merge each run into one token over the raw span, typed by its LAST token (a comment
      // between them ends the scalar).
      emit(`  {`);
      emit(`    let w = 0, depth = 0;`);
      emit(`    for (let r = 0; r < tokN; r++) {`);
      emit(`      const k = tkK[r], t = tkT[r];`);
      emit(`      if (depth > 0 && w > 0 && (tkFl[r] & 2) === 0 && LX_FOLD[tkK[w - 1]] !== 0 && LX_FOLD[k] !== 0) {`);
      emit(`        tkEnd[w - 1] = tkEnd[r]; tkK[w - 1] = k;`);
      emit(`        tkT[w - 1] = lexKwT(source, tkOff[w - 1] - srcBase, tkEnd[r] - srcBase);`);
      emit(`      } else {`);
      emit(`        if (w !== r) {`);
      emit(`          tkK[w] = k; tkT[w] = t; tkOff[w] = tkOff[r]; tkEnd[w] = tkEnd[r];`);
      emit(`          tkFl[w] = tkFl[r]; tkDp[w] = tkDp[r]; tkPd[w] = tkPd[r];`);
      emit(`        }`);
      emit(`        w++;`);
      emit(`      }`);
      emit(`      if (k === K_PUNCT) { if (LX_FLOWOPEN[t] !== 0) depth++; else if (LX_FLOWCLOSE[t] !== 0) depth = depth > 0 ? depth - 1 : 0; }`);
      emit(`    }`);
      emit(`    tokN = w;`);
      emit(`  }`);
    }
  }
  emit(`  return hasMore ? -2 : -1;`);
  emit(`}`);
  return { code: out.join('\n'), stateful };
}

// Indentation-mode sniffs over the source (all config is baked).
function emitIndentHelpers(emit: (s?: string) => void, indent: IndentConfig, kv: string, compact: string[], docMarkers: string[]) {
  const ccIn = (v: string, chars: string[]) => {
    const cs = [...new Set(chars.filter(c => c.length === 1).map(c => c.charCodeAt(0)))];
    return cs.length ? `(${cs.map(c => `${v} === ${c}`).join(' || ')})` : 'false';
  };
  // sepAfter(c): c is undefined (EOF) / space / tab / newline.
  emit(`function lxSepAfter(src, i) { if (i >= src.length) return true; const c = src.charCodeAt(i); return c === 32 || c === 9 || c === 10 || c === 13; }`);
  // keySepAt: the key/value separator followed by whitespace / EOL / a flow indicator.
  emit(`function lxKeySepAt(src, i) {`);
  emit(`  if (!(${startsWithExpr('src', 'i', kv)})) return false;`);
  emit(`  if (i + ${kv.length} >= src.length) return true;`);
  emit(`  const c = src.charCodeAt(i + ${kv.length});`);
  emit(`  return c === 32 || c === 9 || c === 10 || c === 13 || c === 44 || c === 91 || c === 93 || c === 123 || c === 125;`);
  emit(`}`);
  // The end of the text a line holds from `start` as a further line of a plain scalar: a comment and the white space
  // before it or the line break are left out. -1: the line is none, it is a comment or a key separator stands in it.
  emit(`function lxFoldEnd(src, start) {`);
  if (indent.comment !== undefined) emit(`  if (${startsWithExpr('src', 'start', indent.comment)}) return -1;`);
  emit(`  let e = start, i = start;`);
  emit(`  for (; i < src.length; i++) {`);
  emit(`    const ch = src.charCodeAt(i);`);
  emit(`    if (ch === 10 || ch === 13) break;`);
  emit(`    if (ch === 32 || ch === 9) { ${indent.comment !== undefined ? `if (${startsWithExpr('src', 'i + 1', indent.comment)}) break; ` : ''}continue; }`);
  emit(`    if (${startsWithExpr('src', 'i', kv)} && lxSepAfter(src, i + ${kv.length})) return -1;`);
  emit(`    e = i + 1;`);
  emit(`  }`);
  emit(`  return e;`);
  emit(`}`);
  // Does the line content at `start` begin a BLOCK-STRUCTURAL node (whose leading whitespace is
  // its indentation)? `allowProperty`: a node property counts (not after a `:`).
  emit(`function lxStartsBlock(src, start, allowProperty) {`);
  emit(`  const c0 = src.charCodeAt(start);`);
  emit(`  if (c0 === 91 || c0 === 123 || c0 === 42) return false;`);
  emit(`  if (start < src.length && ${ccIn('c0', compact)} && lxSepAfter(src, start + 1)) return true;`);
  emit(`  if (${startsWithExpr('src', 'start', kv)} && lxSepAfter(src, start + ${kv.length})) return true;`);
  emit(`  if (c0 === 38 || c0 === 33) return allowProperty;`);
  emit(`  for (let i = start; i < src.length; i++) {`);
  emit(`    const ch = src.charCodeAt(i);`);
  emit(`    if (ch === 10 || ch === 13) break;`);
  emit(`    if (ch === 34) { i++; while (i < src.length && src.charCodeAt(i) !== 34 && src.charCodeAt(i) !== 10) { if (src.charCodeAt(i) === 92) i++; i++; } continue; }`);
  emit(`    if (ch === 39) { i++; while (i < src.length && src.charCodeAt(i) !== 10) { if (src.charCodeAt(i) === 39 && src.charCodeAt(i + 1) !== 39) break; if (src.charCodeAt(i) === 39) i++; i++; } continue; }`);
  emit(`    if ((ch === 32 || ch === 9) && src.charCodeAt(i + 1) === 35) break;`);
  emit(`    if (lxKeySepAt(src, i)) return true;`);
  emit(`  }`);
  emit(`  return false;`);
  emit(`}`);
  // For a compact indicator: does its inline content begin a nested block collection (looking
  // through up to two property prefixes; a property alone on the line does not nest)?
  emit(`function lxCompactNests(src, start) {`);
  emit(`  let i = start;`);
  emit(`  for (let k = 0; k < 2; k++) {`);
  emit(`    const c = src.charCodeAt(i);`);
  emit(`    if (c === 38 || c === 33) {`);
  emit(`      i++; while (i < src.length && !lxSepAfter(src, i) && src.charCodeAt(i) !== 44) i++;`);
  emit(`      while (i < src.length && (src.charCodeAt(i) === 32 || src.charCodeAt(i) === 9)) i++;`);
  emit(`    } else break;`);
  emit(`  }`);
  emit(`  if (i >= src.length || src.charCodeAt(i) === 10 || src.charCodeAt(i) === 13) return false;`);
  emit(`  if (${ccIn('src.charCodeAt(i)', compact)} && lxSepAfter(src, i + 1)) return true;`);
  // a flow collection or an alias on this line begins a mapping when it is a key
  emit(`  const c = src.charCodeAt(i);`);
  emit(`  if (c === 91 || c === 123 || c === 42) {`);
  emit(`    let depth = 0, first = false;   // first: a quote here opens a quoted scalar`);
  emit(`    for (; i < src.length; i++) {`);
  emit(`      const ch = src.charCodeAt(i);`);
  emit(`      if (ch === 10 || ch === 13) return false;`);
  emit(`      if (c === 42) { if (ch === 32 || ch === 9) break; continue; }`);
  emit(`      if (ch === 32 || ch === 9) continue;`);
  emit(`      if (first && (ch === 34 || ch === 39)) {`);
  emit(`        i++;`);
  emit(`        while (i < src.length && src.charCodeAt(i) !== ch && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) i += ch === 34 && src.charCodeAt(i) === 92 && src.charCodeAt(i + 1) !== 10 && src.charCodeAt(i + 1) !== 13 ? 2 : 1;`);
  emit(`        if (src.charCodeAt(i) !== ch) return false;`);
  emit(`        continue;`);
  emit(`      }`);
  emit(`      if (ch === 91 || ch === 123) depth++;`);
  emit(`      else if ((ch === 93 || ch === 125) && --depth === 0) { i++; break; }`);
  emit(`      first = ch === 91 || ch === 123 || ch === 44 || ch === 58;`);
  emit(`    }`);
  emit(`    while (i < src.length && (src.charCodeAt(i) === 32 || src.charCodeAt(i) === 9)) i++;`);
  emit(`    return lxKeySepAt(src, i);`);
  emit(`  }`);
  emit(`  return lxStartsBlock(src, i, false);`);
  emit(`}`);
  // A document marker at i, followed by whitespace / EOL.
  emit(`function lxMarkerAt(src, i) {`);
  for (const m of docMarkers) emit(`  if (${startsWithExpr('src', 'i', m)} && lxSepAfter(src, i + ${m.length})) return true;`);
  emit(`  return false;`);
  emit(`}`);
}

// The indent-mode block-context line start: blank / comment lines are skipped; the content
// line's leading-space column drives INDENT / DEDENT / NEWLINE, unless the line is text of the
// plain scalar before it. `nodeParent` is what a further line of a node is measured against: a line that
// opens a deeper level goes on with the node begun before it (`k:`, `- &x`, `---`), any other begins one of its level.
function emitLineStart(emit: (s?: string) => void, indent: IndentConfig,
  lineComment: string | undefined, kOf: (n: string) => number, plainContName: string | null) {
  emit(`    if (flowDepth === 0 && lineStart) {`);
  emit(`      let p = pos, col = 0;`);
  emit(`      while (p < n && source.charCodeAt(p) === 32) { p++; col++; }`);
  emit(`      if (p >= n) { pos = p; lineStart = false; continue; }`);
  emit(`      const ch = source.charCodeAt(p);`);
  emit(`      if (ch === 10 || ch === 13) { pos = p + 1; if (ch === 13 && source.charCodeAt(pos) === 10) pos++; continue; }`);
  emit(`      if (ch === 9) {`);
  emit(`        let b = p; while (b < n && (source.charCodeAt(b) === 32 || source.charCodeAt(b) === 9)) b++;`);
  emit(`        const bc = source.charCodeAt(b);`);
  emit(`        if (b >= n || bc === 10 || bc === 13) {`);
  emit(`          pos = b; if (bc === 13 && source.charCodeAt(pos + 1) === 10) pos += 2; else if (b < n) pos++;`);
  emit(`          continue;`);
  emit(`        }`);
  emit(`      }`);
  if (lineComment) {
    const except = indent?.commentExcept;
    emit(`      if (${startsWithExpr('source', 'p', lineComment)}${except ? ` && !(${startsWithExpr('source', `p + ${lineComment.length}`, except)})` : ''}) {`);
    emit(`        let e = p; while (e < n && source.charCodeAt(e) !== 10) e++;`);
    emit(`        pos = e; pendingComment = true; continue;`);
    emit(`      }`);
  }
  emit(`      pos = p;`);
  const kIndent = kOf(indent.indentToken);
  emit(`      currentLineCol = col;`);
  emit(`      const top = indentStack[indentStack.length - 1];`);
  emit(`      let text = p; while (source.charCodeAt(text) === 32 || source.charCodeAt(text) === 9) text++;`);
  if (plainContName) {
    // A line right after a plain scalar, indented more than the node that holds the scalar, is text of the scalar whatever
    // it begins with (YAML 1.2.2 [134], [135]): the line's text is one token, after an INDENT where the scalar's second
    // line is deeper than the block's column, else after a NEWLINE; the scalar's further lines leave the stack as it is.
    emit(`      if (col > nodeParent && tokN > 0 && LX_FOLD[tkK[tokN - 1]] !== 0 && !pendingComment && !(col === 0 && lxMarkerAt(source, pos))) {`);
    emit(`        const end = lxFoldEnd(source, text);`);
    emit(`        if (end >= 0) {`);
    emit(`          if (!foldOpen && col > top) { indentStack.push(col); tkPush(${kIndent}, 0, pos, pos); }`);
    emit(`          else tkPush(${kOf(indent.newlineToken)}, 0, pos, pos);`);
    emit(`          tkPush(${kOf(plainContName)}, lexKwT(source, text, end), text, end);`);
    emit(`          foldOpen = true;`);
    emit(`          pos = end;`);
    emit(`          lineStart = false;`);
    emit(`          continue;`);
    emit(`        }`);
    emit(`      }`);
    emit(`      foldOpen = false;`);
  }
  // §6.1: a tab is illegal where the leading whitespace is a block-structural node's indentation.
  emit(`      if (ch === 9 && lxStartsBlock(source, text, true)) throw lexFail('Tab character used in indentation at offset ' + p, p);`);
  emit(`      if (col > top) {`);
  emit(`        indentStack.push(col);`);
  emit(`        tkPush(${kIndent}, 0, pos, pos);`);
  emit(`      } else {`);
  emit(`        while (indentStack.length > 1 && indentStack[indentStack.length - 1] > col) {`);
  emit(`          indentStack.pop();`);
  emit(`          tkPush(${kOf(indent.dedentToken)}, 0, pos, pos);`);
  emit(`        }`);
  emit(`        while (col < explicitKeyCols[explicitKeyCols.length - 1]) explicitKeyCols.pop();`);
  emit(`        nodeParent = indentStack.length > 1 ? indentStack[indentStack.length - 2] : -1;`);
  emit(`        if (emittedContent && indentStack[indentStack.length - 1] === col) tkPush(${kOf(indent.newlineToken)}, 0, pos, pos);`);
  emit(`      }`);
  emit(`      lineStart = false;`);
  emit(`      atLineLead = true;`);
  emit(`      continue;`);
  emit(`    }`);
}

// Block scalar (YAML | / >): from the introducer line, all following lines more indented than
// the parent node (or at/above an explicit indentation indicator's pinned column) form ONE
// verbatim token; a col-0 document marker ends it.
function emitBlockScalar(emit: (s?: string) => void, indent: IndentConfig, kTok: number, notInHole: string) {
  const bs = indent.blockScalar!;
  const intro = [...new Set(bs.introducers.filter(c => c.length === 1).map(c => c.charCodeAt(0)))];
  emit(`    if (flowDepth === 0${notInHole} && (${intro.length ? intro.map(c => `cc === ${c}`).join(' || ') : 'false'}) && ((LX_BS_SIG.lastIndex = pos), LX_BS_SIG.test(source))) {`);
  emit(`      const startPos = pos;`);
  emit(`      LX_BS_IND.lastIndex = startPos + 1;`);
  emit(`      const indMatch = LX_BS_IND.exec(source);`);
  emit(`      const explicitIndicator = indMatch !== null;`);
  emit(`      const pinnedContentCol = indMatch !== null && nodeParent >= 0 ? nodeParent + Number(indMatch[1]) : -1;`);
  emit(`      let p = pos; while (p < n && source.charCodeAt(p) !== 10) p++; if (p < n) p++;`);
  emit(`      let maxLeadingBlankCol = -1, sawContent = false;`);
  emit(`      while (p < n) {`);
  emit(`        let q = p, c = 0;`);
  emit(`        while (q < n && source.charCodeAt(q) === 32) { q++; c++; }`);
  emit(`        if (q >= n) { p = q; break; }`);
  emit(`        const qc = source.charCodeAt(q);`);
  emit(`        if (qc === 10 || qc === 13) {`);
  emit(`          if (!sawContent && c > maxLeadingBlankCol) maxLeadingBlankCol = c;`);
  emit(`          p = q + 1; if (qc === 13 && source.charCodeAt(p) === 10) p++;`);
  emit(`          continue;`);
  emit(`        }`);
  emit(`        if (qc === 9) {`);
  emit(`          let t = q; while (t < n && (source.charCodeAt(t) === 32 || source.charCodeAt(t) === 9)) t++;`);
  emit(`          const tc = source.charCodeAt(t);`);
  emit(`          if (t >= n || tc === 10 || tc === 13) {`);
  emit(`            if (c <= nodeParent) throw lexFail('Tab character used in indentation at offset ' + q, q);`);
  emit(`            if (!sawContent && c > maxLeadingBlankCol) maxLeadingBlankCol = c;`);
  emit(`            p = t + 1; if (tc === 13 && source.charCodeAt(p) === 10) p++;`);
  emit(`            continue;`);
  emit(`          }`);
  emit(`        }`);
  emit(`        if (c === 0 && lxMarkerAt(source, q)) break;`);
  emit(`        const isContent = pinnedContentCol >= 0 ? c >= pinnedContentCol : c > nodeParent;`);
  emit(`        if (isContent) {`);
  emit(`          if (!sawContent && maxLeadingBlankCol > c && !explicitIndicator) {`);
  emit(`            throw lexFail('Block scalar leading empty line is more indented than content at offset ' + q, q);`);
  emit(`          }`);
  emit(`          sawContent = true;`);
  emit(`          let e = q; while (e < n && source.charCodeAt(e) !== 10) e++; p = e < n ? e + 1 : e;`);
  emit(`        } else break;`);
  emit(`      }`);
  emit(`      const _e = p < n ? p : n;`);
  emit(`      tkPush(${kTok}, lexKwT(source, startPos, _e), startPos, _e);`);
  emit(`      pos = _e;`);
  emit(`      lineStart = true;`);
  emit(`      continue;`);
  emit(`    }`);
}

// Raw content block: a line-TRAILING introducer glued to the line's content (or at the line
// lead) captures the following more-indented lines as ONE verbatim token.
function emitRawBlock(emit: (s?: string) => void, indent: IndentConfig, kTok: number, notInHole: string) {
  const ch = indent.rawBlock!.introChar ?? ':';
  emit(`    if (flowDepth === 0${notInHole} && ${ch.length === 1 ? `cc === ${ch.charCodeAt(0)}` : 'false'} && ((LX_RB_SIG.lastIndex = pos), LX_RB_SIG.test(source))) {`);
  emit(`      let lineBegin = pos; while (lineBegin > 0 && source.charCodeAt(lineBegin - 1) !== 10) lineBegin--;`);
  emit(`      const beforeText = source.slice(lineBegin, pos);`);
  emit(`      let glued = beforeText.length > 0 && /\\S/.test(beforeText);`);
  emit(`      if (glued) {`);
  emit(`        let depth = 0, quote = '';`);
  emit(`        const lead = (beforeText.match(/^[ \\t]*/))[0].length;`);
  emit(`        for (let i = lead; i < beforeText.length; i++) {`);
  emit(`          const c = beforeText[i];`);
  emit(`          if (quote) { if (c === quote) quote = ''; continue; }`);
  emit(`          if (c === '"' || c === "'" || c === '\`') quote = c;`);
  emit(`          else if (c === '(') depth++;`);
  emit(`          else if (c === ')') depth = Math.max(0, depth - 1);`);
  emit(`          else if ((c === ' ' || c === '\\t') && depth === 0) { glued = false; break; }`);
  emit(`        }`);
  emit(`      }`);
  emit(`      if (glued || /^[ \\t]*$/.test(beforeText)) {`);
  emit(`        const startPos = pos;`);
  emit(`        const parent = indentStack[indentStack.length - 1];`);
  emit(`        let p = pos; while (p < n && source.charCodeAt(p) !== 10) p++; if (p < n) p++;`);
  emit(`        while (p < n) {`);
  emit(`          let q = p, c = 0;`);
  emit(`          while (q < n && source.charCodeAt(q) === 32) { q++; c++; }`);
  emit(`          if (q >= n) { p = q; break; }`);
  emit(`          const qc = source.charCodeAt(q);`);
  emit(`          if (qc === 10 || qc === 13) { p = q + 1; if (qc === 13 && source.charCodeAt(p) === 10) p++; continue; }`);
  emit(`          if (c > parent) { let e = q; while (e < n && source.charCodeAt(e) !== 10) e++; p = e < n ? e + 1 : e; }`);
  emit(`          else break;`);
  emit(`        }`);
  emit(`        tkPush(${kTok}, lexKwT(source, startPos, p), startPos, p);`);
  emit(`        pos = p;`);
  emit(`        lineStart = true;`);
  emit(`        continue;`);
  emit(`      }`);
  emit(`    }`);
}

// A baked `source.startsWith(lit, pos)` as charCode compares; `cc0Var` names a variable
// already holding charCodeAt(pos) (so char 0 reuses it).
function startsWithExpr(src: string, posVar: string, lit: string, cc0Var?: string): string {
  if (lit.length === 0) return 'true';
  const parts: string[] = [];
  for (let i = 0; i < lit.length; i++) {
    const lhs = i === 0 && cc0Var ? cc0Var : `${src}.charCodeAt(${posVar}${i === 0 ? '' : ` + ${i}`})`;
    parts.push(`${lhs} === ${lit.charCodeAt(i)}`);
  }
  return parts.join(' && ');
}

// whether two unit sets share a unit
type TextTokenPlan = { name: string; re: string; k: number; skip: boolean; pattern: TokenPattern; first: CSet; after: CSet | null };
type ElementCtx = {
  kOf: (name: string) => number; puT: (text: string) => number; tOf?: (text: string) => number;
  startsWithExpr: typeof startsWithExpr; J?: (v: unknown) => string; punctIs?: (i: string, lits: string[]) => string;
  textTokens: TextTokenPlan[];
  textStopInRun?: boolean;   // a text token can start inside a text run (LexSpec.elementTextStopInRun)
  tagOpenInTag?: boolean;
  doubled?: boolean;   // two adjacent tagOpens are an operator the parser composes (LexSpec.composed)
  tagBlank?: [number, number][] | null;
  tagKw?: boolean[];  // per tag token: whether it carries a keyword literal id
  dirs?: Directives | null; dirCtx?: { idCont: CSet; skips: { re: string; first: CSet }[] } | null;
  inert?: InertPlan;  // the root region's inert elements (LexSpec.elementInert)
  tokens?: LexSpec['tokens'];  // the grammar's tokens (an inner tag token's test reads the value tokens' quotes)
};
// The first units of a region's directive openers and code block openers.
const dirFirst = (d: Directives): CSet => union([], [...d.openers.map(o => o.lit), ...d.blocks].map((l): [number, number] => [l.charCodeAt(0), l.charCodeAt(0)]));
// A failed attempt of a text token at `at`: its read, past the end + 1 of the token it decides,
// is recorded (the relex anchor rule; the read bound is the scan matcher's own).

// The root region's inert elements (LexSpec.elementInert; docs/REGIONS.md "Inert elements").
// lxInertTag(p): whether the open tag whose name begins at p carries the inert attribute. It reads the tag as text: a
// name runs to a blank, the closeMarker, the tagClose or the assign; a value after the assign is quoted (one of
// attributeQuotes, to the same quote) or runs to a blank or the tagClose.
// lxTagEnd: the tag's end as without inert elements (lxTagEnd0), then the inert bits of the root frame: the tag that
// carries the attribute opens the inert subtree unless it is void or self-closed; inside one a named open tag that is
// neither adds an open element and a named close tag removes one, and at none the subtree has ended.
function emitInertHelpers(emit: (s?: string) => void, el: ElementRegion, c: ElementCtx) {
  const J = c.J!, ws = (v: string) => `(${v} === 32 || (${v} >= 9 && ${v} <= 13))`;
  const assign = attributeAssignOf(el)!, quotes = el.attributeQuotes ?? [];
  const at = (lit: string) => `source.startsWith(${J(lit)}, p)`;
  emit(`  function lxInertTag(p) {`);
  emit(`    LX_EL_NAME.lastIndex = p; const nm = LX_EL_NAME.exec(source);`);
  emit(`    if (nm === null || nm[0].length === 0) return false;`);
  emit(`    p += nm[0].length;`);
  emit(`    for (;;) {`);
  emit(`      let c = source.charCodeAt(p);`);
  emit(`      while (${ws('c')}) c = source.charCodeAt(++p);`);
  emit(`      if (p >= n || ${at(el.tagClose)}) return false;`);
  emit(`      if (${at(el.closeMarker)}) { p += ${el.closeMarker.length}; continue; }`);
  emit(`      const s = p;`);
  emit(`      while (p < n) { c = source.charCodeAt(p); if (${ws('c')} || ${at(el.tagClose)} || ${at(el.closeMarker)} || ${at(assign)}) break; p++; }`);
  emit(`      if (p === s) p++;`);
  emit(`      if (LX_INERT_ATTR.test(source.slice(s, p))) return true;`);
  emit(`      c = source.charCodeAt(p);`);
  emit(`      while (${ws('c')}) c = source.charCodeAt(++p);`);
  emit(`      if (!(${at(assign)})) continue;`);
  emit(`      p += ${assign.length}; c = source.charCodeAt(p);`);
  emit(`      while (${ws('c')}) c = source.charCodeAt(++p);`);
  emit(`      if (p >= n) return false;`);
  emit(`      if (${J(quotes)}.includes(source[p])) { const e = source.indexOf(source[p], p + 1); p = e < 0 ? n : e + 1; continue; }`);
  emit(`      while (p < n) { c = source.charCodeAt(p); if (${ws('c')} || ${at(el.tagClose)}) break; p++; }`);
  emit(`    }`);
  emit(`  }`);
  const named = el.voidTags ? `(tkK[at] === ${c.kOf(el.tagName!)} || tkK[at] === ${c.kOf(el.voidTags.token)})` : `tkK[at] === ${c.kOf(el.tagName!)}`;
  const noSelf = el.rawText?.some(r => r.ignoreSelfClose);
  const fold = !!el.rawText?.some(r => r.ignoreSelfClose && r.ignoreCase);
  emit(`  function lxTagEnd(selfClosed) {`);
  emit(`    const top = templateStack.length - 1, fr = templateStack[top];`);
  emit(`    if (fr < 1073741824) { lxTagEnd0(selfClosed); return; }`);
  emit(`    const sub = (fr >> 2) & 3, at = lxTagAt[top] + sub;`);
  emit(`    const named = at < tokN - 1 && ${named};`);
  emit(`    let self = selfClosed || ${c.punctIs!('tokN - 2', [el.closeMarker])};`);
  if (noSelf) emit(`    if (self && named && LX_RAW_NO_SELF.has(source.slice(tkOff[at] - lexSrcBase, tkEnd[at] - lexSrcBase)${fold ? '.toLowerCase()' : ''})) self = false;`);
  emit(`    const opens = sub === 1 && named && !self${el.voidTags ? ` && tkK[at] !== ${c.kOf(el.voidTags.token)}` : ''};`);
  // (lxTagEnd0 may push a raw frame above this one: the raw body is decided without the inert bit)
  emit(`    templateStack[top] = fr & 1073741823;`);
  emit(`    lxTagEnd0(selfClosed);`);
  emit(`    const out = (fr & 1073741808) | 2, count = out >> 4;`);
  emit(`    if (lxInertRoot < 0) {`);
  emit(`      if (opens) { lxInertRoot = out; templateStack[top] = 1073741824 | (1 << 4) | 2; } else templateStack[top] = out;`);
  emit(`    } else if (sub === 2 && named && count < 2) { templateStack[top] = lxInertRoot; lxInertRoot = -1; }`);
  emit(`    else templateStack[top] = 1073741824 | ((count + (opens ? 1 : sub === 2 && named ? -1 : 0)) << 4) | 2;`);
  emit(`  }`);
}

// Element-region helpers inside lexCore: whether a tagOpen at an operand position opens an
// element (the type-parameter veto, the parser's demand), and a tag's end.
function emitElementHelpers(emit: (s?: string) => void, el: ElementRegion, enterAlways: boolean, c: ElementCtx) {
  const L = el.tagOpen.length;
  const rootRaw = el.entry === 'root' ? el.root?.rawText ?? [] : [];
  const tp = el.typeParameters;
  if (!enterAlways) {
    emit(`  function lxOpensElement(p) {`);
    // a head that begins type parameters decides the tagOpen by what its match read (a failed one
    // opens an element, whose frame holds every token its attempt read)
    // one right after another is the second half of an operator the parser composes (`x << y`) or a type argument's
    // own list (`f<<T>() => T>(y)`)
    if (c.doubled) emit(`    if (p >= ${L} && source.startsWith(${JSON.stringify(el.tagOpen)}, p - ${L})) return false;`);
    // The parser's demand (interpreter.ts recode): the tagOpen begins a type-parameter list.
    if (tp?.signature) emit(`    if (lexForced !== null && lexForced.get(p) === false) return false;`);
    if (tp?.head) emit(`    LX_TP_HEAD.lastIndex = p + ${L}; if (LX_TP_HEAD.test(source)) { return false; }`);
    emit(`    return true;`);
    emit(`  }`);
  }
  if (tp?.signature) {
    // The guess at the text after `<Name>` (lex-family.ts EL_GUESS_FN, the same steps): whether it is code.
    const sg = tp.signature;
    emit(`  function lxSigGuess(p) {`);
    emit(`    LX_SIG.lastIndex = p; if (!LX_SIG.test(source)) return false;`);
    emit(`    LX_TRIVIA.lastIndex = p; const q = p + LX_TRIVIA.exec(source)[0].length;`);
    emit(`    let d = 0, i = q, to = -1;`);
    emit(`    for (const end = Math.min(n, q + ${SIGNATURE_LOOK}); i < end && to < 0; i++) { if (source.startsWith(${J(el.tagOpen + el.closeMarker)}, i)) return false; if (source[i] === ${J(sg.open)}) d++; else if (source[i] === ${J(sg.close)} && --d === 0) to = i + 1; }`);
    emit(`    if (to >= 0) {`);
    emit(`      while (to < n && /\\s/.test(source[to])) to++;`);
    emit(`      if (${sg.then.map((t) => `source.startsWith(${J(t)}, to)`).join(' || ')}) return true;`);
    emit(`      if (to < n && !${J(SIGNATURE_ENDS)}.includes(source[to])) return false;`);
    emit(`    }`);
    emit(`    else if (i >= n) return true;`);
    emit(`    LX_TRIVIA.lastIndex = q + ${sg.open.length}; LX_SIG_SURE.lastIndex = q + ${sg.open.length} + LX_TRIVIA.exec(source)[0].length;`);
    emit(`    if (to < 0) { LX_SIG_UNCLOSED.lastIndex = LX_SIG_SURE.lastIndex; return LX_SIG_UNCLOSED.test(source); }`);
    emit(`    return LX_SIG_SURE.test(source);`);
    emit(`  }`);
  }
  if (c.textTokens.length || c.dirs) {
    // Inside a text run (q past its first unit): whether a text token or a directive opener
    // starts at q, so the run stops before it. Its match is taken at the next run's start, which
    // records a text token's over-read.
    emit(`  function lxTextStopAt(q) {`);
    emit(`    const c = source.charCodeAt(q);`);
    for (const t of c.textTokens) {
      // (inside an inert element only its own text tokens stop a run)
      const cond = [...(c.inert && !c.inert.textTokens.includes(t.name) ? [`templateStack[templateStack.length - 1] < 1073741824`] : []), unitIn('c', t.first), ...(t.after ? [`((b) => ${unitIn('b', t.after)})(source.charCodeAt(q - 1))`] : [])].join(' && ');
      emit(`    if (${cond}) { ${t.re}.lastIndex = q; if (${t.re}.test(source)) return true; }`);
    }
    if (c.dirs) emit(`    if (${unitIn('c', dirFirst(c.dirs))} && lxDirAt(q, LX_DIR_OPEN, false) >= 0) return true;`);
    emit(`    return false;`);
    emit(`  }`);
  }
  if (c.dirs) {
    const x = c.dirCtx!;
    // code trivia after a directive literal: whitespace and the grammar's skip tokens (a failed
    // skip attempt's read is recorded as the scan matcher's)
    emit(`  function lxTrivia(p) {`);
    emit(`    for (;;) {`);
    emit(`      LX_WS.lastIndex = p; const w = LX_WS.exec(source); if (w !== null) p += w[0].length;`);
    emit(`      if (p >= n) return p;`);
    emit(`      const c = source.charCodeAt(p);`);
    emit(`      let moved = false;`);
    for (const s of x.skips) emit(`      if (!moved && ${unitIn('c', s.first)}) { ${s.re}.lastIndex = p; const m = ${s.re}.exec(source); if (m !== null && m[0].length > 0) { p += m[0].length; moved = true; } }`);
    emit(`      if (!moved) return p;`);
    emit(`    }`);
    emit(`  }`);
    // A directive literal of \`tab\` at q (after blanks, with \`lead\`), not running on into an
    // identifier, followed by one of its required literal sequences (trivia between): its index,
    // or -1. What it read is recorded (a comment in the trivia can reach the end of the file).
    emit(`  function lxDirAt(q, tab, lead) {`);
    emit(`    let p0 = q;`);
    emit(`    if (lead) { LX_WS.lastIndex = q; const w = LX_WS.exec(source); if (w !== null) p0 += w[0].length; }`);
    emit(`    let far = p0 + 1, hit = -1;`);
    emit(`    for (let i = 0; i < tab.length && hit < 0; i++) {`);
    emit(`      const d = tab[i];`);
    emit(`      if (!source.startsWith(d[0], p0)) continue;`);
    emit(`      const e = p0 + d[0].length;`);
    emit(`      if (e + 1 > far) far = e + 1;`);
    emit(`      if (d[1] === 1 && e < n && lxIdCont(source.charCodeAt(e))) continue;`);
    emit(`      for (const nx of d[2]) {`);
    emit(`        let p = e, ok = true;`);
    emit(`        for (const [l, w] of nx) {`);
    emit(`          p = lxTrivia(p);`);
    emit(`          if (p + l.length + 1 > far) far = p + l.length + 1;`);
    emit(`          if (!source.startsWith(l, p) || (w !== 0 && p + l.length < n && lxIdCont(source.charCodeAt(p + l.length)))) { ok = false; break; }`);
    emit(`          p += l.length;`);
    emit(`        }`);
    emit(`        if (ok) { hit = i; break; }`);
    emit(`      }`);
    emit(`    }`);
    emit(`    return hit;`);
    emit(`  }`);
    // A body's closer was just pushed: a continuation after it returns the frame to a head (the
    // ordinary scan lexes it and what follows as code); otherwise the directive ends.
    emit(`  function lxDirAfterBody(top) {`);
    emit(`    if (lxDirAt(pos, LX_DIR_CONT, true) >= 0) templateStack[top] = 14 | ((parenHeadStack.length + 1) << 4);`);
    emit(`    else templateStack.pop();`);
    emit(`  }`);
  }
  // A tag ended (its tagClose or self-close token was just pushed): an open tag adds an open
  // element, a close tag removes one; at none the frame pops and that token is a value.
  if (c.inert) emitInertHelpers(emit, el, c);
  emit(`  function ${c.inert ? 'lxTagEnd0' : 'lxTagEnd'}(selfClosed) {`);
  emit(`    const top = templateStack.length - 1, fr = templateStack[top];`);
  if (el.entry !== 'root') emit(`    let count = fr >> 4;`);
  if (el.rawText?.length) emit(`    const opened = !selfClosed && ((fr >> 2) & 3) === 1;`);
  if (el.entry === 'root' && rootRaw.length) {
    // the root frame never pops; with its own raw list it counts the open elements (above bit 4): a
    // named open tag that is not void and not self-closed opens one, a named close tag closes one.
    // An open tag at count 0 is decided by the root's list, deeper ones by the region's.
    const mark = c.punctIs!('tokN - 2', [el.closeMarker]), named = el.voidTags ? `(tkK[at] === ${c.kOf(el.tagName!)} || tkK[at] === ${c.kOf(el.voidTags.token)})` : `tkK[at] === ${c.kOf(el.tagName!)}`;
    emit(`    const sub = (fr >> 2) & 3, at = lxTagAt[top] + sub;`);
    emit(`    let count = fr >> 4;`);
    emit(`    templateStack[top] = (count << 4) | 2;`);
    emit(`    tagAngle = 0;`);
    emit(`    if (at >= tokN - 1 || !${named}) return;`);
    emit(`    if (sub === 2) { if (count > 0) templateStack[top] = ((count - 1) << 4) | 2; return; }`);
    if (el.voidTags) emit(`    if (tkK[at] === ${c.kOf(el.voidTags.token)}) return;`);
    if (el.rawText?.some(r => r.ignoreSelfClose)) {
      // a raw-text name that ignores a self-close: the closeMarker before its tagClose is no token
      // (at any depth, as the portable frame step skips it), so the tag is not self-closed
      const fold = el.rawText.some(r => r.ignoreSelfClose && r.ignoreCase);
      emit(`    if (${mark} && LX_RAW_NO_SELF.has(source.slice(tkOff[at] - lexSrcBase, tkEnd[at] - lexSrcBase)${fold ? '.toLowerCase()' : ''})) {`);
      emit(`      const a = tokN - 2, b = tokN - 1;`);
      emit(`      tkK[a] = tkK[b]; tkT[a] = tkT[b]; tkOff[a] = tkOff[b]; tkEnd[a] = tkEnd[b]; tkFl[a] = tkFl[b]; tkDp[a] = tkDp[b]; tkPd[a] = tkPd[b];`);
      emit(`      tokN--;`);
      emit(`    }`);
    }
    emit(`    if (count === 0) { if (!(${mark})) { templateStack[top] = (1 << 4) | 2; lxRootRaw(top, at); } return; }`);
    emit(`    if (${mark}) return;`);
    emit(`    templateStack[top] = ((count + 1) << 4) | 2;`);
    if (el.rawText?.length) emit(`    lxRawText(top);`);
    emit(`    return;`);
  } else if (el.entry === 'root') {
    // the root frame never pops: it holds no count (a void or optional-end element has no close tag)
    emit(`    templateStack[top] = 2;`);
  } else {
    emit(`    if (!selfClosed) count += ((fr >> 2) & 3) === 1 ? 1 : -1;`);
    emit(`    if (count <= 0) { templateStack.pop(); tkFl[tokN - 1] |= 16; }`);
    emit(`    else templateStack[top] = (count << 4) | 2;`);
  }
  emit(`    tagAngle = 0;`);
  if (el.rawText?.length) emit(`    if (opened) lxRawText(top);`);
  emit(`  }`);
  if (el.entry === 'root' && rootRaw.length) {
    // the root's list: the first entry holding the name decides; its body runs to tagOpen +
    // closeMarker + the name (exact), unless its attribute condition holds
    const close = el.tagOpen + el.closeMarker;
    emit(`  function lxRootRaw(top, at) {`);
    emit(`    const name = source.slice(tkOff[at] - lexSrcBase, tkEnd[at] - lexSrcBase);`);
    emit(`    for (const [tags, k, cond] of LX_ROOT_RAW) {`);
    emit(`      if (tags !== '*' && !tags.includes(name)) continue;`);
    if (rootRaw.some(r => r.unlessAttribute)) emit(`      if (cond === 1 && lxRootAttrHolds(at)) return;`);
    emit(`      let end = source.indexOf(${c.J!(close)} + name, pos);`);
    emit(`      if (end < 0) end = n;`);
    emit(`      if (end > pos) { templateStack.push(3); tkPush(k, 0, pos, end); templateStack.pop(); pos = end; }`);
    emit(`      return;`);
    emit(`    }`);
    emit(`  }`);
    if (rootRaw.some(r => r.unlessAttribute)) {
      // ElementRegion.root.rawText unlessAttribute, over the tag's tokens after its name (the last
      // is its tagClose): an attribute is a token of the name's text not touching the one before
      // it, followed by the assign (its value: the next token, whole), a token it does not touch,
      // or the closeMarker / tagClose (no value)
      const eq = (i: string) => c.punctIs!(i, [attributeAssignOf(el)!]), endish = (i: string) => c.punctIs!(i, [el.closeMarker, el.tagClose]);
      emit(`  function lxRootAttrHolds(at) {`);
      emit(`    let st = 0, found = false, bad = false, pe = tkEnd[at];`);
      emit(`    const txt = (j) => source.slice(tkOff[j] - lexSrcBase, tkEnd[j] - lexSrcBase);`);
      emit(`    const value = (v) => { found = true; if (v === null ? !LX_ROOT_NULL : !LX_ROOT_VALUES.has(v)) bad = true; };`);
      emit(`    for (let j = at + 1; j < tokN; j++) {`);
      emit(`      if (st === 2) { value(j === tokN - 1 ? null : txt(j)); st = 0; pe = tkEnd[j]; continue; }`);
      emit(`      if (st === 1) {`);
      emit(`        if (${eq('j')}) { st = 2; pe = tkEnd[j]; continue; }`);
      emit(`        if (tkOff[j] === pe && !${endish('j')}) { st = 0; pe = tkEnd[j]; continue; }`);
      emit(`        value(null); st = 0;`);
      emit(`      }`);
      emit(`      if (tkOff[j] !== pe && txt(j) === LX_ROOT_ATTR) st = 1;`);
      emit(`      pe = tkEnd[j];`);
      emit(`    }`);
      emit(`    return found ? !bad : LX_ROOT_NULL;`);
      emit(`  }`);
    }
  }
  if (el.rawText?.length) {
    // An open tag just ended: when its name (the token after its tagOpen, if that is not the
    // tagClose itself) is a raw-text name, the body up to tagOpen + closeMarker + name is ONE raw
    // token, pushed inside a raw frame (kind 3) and popped after it; the close tag is lexed next,
    // in the children, as any close tag.
    const close = el.tagOpen + el.closeMarker;
    emit(`  function lxRawText(top) {`);
    emit(`    const i = lxTagAt[top] + 1;`);
    emit(`    if (i >= tokN - 1) return;`);
    emit(`    const name = source.slice(tkOff[i] - lexSrcBase, tkEnd[i] - lexSrcBase);`);
    emit(`    let k = LX_RAW_EXACT.get(name), end = -1;`);
    if (el.rawText.some(r => r.unlessBodyStarts !== undefined)) {
      // the body-start condition under which this name's body is ordinary children
      emit(`    const ux = k !== undefined ? LX_RAW_UNLESS_EXACT.get(name) : LX_RAW_UNLESS_FOLD.get(name.toLowerCase());`);
      emit(`    if (ux !== undefined) { ux.lastIndex = pos; if (ux.test(source)) return; }`);
    }
    emit(`    if (k !== undefined) end = source.indexOf(${J(close)} + name, pos);`);
    emit(`    else {`);
    emit(`      k = LX_RAW_FOLD.get(name.toLowerCase());`);
    emit(`      if (k === undefined) return;`);
    emit(`      const re = LX_RAW_FOLD_END.get(name.toLowerCase());`);
    emit(`      end = source.indexOf(${J(close)}, pos);`);
    emit(`      while (end >= 0) { re.lastIndex = end + ${close.length}; if (re.test(source)) break; end = source.indexOf(${J(close)}, end + 1); }`);
    emit(`    }`);
    if (el.rawText.some(r => r.ignoreSelfClose)) {
      // a closeMarker right before this open tag's tagClose is no token (\`<script/>\` opens script data)
      const fold = el.rawText.some(r => r.ignoreSelfClose && r.ignoreCase);
      emit(`    if (LX_RAW_NO_SELF.has(${fold ? 'name.toLowerCase()' : 'name'}) && tokN >= 2 && tkK[tokN - 2] === K_PUNCT && tkT[tokN - 2] === ${c.puT(el.closeMarker)}) {`);
      emit(`      const a = tokN - 2, b = tokN - 1;`);
      emit(`      tkK[a] = tkK[b]; tkT[a] = tkT[b]; tkOff[a] = tkOff[b]; tkEnd[a] = tkEnd[b]; tkFl[a] = tkFl[b]; tkDp[a] = tkDp[b]; tkPd[a] = tkPd[b];`);
      emit(`      tokN--;`);
      emit(`    }`);
      if (el.rawText.some(r => r.ignoreSelfClose && !!r.ignoreCase) && el.rawText.some(r => r.ignoreSelfClose && !r.ignoreCase)) throw new Error('elements.rawText: ignoreSelfClose on declarations of both cases is not carried');
    }
    emit(`    if (end < 0) end = n;`);
    emit(`    if (end > pos) { templateStack.push(3); tkPush(k, 0, pos, end); templateStack.pop(); pos = end; }`);
    emit(`  }`);
  }
}

// The element text frame at the top of the stack: children text, or the tag delimiters.
// Anything else in a tag falls through to the ordinary scan (no regex there: prevIsValue).
function emitElementFrame(emit: (s?: string) => void, el: ElementRegion, c: ElementCtx) {
  const sw = (lit: string, at = 'pos') => c.startsWithExpr('source', at, lit, at === 'pos' ? 'cc' : undefined);
  const L = el.tagOpen.length, LC = el.tagOpen.length + el.closeMarker.length;
  const LS = el.closeMarker.length + el.tagClose.length, LH = el.hole?.open.length ?? 0;
  // entering a tag: its name position is the next token's (ElementRegion.tagName)
  const nameAt = el.tagName !== undefined ? ' lxNameAt = tokN;' : '';
  const rootRaw = el.entry === 'root' && !!el.root?.rawText?.length;
  // the close tag: one token, or (no closeTag token) its two literals
  const pushClose = el.closeTag !== undefined ? `tkPush(${c.kOf(el.closeTag)}, 0, pos, pos + ${LC});`
    : `tkPush(K_PUNCT, ${c.puT(el.tagOpen)}, pos, pos + ${L}); tkPush(K_PUNCT, ${c.puT(el.closeMarker)}, pos + ${L}, pos + ${LC});`;
  emit(`    if (templateStack.length > 0 && (templateStack[templateStack.length - 1] & 3) === 2) {`);
  emit(`      const top = templateStack.length - 1, fr = templateStack[top], sub = (fr >> 2) & 3;`);
  const ts = el.tagStart !== undefined ? ` && lxTagStart(source, pos + ${L})` : '';
  const D = c.dirs, LHC = el.hole?.close.length ?? 0;
  // a directive body (sub-state 3, count 0) is children; in it a tag opens a frame of its own
  emit(D ? `      if (sub === 0 || (sub === 3 && (fr >> 4) === 0)) {` : `      if (sub === 0) {`);
  for (const t of c.textTokens) {
    // a text token at the run's start (after a tag, a hole, another text token or a text run
    // that stopped before it): tried before the tag test, since one may begin with the tagOpen
    // (HTML's `<!--`)
    emit(`        if (${c.inert && !c.inert.textTokens.includes(t.name) ? 'fr < 1073741824 && ' : ''}${unitIn('cc', t.first)}) {`);
    emit(`          ${t.re}.lastIndex = pos;`);
    emit(`          const xm = ${t.re}.exec(source);`);
    emit(`          if (xm !== null && xm[0].length > 0) {`);
    if (t.skip) {
      emit(`            if (/[\\n\\r\\u2028\\u2029]/.test(xm[0])) pendingNl = true;`);
      emit(`            pos += xm[0].length;`);
    } else {
      emit(`            tkPush(${t.k}, 0, pos, pos + xm[0].length);`);
      emit(`            pos += xm[0].length;`);
    }
    emit(`            continue;`);
    emit(`          }`);
    emit(`        }`);
  }
  emit(`        if (${sw(el.tagOpen)}${ts}) {`);
  if (D) {
    // a close tag in a body closes no element of it: a frame of its own that pops at its tagClose
    emit(`          if (sub === 3) {`);
    emit(`            const close = ${c.startsWithExpr('source', `pos + ${L}`, el.closeMarker)};`);
    emit(`            templateStack.push(close ? 10 : 6);`);
    if (el.rawText?.length) emit(`            if (!close) lxTagAt[templateStack.length - 1] = tokN;`);
    emit(`            if (close) { ${pushClose} pos += ${LC}; }`);
    emit(`            else { tkPush(K_PUNCT, ${c.puT(el.tagOpen)}, pos, pos + ${L}); pos += ${L}; }`);
    emit(`            tagAngle = 0;`);
    emit(`            continue;`);
    emit(`          }`);
  }
  emit(`          if (${c.startsWithExpr('source', `pos + ${L}`, el.closeMarker)}) {`);
  // (the root's own raw list counts a close tag's element: its name follows the closeMarker)
  if (rootRaw || c.inert) emit(`            lxTagAt[top] = tokN;`);
  emit(`            ${pushClose}`);
  emit(`            pos += ${LC}; templateStack[top] = fr | 8; tagAngle = 0;${nameAt}`);
  emit(`            continue;`);
  emit(`          }`);
  if (el.rawText?.length || rootRaw || c.inert) emit(`          lxTagAt[top] = tokN;`);
  emit(`          tkPush(K_PUNCT, ${c.puT(el.tagOpen)}, pos, pos + ${L});`);
  // (an open tag outside an inert element that carries the inert attribute: its attributes are the inert ones)
  emit(`          pos += ${L}; templateStack[top] = fr | 4${c.inert ? ' | (fr < 1073741824 && lxInertTag(pos) ? 1073741824 : 0)' : ''}; tagAngle = 0;${nameAt}`);
  emit(`          continue;`);
  emit(`        }`);
  if (el.hole) {
    emit(`        if (${sw(el.hole.open)}) {`);
    emit(`          templateStack.push(1);`);
    emit(`          tkPush(K_PUNCT, ${c.tOf!(el.hole.open)}, pos, pos + ${LH});`);
    emit(`          pos += ${LH};`);
    emit(`          continue;`);
    emit(`        }`);
  }
  if (D) {
    // a body's closer; then a continuation, or the directive's end
    emit(`        if (sub === 3 && ${sw(el.hole!.close)}) {`);
    emit(`          tkPush(K_PUNCT, ${c.tOf!(el.hole!.close)}, pos, pos + ${LHC});`);
    emit(`          pos += ${LHC};`);
    emit(`          lxDirAfterBody(top);`);
    emit(`          continue;`);
    emit(`        }`);
    // a directive opener: its frame (a head, lexed as code) is pushed before its token, which the
    // ordinary scan then lexes in it (a word literal is a keyword of a scanned token, as in code);
    // a code block opener pushes an element hole
    emit(`        if (${unitIn('cc', dirFirst(D))}) {`);
    emit(`          const d = lxDirAt(pos, LX_DIR_OPEN, false);`);
    emit(`          if (d >= 0) {`);
    emit(`            templateStack.push(LX_DIR_OPEN[d][1] === 2 ? 1 : 14 | ((parenHeadStack.length + 1) << 4));`);
    emit(`            continue;`);
    emit(`          }`);
    emit(`        }`);
  }
  if (el.typeParameters?.signature) {
    // The text of `<Name>` opened from code: where the guess (or the parser's demand) reads a type-parameter
    // list there, the element's frame goes and the text is code; its three tokens are the same in both.
    emit(`        if (sub === 0 && tkK[tokN - 1] === K_PUNCT && tkEnd[tokN - 1] === pos + srcBase && tokN >= 3 && tkT[tokN - 1] === ${c.tOf!(el.tagClose)} && tkT[tokN - 3] === ${c.tOf!(el.tagOpen)} && tkK[tokN - 3] === K_PUNCT && tkK[tokN - 2] === ${c.kOf(c.tokens!.find((t) => t.identifier)!.name)}`);
    emit(`          && (top === 0 || (templateStack[top - 1] & 3) !== 2)) {`);
    emit(`          const o = tkOff[tokN - 3] - srcBase;`);
    emit(`          if (lexForced !== null && lexForced.has(o) ? !lexForced.get(o) : lxSigGuess(pos)) { templateStack.pop(); continue; }`);
    emit(`        }`);
  }
  if (el.text !== undefined && el.tagStart === undefined && !c.textTokens.length && !D) {
    emit(`        LX_EL_TEXT.lastIndex = pos;`);
    emit(`        const tm = LX_EL_TEXT.exec(source);`);
    emit(`        if (tm !== null && tm[0].length > 0) {`);
    emit(`          const _e = pos + tm[0].length;`);
    emit(`          tkPush(${c.kOf(el.text)}, 0, pos, _e);`);
    emit(`          pos = _e;`);
    emit(`          continue;`);
    emit(`        }`);
  } else if (el.text !== undefined) {
    // the text run: runs of the text token's class, joined by every tagOpen that opens no tag
    // (\`tagStart\`), up to the first text token after its first unit
    emit(`        let _e = pos;`);
    emit(`        for (;;) {`);
    emit(`          LX_EL_TEXT.lastIndex = _e;`);
    emit(`          const tm = LX_EL_TEXT.exec(source);`);
    // a text token can stop a run of the class only at a unit both share: tokens whose first units
    // are outside the class (HTML's \`<!--\`) are tried at the run's start and at a joined tagOpen only
    const inRun = c.textStopInRun;
    if (inRun || D) {
      emit(`          const _r = tm !== null ? _e + tm[0].length : _e;`);
      emit(`          let q = _e > pos ? _e : pos + 1;`);
      emit(`          while (q < _r && !lxTextStopAt(q)) q++;`);
      emit(`          if (q < _r) { _e = q; break; }`);
      emit(`          _e = _r;`);
    } else emit(`          if (tm !== null) _e += tm[0].length;`);
    if (el.tagStart !== undefined) emit(`          if (${sw(el.tagOpen, '_e')} && !lxTagStart(source, _e + ${L})${c.textTokens.length || D ? ` && !(_e > pos && lxTextStopAt(_e))` : ''}) { _e += ${L}; continue; }`);
    emit(`          break;`);
    emit(`        }`);
    emit(`        if (_e > pos) {`);
    emit(`          tkPush(${c.kOf(el.text)}, 0, pos, _e);`);
    emit(`          pos = _e;`);
    emit(`          continue;`);
    emit(`        }`);
  }
  // without a text token the children are code: anything else falls through to the ordinary scan
  if (D) {
    // a directive head (sub-state 3, count = its paren depth + 1): code, by the ordinary scan; a
    // hole opener at that depth opens the body, a deeper one an element hole
    emit(`      } else if (sub === 3) {`);
    emit(`        if (${sw(el.hole!.open)}) {`);
    emit(`          if (parenHeadStack.length === (fr >> 4) - 1) templateStack[top] = 14; else templateStack.push(1);`);
    emit(`          tkPush(K_PUNCT, ${c.tOf!(el.hole!.open)}, pos, pos + ${LH});`);
    emit(`          pos += ${LH};`);
    emit(`          continue;`);
    emit(`        }`);
  }
  emit(`      } else {`);
  if (el.tagName !== undefined) {
    // the tag-name position (right after tagOpen, or tagOpen closeMarker): the tagName token alone,
    // by its own pattern; where it does not match the tag has no name and goes on as anywhere in a
    // tag (a closeMarker keeps the position: the ordinary scan lexes it)
    emit(`        if (lxNameAt === tokN) {`);
    emit(`          LX_EL_NAME.lastIndex = pos;`);
    emit(`          const nm = LX_EL_NAME.exec(source);`);
    emit(`          if (nm !== null && nm[0].length > 0) { const _e = pos + nm[0].length; tkPush(${c.kOf(el.tagName)}, 0, pos, _e); pos = _e; continue; }`);
    emit(`          if (!(${c.startsWithExpr('source', 'pos', el.closeMarker, 'cc')})) lxNameAt = -1;`);
    emit(`        }`);
  }
  if (c.tagBlank) {
    // a tag's whitespace when its own tokens take some of the engine's (grammar-analysis.ts tagBlankOf)
    const blank = (v: string) => c.tagBlank!.map(([a, b]) => (a === b ? `${v} === ${a}` : `(${v} >= ${a} && ${v} <= ${b})`)).join(' || ');
    emit(`        if (${blank('cc')}) {`);
    emit(`          let wc = cc;`);
    emit(`          do { if (wc === 10 || wc === 13) pendingNl = true; pos++; wc = source.charCodeAt(pos); } while (${blank('wc')});`);
    emit(`          continue;`);
    emit(`        }`);
  }
  if (c.inert) {
    // a tag of an inert element: its attributes are read with the inert attribute rule's tokens (InertPlan.tagTokens),
    // tried before the region's tag tokens and the ordinary scan
    const guard = [`fr >= 1073741824`, `tagAngle === 0`, ...(c.tagBlank ? [] : [`!(cc === 32 || (cc >= 9 && cc <= 13) || (cc > 127 && lxNonAsciiWs(cc)))`]), ...(el.tagName !== undefined ? [`lxNameAt !== tokN`] : [])];
    emit(`        if (${guard.join(' && ')}) {`);
    c.inert.tagTokens.forEach((e, i) => {
      const cond = e.after === undefined ? '' : `if (tokN > 0 && ${c.punctIs!('tokN - 1', [e.after])}) `;
      emit(`          ${cond}{ LX_EL_INERT_${i}.lastIndex = pos; const gm = LX_EL_INERT_${i}.exec(source);`);
      // (one of the region's own tag tokens carries the literal id it carries in any tag)
      const kw = c.tagKw![(el.tagTokens ?? []).findIndex((t) => (typeof t === 'string' ? t : t.token) === e.token)];
      emit(`            if (gm !== null && gm[0].length > 0) { const _e = pos + gm[0].length; tkPush(${c.kOf(e.token)}, ${kw ? 'lexKwT(source, pos, _e)' : '0'}, pos, _e); pos = _e; continue; } }`);
    });
    emit(`        }`);
  }
  // a tag's own tokens (outside type arguments, after whitespace, not at the tag-name position):
  // tried in order before the ordinary scan; an \`after\` entry only right after its literal
  if (el.tagTokens?.length) {
    const guard = [`tagAngle === 0`, ...(c.tagBlank ? [] : [`!(cc === 32 || (cc >= 9 && cc <= 13) || (cc > 127 && lxNonAsciiWs(cc)))`]), ...(el.tagName !== undefined ? [`lxNameAt !== tokN`] : [])];
    emit(`        if (${guard.join(' && ')}) {`);
    el.tagTokens.forEach((e, i) => {
      const name = typeof e === 'string' ? e : e.token;
      // an \`inner\` entry: the literal is the last token, and the token before it touches it and is a name's piece
      // (innerTagTokenPlan)
      const cond = typeof e === 'string' ? '' : e.inner
        ? (({ notAfter, values }) => `if (tokN >= 2 && ${c.punctIs!('tokN - 1', [e.after])} && tkEnd[tokN - 1] === pos && tkEnd[tokN - 2] === tkOff[tokN - 1] && !${c.punctIs!('tokN - 2', notAfter)}${values.map((v) => ` && tkK[tokN - 2] !== ${c.kOf(v)}`).join('')}) `)(innerTagTokenPlan(el, c.tokens!, e))
        : `if (tokN > 0 && ${c.punctIs!('tokN - 1', [e.after])}) `;
      emit(`          ${cond}{ LX_EL_TAG_${i}.lastIndex = pos; const gm = LX_EL_TAG_${i}.exec(source);`);
      emit(`            if (gm !== null && gm[0].length > 0) { const _e = pos + gm[0].length; tkPush(${c.kOf(name)}, ${c.tagKw![i] ? 'lexKwT(source, pos, _e)' : '0'}, pos, _e); pos = _e; continue; } }`);
    });
    emit(`        }`);
  }
  if (el.selfClose !== undefined) {
    emit(`        if (sub === 1 && tagAngle === 0 && ${c.startsWithExpr('source', 'pos', el.closeMarker + el.tagClose, 'cc')}) {`);
    emit(`          tkPush(${c.kOf(el.selfClose)}, 0, pos, pos + ${LS});`);
    emit(`          pos += ${LS};`);
    emit(`          lxTagEnd(true);`);
    emit(`          continue;`);
    emit(`        }`);
  }
  emit(`        if (${sw(el.tagClose)}) {`);
  emit(`          tkPush(K_PUNCT, ${c.puT(el.tagClose)}, pos, pos + ${el.tagClose.length});`);
  emit(`          pos += ${el.tagClose.length};`);
  emit(`          if (tagAngle > 0) tagAngle--; else lxTagEnd(false);`);
  emit(`          continue;`);
  emit(`        }`);
  // a root region's tags are not code: a tagOpen in one is lexed by the ordinary scan (no type
  // arguments, no element as an attribute value)
  if (c.tagOpenInTag) {
    emit(`        if (${sw(el.tagOpen)}${ts}) {`);
    // after the attribute assign an element is a value (`a=<b/>`); elsewhere type arguments
    emit(`          const nested = tokN > 0 && ${c.punctIs!('tokN - 1', ['='])};`);
    emit(el.rawText?.length ? `          if (nested) { templateStack.push(6); lxTagAt[templateStack.length - 1] = tokN; } else tagAngle++;` : `          if (nested) templateStack.push(6); else tagAngle++;`);
    emit(`          tkPush(K_PUNCT, ${c.puT(el.tagOpen)}, pos, pos + ${L});`);
    emit(`          pos += ${L};`);
    emit(`          if (nested) tagAngle = 0;`);
    emit(`          continue;`);
    emit(`        }`);
  }
  if (el.hole) {
    emit(`        if (tagAngle === 0 && ${sw(el.hole.open)}) {`);
    emit(`          templateStack.push(1);`);
    emit(`          tkPush(K_PUNCT, ${c.tOf!(el.hole.open)}, pos, pos + ${LH});`);
    emit(`          pos += ${LH};`);
    emit(`          continue;`);
    emit(`        }`);
  }
  emit(`      }`);
  emit(`    }`);
}
