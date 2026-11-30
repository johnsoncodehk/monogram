// The TypeScript Target for parser-ir. Renders the language-agnostic ParserIR into a
// self-contained TS parser: a char-class/string/comment lexer, a backtracking recursive-
// descent core, a Pratt expression engine (prefix + binary precedence + mixfix call/member/
// index LEDs), and a CST→JSON printer over stdin. It is the reference rendering — its CST
// is checked byte-for-byte against the interpreter (createParser), so a divergence in the
// portable logic surfaces here before Go/Rust are compiled.
import { INDENT_ERRORS, INDENT_LEX_FN, TOK_COMMENT, TOK_FLOW, hardLexTest } from '../ir/indent-family.ts';
import { type ParserIR, type RdRule, type PrattRule, type NodeCap, type NudRef, type Step, type Alt, type LexTok, type NewlineCfg, type FirstSig, type Guard, type Dispatch, type LexFirstBytes, type LexIdPlan, type ReusePlan, type ShapeInhVal, type AssignTargetsIR } from '../ir/parser-ir.ts';
import { MK_OPS, hasCtxSteps, measureOn, pickShell, prattTail, hasRebind, nudLowForm, demandTwinCond, demandLids, DEFER_SHIFT, blockBody, elementBraceSteps, elementSkipsText, regionKids, portableIR, sepDelimLid, buildLexDispatchPlan, lexTokFirstBytes, punctFirstBytes, buildLexIdPlan, buildLidPrefilter, lidOf, lidDeltaTable, ctxWordLids, ctxWordBits, ctxWord, kidOf, lidFlagTable, kidFlagTable, groupByPreserveOrder, tokenSetBits, prattOpTables, OP_ROW, prattOpRow, binLeftOps, stepExpr, stepStmts, ruleShell, prattShell, entryShell, gtCompLit, compLeadLids, buildArenaIdPlan, withReservedRules, tplCookedUsed, tplCookedHoles, type PortableFacts, type StepLowering, type RuleLowering, type DispatchLowering, type PrattLowering, type CommitLowering } from '../ir/parser-ir.ts';
import type { ArmForm } from '../ir/assign-targets.ts';
import { ST_CAPPED, ST_FORM, ST_TAIL, ST_MK, RM_DIAGS, RM_ATT, RM_AMAX, RM_FAIL, RM_PROBE, RM_SP, nativeCases, shorterDispatch } from '../ir/recovery-family.ts';
import type { EmitOptions } from './target.ts';
import type { Grammar } from '../grammar/types.ts';
import type {
  ShapeSpec, ShapeIR, FieldBind, FieldDecl, NodeShape, ChoiceShape, ChoiceArm,
  RuleShape, TokenLeafPolicy, ShapeIRRule, CustomShape, KeepShape,
} from '../shape/v1/shape-schema.ts';
import { validateShapeOrThrow } from '../shape/v1/shape-validate.ts';
import { defineParserTarget, type SharedAlgorithms } from './define-parser-target.ts';
import { ATOM, COMPARISON, findAnyName, isNum, isOpt, isRec, isRecList, isValList, isValTy, recName, type BinOp, type Lowering, type R, type Ty } from '../ir/algo-ir.ts';
import type { ShapePlan } from '../shape/shape-plan.ts';
import { cookTable } from '../shape/shape-cook.ts';
import { type TextUnits, unitLen } from '../grammar/text-units.ts';
import { dropUnreferenced } from './js-unreferenced.ts';

export type { ShapeSpec, ShapeIR } from '../shape/v1/shape-schema.ts';

const J = (v: unknown) => JSON.stringify(v);
// TS strings are indexed by UTF-16 code unit: every offset and length printed here is in those units.
const UNITS: TextUnits = 'utf16';
const tlen = (text: string): number => unitLen(text, UNITS);

// Boolean expr testing whether the buffered token t starts branch i (FIRST set membership).
const firstCond = (f: FirstSig, t: string, ids: LexIdPlan) => f
  ? `(${f.lits.map((l) => `${t}.lid === ${lidOf(ids, l)}`).join(' || ') || 'false'} || ${f.toks.map((k) => `${t}.kid === ${kidOf(ids, k)}`).join(' || ') || 'false'})`
  : 'false';
// A longest-match candidate's Guard (parser-ir.ts) over the buffered token t, as conditions;
// keyed: the candidate is reached through its Dispatch key, which already tested the first token.
const guardCond = (g: Guard, t: string, keyed: boolean): string[] =>
  g === null ? [] : [...(keyed || g.first === null ? [] : [`inSet(${g.first.id}, ${t})`]), ...(g.second !== null ? [`secondIn(${g.second.id})`] : []),
    ...g.lead.map((l) => { const inS = l.ctx ? `(inSet(${l.set}, ${t}) || inCtxWords(${t}))` : `inSet(${l.set}, ${t})`; return l.is ? inS : `!${inS}`; }),   // its lead tests (LeadTest) on t
    // Guard.pairs, spelled in place: as a pairIn helper (Rust's spelling) the V8 block count rose
    // (typescript.d.ts +0.21%, checker.ts +0.06%: each test one more function entry).
    ...(g.pairs ?? []).map((x) => `(!inSet(${x.when.id}, ${t}) || secondIn(${x.second.id}))`)];   // Guard.pairs
// `if (<conds>) <body>` as one statement (just the body when there is no condition).
const ifTs = (conds: string[], body: string) => (conds.length ? `  if (${conds.join(' && ')}) ${body}` : `  ${body}`);
// A candidate list's Dispatch over the buffered token t: arm(i, keyed) is candidate i's statement.
// nilable: t may be null (no token left), which no key matches.
const dispatchTsL = (t: string): DispatchLowering => ({
  sw: (by, cases) => `  switch (${t}.${by}) {\n${cases.map((c) => `  case ${c.key}:\n${c.arms.join('\n')}\n  break;`).join('\n')}\n  }`,
  nil: (sw) => `  if (${t} !== null) {\n${sw}\n  }`,
});
// A Commit's switch (parser-ir.ts commitWalk) over the buffered token t.
const commitSwTs = (t: string): CommitLowering => ({
  sw: (by, cases, dflt) => `  switch (${t}.${by}) {\n${cases.map((c) => `  ${c.keys.map((k) => `case ${k}:`).join('')}${c.stmt ? `\n${c.stmt}` : ''}${c.ends ? '' : '\n  break;'}`).join('\n')}${dflt ? `\n  default:\n${dflt}` : ''}\n  }`,
  ifAll: ifTs,
  notAll: (conds) => `!(${conds.join(' && ')})`,
  pickDecl: '  let _c = 0;',
  pick: (n) => `{ _c = ${n}; }`,
  picked: (cases) => `  switch (_c) {\n${cases.map((c) => `  case ${c.n}:\n  ${c.stmt}`).join('\n')}\n  }`,
});
// A committed candidate's statement: `body` when conds hold, then `fail` (unless body always returns).
// With no condition the body's block is the statement's own (blockBody).
const commitTs = (conds: string[], body: string, fail: string, returns = false) =>
  `{ ${conds.length ? `if (${conds.join(' && ')}) ${body.startsWith('{') ? body : `{ ${body} }`}` : blockBody(body) ?? body}${conds.length || !returns ? ` ${fail}` : ''} }`;
// Whether candidate i, just ended at pos, beats the best so far: it ends past it, or — a Dispatch
// `ranked` candidate — ties it and was declared earlier. `bi` (the best one's index) is kept only
// in a list that has ranked candidates.
const beatsTs = (d: Dispatch, pos: string, i: number) => d.ranked.includes(i) ? `(${pos} > bestPos || ${pos} === bestPos && ${i} < bi)` : `${pos} > bestPos`;
const markTs = (d: Dispatch, i: number) => (d.marked.includes(i) ? ` bi = ${i};` : '');
const biTs = (d: Dispatch) => (d.ranked.length ? ', bi = -1' : '');
// How a step is printed: 'w' builds through the builder (onto the engine's child stack, see
// engineRuntime), 'r' only recognizes (ParserIR.forms: advances, builds nothing).
type Mode = 'w' | 'r';
// ── The two frames of a construct that may have to undo what it tried ──
// Every one is printed by one of these, so what a frame costs in the output is decided here. The
// checkpoint (position; when building, the child stack's height) and the undo back to it.
const ckptTs = (m: Mode) => `const sp = pos;${m === 'w' ? ' const bk = _n;' : ''}`;
const undoTs = (m: Mode) => `back(sp);${m === 'w' ? ' _n = bk;' : ''}`;
// BRANCH frame: one branch of an ordered choice (`alt`): it returns true from the choice when the
// branch matched, and undoes it when it did not.
const branchTs = (cond: string, m: Mode) => `{ ${ckptTs(m)} if (${cond}) return true; ${undoTs(m)} }`;
// CANDIDATE frame: one candidate of a longest-match list tried from `save`: when it matched and
// beats the best so far, `win` records it; either way the position goes back to `save` for the
// next candidate. Recognized, it has no children, and only its end can win. Building, its children
// go onto the child stack above the best so far (slot `c`); `win` finishes them into one slot
// there and `_keep(b, c)` moves it down to the list's slot `b`, over the best it beat; one that
// loses drops back to `c`.
const candTs = (d: Dispatch, i: number, m: Mode, cond: string, win: string) => m === 'r'
  ? `{ if (${cond} && pos > bestPos) bestPos = pos; back(save); }`
  : `{ const c = _n; if (${cond} && ${beatsTs(d, 'pos', i)}) { ${win} } else _n = c; back(save); }`;
// The typed-AST layer tries an rd rule's alternatives in declaration order, each under its Guard.
const astGuard = (r: RdRule, i: number): string => { const c = guardCond(r.altGuard[i]!, '_ft', false); return c.length ? `_ft !== null && ${c.join(' && ')}` : 'true'; };

/** Emit kid/lid lookup tables into generated lexer source. */
// indent: the grammar's Tok carries `fl` (an indent grammar's token flags beyond nl; mk_tok gives 0).
function renderIdTablesTS(ids: LexIdPlan, indent = false): string {
  const pf = buildLidPrefilter(ids, UNITS);
  const bitsLit = [...pf.firstByLenBits].join(', ');
  return `const KIND_STR: string[] = ${J(ids.kids)};
const _LIDS: string[] = ${J(ids.lids)};
const _KID_MAP = new Map<string, number>(KIND_STR.map((k, i) => [k, i]));
const _LID_MAP = new Map<string, number>(_LIDS.map((t, i) => [t, i]));
const _LID_MAX_LEN = ${pf.maxLen};
const _LID_KW = ${ids.kwLid};
const _LID_FIRST_BITS = new Uint8Array([${bitsLit}]);
function kid_of(kind: string): number { return _KID_MAP.get(kind) ?? 0; }
function lid_of(text: string): number {
  const n = text.length;
  if (n === 0 || n > _LID_MAX_LEN) return 0;
  // No literal has this (length, first unit) key ⇒ lid 0 (the bits hold every literal's key).
  const b0 = text.charCodeAt(0) & 255;
  if ((_LID_FIRST_BITS[n * 32 + (b0 >> 3)]! & (1 << (b0 & 7))) === 0) return 0;
  return _LID_MAP.get(text) ?? 0;
}
function tok_kind(t: Tok): string { return KIND_STR[t.kid]!; }
function tok_text(src: string, t: Tok): string { return src.slice(t.off, t.end); }
function mk_tok(off: number, end: number, nl: boolean, kid: number, lid: number): Tok { return { off, end, nl, kid, lid${indent ? ', fl: 0' : ''} }; }
`;
}

// The literal id of a token whose text is `text`, given the literals its kind can be
// (shared.tokenLiterals): 0 when it can be none.
const lidCallTs = (lits: string[], text: string): string => (lits.length === 0 ? '0' : `lid_of(${text})`);

// Whether a skipped token's text holds a line terminator (LF, CR, U+2028, U+2029), read in place.
const TS_HAS_LINE_TERM = `function lexHasLineTerm(s: string, a: number, b: number): boolean {
  for (let i = a; i < b; i++) { const c = s.charCodeAt(i); if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) return true; }
  return false;
}
`;

// A lexer error (relex-family.ts LexErr): recorded, and the step ends the lex: pos is the end of
// input, so the loop exits (with a type-parameter signature undecided, its head rewinds it).
const tsFail = (kind: string, off: string, end: string): string => `err = { kind: ${kind}, off: ${off}, end: ${end} }; pos = n; continue;`;
const TS_LEX_ERR = `type LexErr = { kind: number; off: number; end: number };
// The message of a lexer error.
function lexError(src: string, e: LexErr): Error {
  return new Error(e.kind === 0 ? 'Unexpected character at offset ' + e.off + ': \\'' + src[e.off] + '\\''
    : e.kind === 1 ? "Invalid identifier escape at offset " + e.off + ": '" + src.slice(e.off, e.end) + "'"
    : 'Unterminated template literal at offset ' + e.off);
}
// The tokens of src; a lexer error throws.
function lex(src: string): Tok[] {
  const [toks, err] = lexAll(src);
  if (err !== null) throw lexError(src, err);
  return toks;
}
`;
// No token begins here: the lex stops. A total lex (the emit option `recovery`: lexAll(src, true),
// total parsing's) records it as its last error and delivers the character as a token of no kind and no
// literal, which no rule accepts, so total parsing skips it with its diagnostic.
const tsUnexpected = (recovery: boolean, pushFn: string): string => (recovery
  ? `    if (total) {
      err = { kind: 0, off: pos, end: pos };
      const w = src.charCodeAt(pos) >= 0xd800 && src.charCodeAt(pos) <= 0xdbff && pos + 1 < n ? 2 : 1; ${pushFn}(pos, pos + w, 0, 0); pos += w; continue;
    }
    ${tsFail('0', 'pos', 'pos')}`
  : `    ${tsFail('0', 'pos', 'pos')}`);
// The recovery module's lexer takes `total` (default false: the strict entries lex as the default
// module does); its lexAll passes it on.
const tsTotalParam = (text: string): string => text
  .replace(/limit\?: number\): \{/g, 'limit?: number, total = false): {')
  .replace(/function lexAll\(src: string\): /g, 'function lexAll(src: string, total = false): ')
  .replace(/toks\)\.err\];/g, 'toks, undefined, total).err];');

// An unterminated token (a total lex; lex-family.ts openForm): where no token matched, its form,
// before punctuation; delivered as its kind, recorded as the lex's last error.
function openTok(ir: ParserIR, t: LexTok, shared: SharedAlgorithms, stateful: boolean, ids: LexIdPlan): string {
  const push = t.skip
    ? `if (lexHasLineTerm(src, pos, e)) pendingNl = true; `
    : `${stateful ? 'emit' : 'push'}(pos, e, ${kidOf(ids, t.name)}, ${lidCallTs(shared.tokenLiterals(ir, t, ids.lids.slice(1)), 'src.slice(pos, e)')}); `;
  return `    if (total) { const e = ${shared.openScanner(t.name)}(src, pos); if (e >= 0) { err = { kind: 4, off: pos, end: e }; ${push}pos = e; continue; } }`;
}

// One token at a dispatch site: the shared scanner says where it ends; the lexer records it.
function scanTok(ir: ParserIR, t: LexTok, shared: SharedAlgorithms, stateful: boolean, ids: LexIdPlan, rxTok: string | undefined, identLike: Set<string>, recovery: boolean): string {
  const name = t.name;
  // `emit(...)` threads the lexer state in stateful mode; a plain push otherwise. A skipped
  // token (comment) still records a newline it spans, so `sameLine` sees it.
  const kid = kidOf(ids, name);
  const push = t.skip
    ? `if (lexHasLineTerm(src, pos, e)) pendingNl = true; `
    : `${stateful ? 'emit' : 'push'}(pos, e, ${kid}, ${lidCallTs(shared.tokenLiterals(ir, t, ids.lids.slice(1)), 'src.slice(pos, e)')}); `;
  // Identifier(-prefixed) token: fold a trailing non-ASCII ID_Continue run into the match
  // (caf|é → café), mirroring the interpreter's uniIdentContReY extension (lexer.ts).
  // (Markup mode: after a tag's name every unit beyond ASCII is the attribute name's, MarkupPlan.)
  const ext = identLike.has(name) && !ir.markup ? 'e = lx_ext(src, e); ' : '';
  // An identifier whose escapes spell no IdentifierName is the lexer error -2 - e (lex-family.ts);
  // a total lex records it and delivers the identifier (its diagnostic: lexDiags).
  const escTotal = recovery ? `if (total) { e = -2 - e; err = { kind: 1, off: pos, end: e }; ${ext}${push}pos = e; continue; } ` : '';
  const escErr = identLike.has(name) ? ` if (e < -1) { ${escTotal}${tsFail('1', 'pos', '-2 - e')} }` : '';
  const scan = `{ let e = ${shared.scanner(name)}(src, pos); if (e >= 0) { ${ext}${push}pos = e; continue; }${escErr} }`;
  return rxTok !== undefined && name === rxTok ? `    if (!prevIsValue()) ${scan}` : `    ${scan}`;
}

function buildLexCandidates(
  ir: ParserIR, shared: SharedAlgorithms, stateful: boolean, ids: LexIdPlan, rxTok: string | undefined,
  punctLine: (p: string) => string, recovery: boolean,
): { codes: string[]; firsts: (LexFirstBytes | null)[] } {
  const identLike = new Set(ir.identLike);
  const codes: string[] = [];
  const firsts: (LexFirstBytes | null)[] = [];
  for (const t of shared.scannedTokens(ir)) {
    codes.push(scanTok(ir, t, shared, stateful, ids, rxTok, identLike, recovery));
    firsts.push(lexTokFirstBytes(t));
  }
  if (recovery) for (const t of shared.openTokens(ir)) {
    codes.push(openTok(ir, t, shared, stateful, ids));
    firsts.push(lexTokFirstBytes(t));
  }
  for (const p of ir.puncts) {
    codes.push(punctLine(p));
    firsts.push(punctFirstBytes(p));
  }
  return { codes, firsts };
}

/** Shared first-byte dispatch for all lexFrom variants in this target. */
// `heads`: per ASCII unit, code that runs first in that unit's arm (and nowhere else), for a test
// only that unit can pass (it tests its own prefix, so an arm shared with other units is safe); a
// unit no candidate starts with gets an arm of its own.
function renderLexByteDispatchTS(codes: string[], firsts: (LexFirstBytes | null)[], indent: string, heads: Map<number, string> = new Map()): string {
  const { arms, fallbackIndices } = buildLexDispatchPlan(firsts);
  const fallback = fallbackIndices.map((i) => codes[i]).join('\n');
  let switchArms = '';
  for (const [unit, code] of heads) if (!arms.some((a) => a.bytes.includes(unit))) switchArms += `${indent}    case ${unit}:\n${code}${indent}      break;\n`;
  for (const arm of arms) {
    switchArms += arm.bytes.map((b) => `${indent}    case ${b}:`).join('\n') + '\n';
    for (const b of arm.bytes) switchArms += heads.get(b) ?? '';
    switchArms += arm.indices.map((i) => codes[i]).join('\n') + '\n';
    switchArms += `${indent}      break;\n`;
  }
  return `${indent}if (c >= 128) {
${fallback}
${indent}} else {
${indent}  switch (c) {
${switchArms}${indent}  }
${indent}}`;
}

// Newline mode: every line break outside flow delimiters is a NEWLINE token spanning the break.
function newlineParts(nl: NewlineCfg, pushFn: string, ids: LexIdPlan): { state: string; stateFrom: string; table: string; ws: string; hooks: string } {
  return {
    state: `  let flowDepth = 0;
`,
    stateFrom: '',
    table: `const _FLOW_D: number[] = [${lidDeltaTable(ids, nl.flowOpen, nl.flowClose).join(', ')}];
`,
    ws: `    if (c === 32 || c === 9 || c === 11 || c === 12 || c === 160 || c === 5760 || (c >= 8192 && c <= 8202) || c === 8239 || c === 8287 || c === 12288 || c === 65279) {
      pos++;
      for (let d = src.charCodeAt(pos); d === 32 || d === 9 || d === 11 || d === 12 || d === 160 || d === 5760 || (d >= 8192 && d <= 8202) || d === 8239 || d === 8287 || d === 12288 || d === 65279; d = src.charCodeAt(pos)) pos++;
      continue;
    }
    if (c === 10 || c === 13) {   // LF/CR only — LS/PS fall through to the unexpected-character throw, matching the interpreter
      const s = pos;
      pos++; if (c === 13 && pos < n && src.charCodeAt(pos) === 10) pos++;
      if (flowDepth === 0) ${pushFn}(s, pos, ${kidOf(ids, nl.token)}, 0);
      pendingNl = true;
      continue;
    }
`,
    hooks: `    if (kid === 0) { const d = _FLOW_D[lid]!; if (d !== 0) flowDepth = Math.max(0, flowDepth + d); }
`,
  };
}

// The lexer of a markup-mode grammar (MarkupPlan): the machine's decisions are the shared family's
// (lex-family.ts markupFns); what is here is their placement in the dispatch loop and the token
// push. There is no lexFrom: the mode is not recorded per token, so an edit lexes the text again.
function markupLexerTS(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, p: { scans: string; consts: string; nlWs: string; cascade: string; tail: string }): string {
  const m = ir.markup!;
  return `${p.consts}${p.scans}function lexAll(src: string): [Tok[], LexErr | null] {
  const toks: Tok[] = [];
  const n = src.length;
  let pos = 0;
  let pendingNl = false;
  let err: LexErr | null = null;
  let mkSt = 0, mkA = 0, mkB = 0;
  const push = (off: number, end: number, kid: number, lid: number) => {
    ${tsTake(['st', 'ta', 'tb', 'k'], shared.markupFn('track'), 'src, mkSt, mkA, mkB, kid, lid, off, end')}
    mkSt = st; mkA = ta; mkB = tb;
    toks.push(mk_tok(off, end, pendingNl, k, lid)); pendingNl = false;
  };
  while (pos < n) {
    if (mkSt < ${shared.markupTag}) {
      ${tsTake(['e', 'k', 'st'], shared.markupFn('text'), 'src, pos, mkSt, mkA, mkB')}
      mkSt = st;
      if (k >= 0) { toks.push(mk_tok(pos, e, pendingNl, k, k === 0 ? ${lidOf(ids, m.tagOpen)} : 0)); pendingNl = false; }
      pos = e; continue;
    }
    const c = src.charCodeAt(pos);
${p.nlWs}    {
      ${tsTake(['e', 'k'], shared.markupFn('tag'), `src, pos, mkSt, mkA, mkB, ${m.assign ? `toks.length > 0 && toks[toks.length - 1]!.kid === 0 && toks[toks.length - 1]!.lid === ${lidOf(ids, m.assign)}` : 'false'}`)}
      if (e >= 0) { if (k >= 0) toks.push(mk_tok(pos, e, pendingNl, k, 0)); pendingNl = false; pos = e; continue; }
    }
${p.cascade}
${p.tail}
  }
  return [toks, err];
}`;
}

// The lexer of a grammar with an element region (ElementPlan): the frame stack is the template
// stack, and the frame decisions are the shared family's (lex-family.ts elementFns); what is here
// is their placement in the dispatch loop, the token push, and the type-parameter signature's
// speculation (lexed as code to its verdict, then rewound: docs/REGIONS.md).
function elementLexerTS(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, p: {
  scans: string; consts: string; rxStateFrom: string; nlWs: string; lexCodes: string[]; lexFirsts: (LexFirstBytes | null)[]; unexpected: string; tplEof: string;
  tplCloseTest: string; tplOpenTest: string; uniIdentFallbackTs: string;
}): string {
  const el = ir.elements!, rx = ir.regexCtx, tpl = ir.tpl, sig = el.signature, raw = el.rawText.length > 0, dirs = !!el.directives;
  const operand = el.entry === 'operand';
  if (operand && !rx) throw new Error('portable: an operand element entry needs the regex context (prevIsValue)');
  const L = tlen(el.tagOpen);
  const consts = `${p.consts}const LID_EL_OPEN = ${lidOf(ids, el.tagOpen)};
const LID_EL_CLOSE = ${lidOf(ids, el.tagClose)};
const LID_HOLE_OPEN = ${lidOf(ids, el.holeOpen)};
const LID_HOLE_CLOSE = ${lidOf(ids, el.holeClose)};
const LID_EQ = ${lidOf(ids, '=')};
${sig ? `${tsFlagTable('_elThen', lidFlagTable(ids, sig.then))}\n` : ''}`;
  // prevIsValue: in a tag nothing is a regex; the token that ended an element is a value.
  const prevIsValue = p.rxStateFrom.replace('function prevIsValue(): boolean {\n', `function prevIsValue(): boolean {
    if (toks.length <= valueTo) return true;
`);
  // where an operand may start (an operand element entry): not after a value, nor after a member
  // accessor (regexContext.memberAccessTexts: a name follows it, so \`a?.<T>(x)\` opens no element)
  const operandStarts = operand ? `function operandStarts(): boolean { return !prevIsValue() && !(hasPrev && !!_mem[prevLid]); }
` : '';
  const rxParams = rx ? 'prevLid: number, prevKid: number, bpLid: number, hasPrev: boolean, hasPrev2: boolean, parenHead: boolean[], lastClose: boolean, lastBang: boolean, ' : '';
  const rxRet = rx ? 'prevLid: number; prevKid: number; hasPrev: boolean; bpLid: number; hasPrev2: boolean; parenHead: boolean[]; lastClose: boolean; lastBang: boolean; ' : '';
  const rxNames = rx ? 'prevLid, prevKid, hasPrev, bpLid, hasPrev2, parenHead, lastClose, lastBang, ' : '';
  const rxInit = rx ? '0, 0, 0, false, false, [], false, false, ' : '';
  const specState = sig ? `  // A type-parameter signature being decided: the token index of its tagOpen (-1: none), the
  // state before it, how it was decided (a lexer error recorded while it is lexed decides it: the
  // head was an element; svErr holds the error recorded before it, which a total lex goes on
  // past, restored at the rewind), and the decision kept for the tagOpen it rewinds to.
  let specTok = -1, specSeen = 0, specBase = 0, specClosedAt = -1, specDone = false, specThen = false, specOff = 0, specEnd = 0;
  let specAt = -1, specKeep = false, svErr: LexErr | null = null;
  let svPos = 0, svNl = false, svPrevLid = 0, svPrevKid = 0, svBpLid = 0, svHasPrev = false, svHasPrev2 = false, svLastClose = false, svLastBang = false, svElEndAt = -1, svAngle = 0;
  const svParen: boolean[] = [], svStack: number[] = [];
  // Each token the speculation lexes, read at the next loop head (a round lexes one token at most):
  // a closer that leaves the bracket stack at the signature's base (even by popping an empty one)
  // closes the group, again if it was closed; the token after the closer decides. Whether decided.
  function specStep(): boolean {
    const i = toks.length - 1;
    if (i >= specSeen) {
      specSeen = i + 1;
      const t = toks[i];
      if (t.lid === LID_RPAREN && i > specTok + 3 && parenHead.length === specBase) specClosedAt = i;
      else if (specClosedAt >= 0 && i > specClosedAt) { specClosedAt = -1; specDone = true; specThen = t.kid === 0 && _elThen[t.lid] === 1; specOff = t.off; specEnd = t.end; }
    }
    return specDone;
  }
  // The rewind to the signature's tagOpen: its position (pos and limit stay the loop's own locals).
  function specRewind(): number {
    const keep = specDone && err === null && specThen;
    const re = specDone && err === null ? ${shared.elementFn('reach')}(src, specEnd) : n + 1;
    if (re > laEnd) laEnd = re;
    if (keep) specUntil = specOff;
    specAt = svPos; specKeep = keep;
    toks.length = specTok;
    pendingNl = svNl; prevLid = svPrevLid; prevKid = svPrevKid; bpLid = svBpLid; hasPrev = svHasPrev; hasPrev2 = svHasPrev2;
    lastClose = svLastClose; lastBang = svLastBang; elEndAt = svElEndAt; tagAngle = svAngle;
    parenHead.length = 0; for (const b of svParen) parenHead.push(b);
    templateStack.length = 0; for (const f of svStack) templateStack.push(f);
    specTok = -1; specClosedAt = -1; specDone = false; err = svErr;
    refresh();
    return svPos;
  }
` : '';
  // hot: whether the loop head has work (an element or raw frame on top of the frame stack${sig ? ', or a
  // signature undecided' : ''}), kept by every change of the stack's top${sig ? ' and of the speculation' : ''}; elEndAt: the token
  // count after the token that ended an element (-1: none); valueTo: to which token count the
  // previous token is a value (in a tag: every; else the token that ended an element, while last).
  const hotState = `  let hot = false, elEndAt = elEnded ? toks.length : -1${rx ? ', valueTo = -1' : ''};
  function refresh(): void {
    const top = templateStack.length > 0 ? templateStack[templateStack.length - 1] : 0;
    hot = ${sig ? 'specTok >= 0 || ' : ''}(top & 2) !== 0;
${rx ? `    valueTo = (top & 3) === 2 && (top & 12) !== 0${dirs ? ' && (top & 12) !== 12' : ''} ? 0x3fffffff : elEndAt;\n` : ''}  }
`;
  const emitFn = `  function emit(off: number, end: number, kid: number, lid: number): void {
${rx ? `    if (lid === LID_LPAREN) { const isMember = hasPrev2 && !!_mem[bpLid]; parenHead.push(!isMember && prevKid === KID_IDENT && !!_phK[prevLid]); }
    else if (lid === LID_RPAREN) { lastClose = parenHead.pop() ?? false; }
    if (_pav[lid]) lastBang = prevIsValue();
` : ''}    toks.push(mk_tok(off, end, pendingNl, kid, lid)); pendingNl = false;${rx ? '\n    bpLid = prevLid; hasPrev2 = hasPrev; prevKid = kid; prevLid = lid; hasPrev = true;' : ''}
  }
`;
  // The entry from code, in the tagOpen unit's dispatch arm (outside element frames: inside one
  // the frame step lexes every tagOpen).
  const enter = `      templateStack.push(6); refresh(); bound = 0; emit(pos, pos + ${L}, 0, LID_EL_OPEN);${raw ? ' tagAt.push(toks.length - 1);' : ''} tagAngle = 0; pos += ${L}; continue;\n`;
  // a tagOpen that opens no tag (tagStart) is the ordinary scan's
  // (in a directive head, code inside an element frame, a tagOpen opens no element)
  const opensTag = `src.startsWith(${J(el.tagOpen)}, pos)${el.tagStart ? ` && ${shared.elementFn('tagStart')}(src, pos + ${L})` : ''}${dirs ? ' && (templateStack.length === 0 || (templateStack[templateStack.length - 1] & 3) !== 2)' : ''}`;
  const entry = !operand ? `    if (${opensTag}) {\n${enter}    }\n`
    : !(el.head || sig) ? `    if (${opensTag} && operandStarts()) {\n${enter}    }\n`
    : `    if (${opensTag}${sig ? ' && specTok < 0 && pos >= specUntil' : ''} && operandStarts()) {
      let op: number;
      ${sig ? 'if (pos === specAt) { op = specKeep ? 0 : 1; specAt = -1; } else ' : ''}{ ${tsTake(['o', 're'], shared.elementFn('opens'), 'src, pos')} op = o; if (re > laEnd) laEnd = re; }
      if (op === 1) {
${enter}      }
${sig ? `      if (op === 2) {
        svPos = pos; svNl = pendingNl; svPrevLid = prevLid; svPrevKid = prevKid; svBpLid = bpLid; svHasPrev = hasPrev; svHasPrev2 = hasPrev2;
        svLastClose = lastClose; svLastBang = lastBang; svElEndAt = elEndAt; svAngle = tagAngle;
        svParen.length = 0; for (const b of parenHead) svParen.push(b);
        svStack.length = 0; for (const f of templateStack) svStack.push(f);
        svErr = err; err = null;
        specTok = toks.length; specSeen = specTok; specBase = parenHead.length; specClosedAt = -1; specDone = false; hot = true; bound = 0;
      }
` : ''}    }
`;
  // An element hole's closer at brace count 0 ends it (the closer is lexed inside the frame).
  const holeClose = `    if (templateStack.length > 0 && templateStack[templateStack.length - 1] === 1 && src.startsWith(${J(el.holeClose)}, pos)) {
      emit(pos, pos + ${tlen(el.holeClose)}, 0, LID_HOLE_CLOSE); templateStack.pop(); refresh(); if (hot) bound = 0; pos += ${tlen(el.holeClose)}; continue;
    }
`;
  const heads = new Map<number, string>();
  const headUnit = (t: string) => { const u = t.charCodeAt(0); return u < 128 && ![9, 10, 11, 12, 13, 32].includes(u) ? u : null; };
  let pre = '';
  const place = (lit: string, code: string) => { const u = headUnit(lit); if (u === null) pre += code; else heads.set(u, (heads.get(u) ?? '') + code); };
  place(el.tagOpen, entry);
  place(el.holeClose, holeClose);
  if (tpl) { place(tpl.interpClose, p.tplCloseTest); place(tpl.open, p.tplOpenTest); }
  const cascade = renderLexByteDispatchTS(p.lexCodes, p.lexFirsts, '    ', heads);
  const frameStep = `    if (templateStack.length > 0 && (templateStack[templateStack.length - 1] & 3) === 2) {
      const fr = templateStack[templateStack.length - 1];
      ${tsTake(['fe', 'fk', 'fl', 'ft', 'fp', 'fa', 'fla'], shared.elementFn('frame'), `src, pos, fr, tagAngle, toks.length > 0 && toks[toks.length - 1].lid === LID_EQ, laEnd${dirs ? ', parenHead.length' : ''}`)}
      laEnd = fla;
      if (fe >= 0) {
${dirs ? `        // a directive opener: its frame (or a code block's hole) is pushed before its token
        if (fe === pos) { templateStack.push(fp);${raw ? ' if ((fp & 3) === 2) tagAt.push(-1);' : ''} refresh(); continue; }
` : ''}${elementSkipsText(ir) ? `        // a skipped text token (a comment in text): no token
        if (fk < 0) { if (lexHasLineTerm(src, pos, fe)) pendingNl = true; pos = fe; continue; }
` : ''}        emit(pos, fe, fk, fl);
${raw ? `        // each element frame's current tag: the index of its tagOpen token (the name is the next)
        if (fl === LID_EL_OPEN) { if (fp === 6) tagAt.push(toks.length - 1); else if (((fr >> 2) & 3) === 0) tagAt[tagAt.length - 1] = toks.length - 1; }
${dirs ? '        if (fp === 10) tagAt.push(-1);\n' : ''}` : ''}        if (ft < 0) { templateStack.pop();${raw ? ' tagAt.pop();' : ''}${dirs ? ' if (ft === -1)' : ''} elEndAt = toks.length; } else templateStack[templateStack.length - 1] = ft;
        if (fp !== 0) templateStack.push(fp);
${raw ? `        // an open tag ended: a raw-text name gives its body to a raw frame (kind 3), lexed next
        if (fl === LID_EL_CLOSE && ((fr >> 2) & 3) === 1 && tagAngle === 0) {
          const i = tagAt[tagAt.length - 1] + 1;
          if (i < toks.length - 1) { ${tsTake(['re', 'rk'], shared.elementFn('raw'), 'src, toks[i].off, toks[i].end, fe')} if (rk !== 0 && re > fe) templateStack.push(3); }
        }
` : ''}        refresh(); tagAngle = fa; pos = fe; continue;
      }
    }
${raw ? `    if (templateStack.length > 0 && templateStack[templateStack.length - 1] === 3) {
      const i = tagAt[tagAt.length - 1] + 1;
      ${tsTake(['re', 'rk'], shared.elementFn('raw'), 'src, toks[i].off, toks[i].end, pos')}
      emit(pos, re, rk, 0); templateStack.pop(); refresh(); pos = re; continue;
    }
` : ''}`;
  // The plain rounds (code outside element frames) are the inner loop, whose only bound is
  // \`bound\`: the input's end while no element work is pending, so its condition is the plain
  // lexer's; one round (pos + 1) after the frame step lexed nothing; 0 once a round makes work (an
  // element entered or back on top${sig ? ', a signature begun' : ''}). The work (hot, kept by every change of the
  // frame stack's top${sig ? ' and of the speculation' : ''}) is the outer loop's, so no plain round tests it.${sig ? `
  // A speculation lexes past the token limit to its verdict (the limit is tested first); one that
  // reaches the end of the input (or a lexer error, its verdict) is rewound at the head.` : ''}
  const more = `pos < n && (limit === undefined || toks.length - base < limit${sig ? ' || specTok >= 0' : ''})`;
  const loop = `  for (;;) {
    if (!(${more})) {
${sig ? '      if (specTok >= 0) { specStep(); pos = specRewind(); continue; }\n' : ''}      break;
    }
    let bound = n;
    if (hot) {
${sig ? '    if (specTok >= 0 && specStep()) { pos = specRewind(); continue; }\n' : ''}${frameStep}    bound = pos + 1;
    }
  while (pos < bound && (limit === undefined || toks.length - base < limit${sig ? ' || specTok >= 0' : ''})) {
    const c = src.charCodeAt(pos);
${p.nlWs}${pre}${cascade}
${p.uniIdentFallbackTs}${p.unexpected}
  }
  }`;
  return `${consts}${p.scans}function lexFrom(src: string, pos: number, pendingNl: boolean, ${rxParams}templateStack: number[], elEnded: boolean, tagAngle: number, laEnd: number, specUntil: number, ${raw ? 'tagAt: number[], ' : ''}toks: Tok[], limit?: number): { pos: number; pendingNl: boolean; ${rxRet}templateStack: number[]; elEnded: boolean; tagAngle: number; laEnd: number; specUntil: number${raw ? '; tagAt: number[]' : ''}; err: LexErr | null } {
  const n = src.length;
  const base = toks.length;
  let err: LexErr | null = null;
${prevIsValue}${operandStarts}${hotState}${specState}${emitFn}  refresh();
${loop}
${p.tplEof}  return { pos, pendingNl, ${rxNames}templateStack, elEnded: toks.length === elEndAt, tagAngle, laEnd, specUntil${raw ? ', tagAt' : ''}, err };
}
function lexAll(src: string): [Tok[], LexErr | null] {
  const toks: Tok[] = [];
  return [toks, lexFrom(src, 0, false, ${rxInit}[], false, 0, 0, 0, ${raw ? '[], ' : ''}toks).err];
}`;
}

/** Emit a dense 0/1 number[] bit table (indexed by lid or kid). */
function tsFlagTable(name: string, flags: boolean[]): string {
  return `const ${name}: number[] = [${flags.map((b) => (b ? 1 : 0)).join(', ')}];`;
}

// Indent mode: the lexer is the shared family's (src/ir/indent-family.ts); here its ints become
// tokens. A token's flags beyond nl are its own field (Tok.fl), read by the flag steps (tsSteps sameLine).
// recovery: lexAll takes `total` (default false: the strict entries lex as the default module does).
function indentLexerTS(ids: LexIdPlan, scans: string, recovery: boolean): string {
  return `${renderIdTablesTS(ids, true)}${scans}function lexAll(src: string${recovery ? ', total = false' : ''}): [Tok[], LexErr | null] {
  const r = ${INDENT_LEX_FN}(src${recovery ? ', total' : ''}), n = r[r.length - 1]!;
  const toks: Tok[] = new Array(n);
  for (let i = 0; i < n; i++) { const kf = r[4 * i + 2]!; toks[i] = { off: r[4 * i]!, end: r[4 * i + 1]!, nl: (kf & 1) !== 0, kid: kf >> 3, lid: r[4 * i + 3]!, fl: kf & ${TOK_COMMENT | TOK_FLOW} }; }
  const kind = r[r.length - 4]!;
  return [toks, kind < 0 ? null : { kind, off: r[r.length - 3]!, end: r[r.length - 2]! }];
}`;
}
// The messages of indent mode's lexer errors (indent-family.ts INDENT_ERRORS), before the token-stream lexer's.
const tsLexErr = (ir: ParserIR): string => (ir.indent ? TS_LEX_ERR.replace("  return new Error(e.kind === 0 ?", `${INDENT_ERRORS.map((x) => `  if (e.kind === ${x.kind}) return new Error(${J(x.head)}${x.quote ? ` + " '" + src.slice(e.off, e.end) + "'"` : ''} + ' at offset ' + e.off);\n`).join('')}  return new Error(e.kind === 0 ?`) : TS_LEX_ERR);

function lexer(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, recovery: boolean): string {
  const scanFns = shared.lexScan(ir, recovery);
  const scans = scanFns ? scanFns + '\n' : '';
  if (ir.indent) return indentLexerTS(ids, scans, recovery);
  const rx = ir.regexCtx;
  const tpl = ir.tpl;
  const nl = ir.newlineCfg;
  const rxOnly = !!(rx && !tpl && !nl);
  const tplOnly = !!(tpl && !rx && !nl);
  const rxTpl = !!(rx && tpl && !nl);
  const rxOrTpl = !!(rx || tpl) && !rxOnly && !tplOnly && !rxTpl;
  const el = ir.elements;
  const stateful = !!(rx || tpl || el);
  const newlineOnly = !!(nl && !rx && !tpl);
  const pushFn = stateful ? 'emit' : 'push';
  // An element grammar's hole braces count where they are lexed as punctuation (elementBraceSteps).
  const braceSteps = el ? elementBraceSteps(ir) : new Map<string, { delta: number; kinds: number[] }>();
  const braceStep = (p: string): string => {
    const b = braceSteps.get(p);
    return b ? `if (templateStack.length > 0 && ${b.kinds.length === 2 ? '(templateStack[templateStack.length - 1] & 2) === 0' : `(templateStack[templateStack.length - 1] & 3) === ${b.kinds[0]}`}) templateStack[templateStack.length - 1] ${b.delta > 0 ? '+=' : '-='} ${Math.abs(b.delta)}; ` : '';
  };
  const punctLine = (p: string) =>
    `    if (src.startsWith(${J(p)}, pos)) { ${braceStep(p)}${pushFn}(pos, pos + ${tlen(p)}, 0, ${lidOf(ids, p)}); pos += ${tlen(p)}; continue; }`;
  const { codes: lexCodes, firsts: lexFirsts } = buildLexCandidates(ir, shared, stateful, ids, rx?.regexToken, punctLine, recovery);
  const rxBitTables = rx ? `${tsFlagTable('_divT', lidFlagTable(ids, rx.divisionTexts))}
${tsFlagTable('_divK', kidFlagTable(ids, rx.divisionTypes))}
${tsFlagTable('_rxT', lidFlagTable(ids, rx.regexTexts))}
${tsFlagTable('_phK', lidFlagTable(ids, rx.parenHeadKw))}
${tsFlagTable('_mem', lidFlagTable(ids, rx.memberAccess))}
${tsFlagTable('_pav', lidFlagTable(ids, rx.postfixAfterValue))}
const KID_IDENT = ${kidOf(ids, rx.identToken)};
const LID_LPAREN = ${lidOf(ids, '(')};
const LID_RPAREN = ${lidOf(ids, ')')};
` : '';
  const tplLidConsts = tpl ? `const LID_BRACE_OPEN = ${lidOf(ids, tpl.braceOpen)};
const LID_INTERP_CLOSE = ${lidOf(ids, tpl.interpClose)};
` : '';
  const rxModuleConsts = `${rxBitTables}${tplLidConsts}`;
  // Per-feature pieces of the shared `emit`, so a grammar can have regex, templates, or both.
  const rxState = rx ? `  let prevLid = 0, prevKid = 0, bpLid = 0, hasPrev = false, hasPrev2 = false;
  const parenHead: boolean[] = [];
  let lastClose = false, lastBang = false;
  function prevIsValue(): boolean {
    if (!hasPrev) return false;
    if (_pav[prevLid]) return lastBang;
    const isExprKw = prevKid === KID_IDENT && !!_rxT[prevLid] && !(hasPrev2 && !!_mem[bpLid]);
    const isParenHead = prevLid === LID_RPAREN && lastClose;
    return !isExprKw && !isParenHead && (!!_divK[prevKid] || !!_divT[prevLid]);
  }
` : '';
  const tplState = tpl ? `  const templateStack: number[] = [];
` : '';
  const emitHooks = [
    rx ? `    if (lid === LID_LPAREN) { const isMember = hasPrev2 && !!_mem[bpLid]; parenHead.push(!isMember && prevKid === KID_IDENT && !!_phK[prevLid]); }
    else if (lid === LID_RPAREN) { lastClose = parenHead.pop() ?? false; }
    if (_pav[lid]) lastBang = prevIsValue();` : '',
    tpl ? `    if (templateStack.length > 0) { if (lid === LID_BRACE_OPEN) templateStack[templateStack.length - 1]++; else if (lid === LID_INTERP_CLOSE) templateStack[templateStack.length - 1]--; }` : '',
    nl ? newlineParts(nl, 'emit', ids).hooks : '',
  ].filter(Boolean).join('\n');
  const emitTail = rx ? `\n    bpLid = prevLid; hasPrev2 = hasPrev; prevKid = kid; prevLid = lid; hasPrev = true;` : '';
  const emitFn = stateful ? `  function emit(off: number, end: number, kid: number, lid: number): void {
${emitHooks}
    toks.push(mk_tok(off, end, pendingNl, kid, lid)); pendingNl = false;${emitTail}
  }
` : '';
  const rxStateFrom = rx ? `  function prevIsValue(): boolean {
    if (!hasPrev) return false;
    if (_pav[prevLid]) return lastBang;
    const isExprKw = prevKid === KID_IDENT && !!_rxT[prevLid] && !(hasPrev2 && !!_mem[bpLid]);
    const isParenHead = prevLid === LID_RPAREN && lastClose;
    return !isExprKw && !isParenHead && (!!_divK[prevKid] || !!_divT[prevLid]);
  }
` : '';
  const emitRxOnly = rx ? `  function emit(off: number, end: number, kid: number, lid: number): void {
    if (lid === LID_LPAREN) { const isMember = hasPrev2 && !!_mem[bpLid]; parenHead.push(!isMember && prevKid === KID_IDENT && !!_phK[prevLid]); }
    else if (lid === LID_RPAREN) { lastClose = parenHead.pop() ?? false; }
    if (_pav[lid]) lastBang = prevIsValue();
    toks.push(mk_tok(off, end, pendingNl, kid, lid)); pendingNl = false;
    bpLid = prevLid; hasPrev2 = hasPrev; prevKid = kid; prevLid = lid; hasPrev = true;
  }
` : '';
  const emitTplOnly = tpl ? `  function emit(off: number, end: number, kid: number, lid: number): void {
    if (templateStack.length > 0) { if (lid === LID_BRACE_OPEN) templateStack[templateStack.length - 1]++; else if (lid === LID_INTERP_CLOSE) templateStack[templateStack.length - 1]--; }
    toks.push(mk_tok(off, end, pendingNl, kid, lid)); pendingNl = false;
  }
` : '';
  const emitRxTpl = (rx && tpl) ? `  function emit(off: number, end: number, kid: number, lid: number): void {
    if (lid === LID_LPAREN) { const isMember = hasPrev2 && !!_mem[bpLid]; parenHead.push(!isMember && prevKid === KID_IDENT && !!_phK[prevLid]); }
    else if (lid === LID_RPAREN) { lastClose = parenHead.pop() ?? false; }
    if (_pav[lid]) lastBang = prevIsValue();
    if (templateStack.length > 0) { if (lid === LID_BRACE_OPEN) templateStack[templateStack.length - 1]++; else if (lid === LID_INTERP_CLOSE) templateStack[templateStack.length - 1]--; }
    toks.push(mk_tok(off, end, pendingNl, kid, lid)); pendingNl = false;
    bpLid = prevLid; hasPrev2 = hasPrev; prevKid = kid; prevLid = lid; hasPrev = true;
  }
` : '';
  // The template tests can pass only at their delimiter's first unit: when that unit is ASCII
  // (and not whitespace, which is consumed before the dispatch) the test is made in that unit's
  // dispatch arm, before the arm's own candidates, not in every round.
  const tplHeads = new Map<number, string>();
  const tplLits = shared.templateLiterals(ir, ids.lids.slice(1));
  const headUnit = (t: string) => { const u = t.charCodeAt(0); return u < 128 && ![9, 10, 11, 12, 13, 32].includes(u) ? u : null; };
  // The span itself is the shared family's scanner; this reads which delimiter ended it (or its
  // lexer error).
  // The element lexer keeps whether the frame stack's top has work (its refresh()).
  const elRefresh = ir.elements ? 'refresh(); ' : '';
  // a closer can bring an element frame back on top: the round ends the plain rounds (bound)
  const elRefreshClose = ir.elements ? 'refresh(); if (hot) bound = 0; ' : '';
  // A total lex delivers a piece the input ends inside (the whole template, or the tail after a
  // hole) as its kind, to the end of input (its diagnostic: lexDiags).
  // The lexer scans every piece leniently: an escape's validity is the parser's (a `cooked` reference).
  const tplSpanTs = (from: string, piece: string): string => `      const q = ${shared.tplSpan(tpl!).call('src', from, 'false')};
${recovery ? `      if (q === -1 && total) { emit(pos, n, ${kidOf(ids, piece)}, ${lidCallTs(piece === '$templateTail' ? tplLits.tail : tplLits.whole, 'src.slice(pos, n)')}); err = { kind: 4, off: pos, end: n }; ${elRefresh}pos = n; continue; }\n` : ''}      if (q < 0) { err = { kind: 2, off: n, end: 0 }; pos = n; continue; }
      const interp = src.startsWith(${J(tpl!.interpOpen)}, q), e = interp ? q + ${tlen(tpl!.interpOpen)} : q + ${tlen(tpl!.open)};
`;
  const tplCloseTest = tpl ? `    if (templateStack.length > 0 && src.startsWith(${J(tpl.interpClose)}, pos) && templateStack[templateStack.length - 1] === 0) {
      templateStack.pop();
${tplSpanTs('pos + ' + tlen(tpl.interpClose), '$templateTail')}      if (interp) { emit(pos, e, ${kidOf(ids, '$templateMiddle')}, ${lidCallTs(tplLits.middle, 'src.slice(pos, e)')}); templateStack.push(0); }
      else { emit(pos, e, ${kidOf(ids, '$templateTail')}, ${lidCallTs(tplLits.tail, 'src.slice(pos, e)')}); }
      ${elRefreshClose}pos = e; continue;
    }
` : '';
  const tplOpenTest = tpl ? `    if (src.startsWith(${J(tpl.open)}, pos)) {
${tplSpanTs('pos + ' + tlen(tpl.open), tpl.token)}      if (interp) { emit(pos, e, ${kidOf(ids, '$templateHead')}, ${lidCallTs(tplLits.head, 'src.slice(pos, e)')}); templateStack.push(0); }
      else { emit(pos, e, ${kidOf(ids, tpl.token)}, ${lidCallTs(tplLits.whole, 'src.slice(pos, e)')}); }
      ${elRefresh}pos = e; continue;
    }
` : '';
  // A total lex closes each template hole still open at the end of input with a zero-width tail
  // there (its diagnostic: lexDiags), innermost first; an element frame stops it.
  const tplEof = (el: boolean): string => (recovery && tpl ? `  if (total && pos >= n) while (templateStack.length > 0${el ? ' && (templateStack[templateStack.length - 1] & 3) === 0' : ''}) { templateStack.pop(); emit(n, n, ${kidOf(ids, '$templateTail')}, ${lidCallTs(tplLits.tail, '""')}); err = { kind: 4, off: n, end: n }; }\n` : '');
  let tplDispatch = '';
  if (tpl) for (const [t, code] of [[tpl.interpClose, tplCloseTest], [tpl.open, tplOpenTest]] as const) {
    const hu = headUnit(t);
    // Two tests at one unit keep their order; once one stays here, the next stays too.
    if (hu !== null && tplDispatch === '') tplHeads.set(hu, (tplHeads.get(hu) ?? '') + code);
    else tplDispatch += code;
  }
  const cascade = renderLexByteDispatchTS(lexCodes, lexFirsts, '    ', tplHeads);
  const identNameTs = ir.identToken;
  const identKidTs = identNameTs ? kidOf(ids, identNameTs) : 0;
  const lxExtConst = ir.identLike.length
    ? `const LX_UNI_CONT = /${ir.identClasses.continue}+/uy;
function lx_ext(src: string, e: number): number {
  if (e >= src.length || src.charCodeAt(e) < 0x80) return e;
  LX_UNI_CONT.lastIndex = e;
  const m = LX_UNI_CONT.exec(src);
  return m ? e + m[0].length : e;
}
// JavaScript has the classes natively (uni-ident.ts).
const LX_ID_START = /^${ir.identClasses.start}$/u, LX_ID_PART = /^${ir.identClasses.continue}$/u;
${shared.uniClass(ir) ? `function ${shared.uniClass(ir)}(cp: number): number {
  const ch = String.fromCodePoint(cp);
  return LX_ID_START.test(ch) ? 2 : LX_ID_PART.test(ch) ? 1 : 0;
}
` : ''}${shared.uniIdent(ir) ? `function ${shared.uniIdent(ir)}(s: string, p: number): number {
  LX_UNI_IDENT.lastIndex = p;
  const m = LX_UNI_IDENT.exec(s);
  return m ? p + m[0].length : -1;
}
` : ''}`
    : '';
  const lxUniIdentConst = (nl ? newlineParts(nl, 'emit', ids).table : '') + (shared.scannedTokens(ir).some((t) => t.skip) ? TS_HAS_LINE_TERM : '') + (identNameTs || shared.uniIdent(ir)
    ? `const LX_UNI_IDENT = /${ir.identClasses.start}${ir.identClasses.continue}*/uy;\n`
    : '') + lxExtConst;
  const uniIdentPushTs = stateful ? 'emit' : 'push';
  const uniIdentFallbackTs = identNameTs
    ? `    LX_UNI_IDENT.lastIndex = pos;
    const _um = src.charCodeAt(pos) >= 0x80 ? LX_UNI_IDENT.exec(src) : null;
    if (_um) { ${uniIdentPushTs}(pos, pos + _um[0].length, ${identKidTs}, lid_of(_um[0])); pos += _um[0].length; continue; }
`
    : '';
  const nlState = nl ? newlineParts(nl, stateful ? 'emit' : 'push', ids).state : '';
  const nlStateFrom = nl ? newlineParts(nl, 'push', ids).stateFrom : '';
  // A whitespace run is consumed in one dispatch round (see the Rust target): per unit only "is it
  // still whitespace"; a run after a line terminator also takes further terminators.
  const isWs = (v: string) => `${v} === 32 || ${v} === 9 || ${v} === 11 || ${v} === 12 || ${v} === 160 || ${v} === 5760 || (${v} >= 8192 && ${v} <= 8202) || ${v} === 8239 || ${v} === 8287 || ${v} === 12288 || ${v} === 65279`;
  const isNl = (v: string) => `${v} === 10 || ${v} === 13 || ${v} === 8232 || ${v} === 8233`;
  const nlWs = nl ? newlineParts(nl, stateful ? 'emit' : 'push', ids).ws : `    if (${isNl('c')}) {
      pendingNl = true; pos++;
      for (let d = src.charCodeAt(pos); ${isWs('d')} || ${isNl('d')}; d = src.charCodeAt(pos)) pos++;
      continue;
    }
    if (${isWs('c')}) {
      pos++;
      for (let d = src.charCodeAt(pos); ${isWs('d')}; d = src.charCodeAt(pos)) pos++;
      continue;
    }
`;
  const pushHooks = nl && !stateful ? newlineParts(nl, 'push', ids).hooks : '';
  const pushFnDef = stateful ? '' : nl
    ? `  const push = (off: number, end: number, kid: number, lid: number) => {
${pushHooks}    toks.push(mk_tok(off, end, pendingNl, kid, lid)); pendingNl = false;
  };
`
    : '  const push = (off: number, end: number, kid: number, lid: number) => { toks.push(mk_tok(off, end, pendingNl, kid, lid)); pendingNl = false; };\n';
  const loopBody = `    const c = src.charCodeAt(pos);
    // JS line terminators LF/CR/LS/PS set newline-before, matching the interpreter (lexer.ts).
${nlWs}${tplDispatch}${cascade}
${uniIdentFallbackTs}${tsUnexpected(recovery, pushFn)}`;
  if (ir.markup) return markupLexerTS(ir, ids, shared, { scans, consts: `${renderIdTablesTS(ids)}${lxUniIdentConst}`, nlWs, cascade, tail: `${uniIdentFallbackTs}${tsUnexpected(recovery, pushFn)}` });
  if (el) return elementLexerTS(ir, ids, shared, { scans, consts: `${renderIdTablesTS(ids)}${lxUniIdentConst}${rxModuleConsts}`, rxStateFrom, nlWs, lexCodes, lexFirsts, tplCloseTest, tplOpenTest, uniIdentFallbackTs, unexpected: tsUnexpected(recovery, 'emit'), tplEof: tplEof(true) });
  if (rxOnly) {
    return `${renderIdTablesTS(ids)}${lxUniIdentConst}${rxModuleConsts}${scans}function lexFrom(src: string, pos: number, pendingNl: boolean, prevLid: number, prevKid: number, bpLid: number, hasPrev: boolean, hasPrev2: boolean, parenHead: boolean[], lastClose: boolean, lastBang: boolean, toks: Tok[], limit?: number): { pos: number; pendingNl: boolean; prevLid: number; prevKid: number; hasPrev: boolean; bpLid: number; hasPrev2: boolean; parenHead: boolean[]; lastClose: boolean; lastBang: boolean; err: LexErr | null } {
  const n = src.length;
  const base = toks.length;
  let err: LexErr | null = null;
${rxStateFrom}${emitRxOnly}  while (pos < n && (limit === undefined || toks.length - base < limit)) {
${loopBody}
  }
  return { pos, pendingNl, prevLid, prevKid, hasPrev, bpLid, hasPrev2, parenHead, lastClose, lastBang, err };
}
function lexAll(src: string): [Tok[], LexErr | null] {
  const toks: Tok[] = [];
  return [toks, lexFrom(src, 0, false, 0, 0, 0, false, false, [], false, false, toks).err];
}`;
  }
  if (tplOnly) {
    return `${renderIdTablesTS(ids)}${lxUniIdentConst}${rxModuleConsts}${scans}function lexFrom(src: string, pos: number, pendingNl: boolean, templateStack: number[], toks: Tok[], limit?: number): { pos: number; pendingNl: boolean; templateStack: number[]; err: LexErr | null } {
  const n = src.length;
  const base = toks.length;
  let err: LexErr | null = null;
${emitTplOnly}  while (pos < n && (limit === undefined || toks.length - base < limit)) {
${loopBody}
  }
${tplEof(false)}  return { pos, pendingNl, templateStack, err };
}
function lexAll(src: string): [Tok[], LexErr | null] {
  const toks: Tok[] = [];
  return [toks, lexFrom(src, 0, false, [], toks).err];
}`;
  }
  if (rxTpl) {
    return `${renderIdTablesTS(ids)}${lxUniIdentConst}${rxModuleConsts}${scans}function lexFrom(src: string, pos: number, pendingNl: boolean, prevLid: number, prevKid: number, bpLid: number, hasPrev: boolean, hasPrev2: boolean, parenHead: boolean[], lastClose: boolean, lastBang: boolean, templateStack: number[], toks: Tok[], limit?: number): { pos: number; pendingNl: boolean; prevLid: number; prevKid: number; hasPrev: boolean; bpLid: number; hasPrev2: boolean; parenHead: boolean[]; lastClose: boolean; lastBang: boolean; templateStack: number[]; err: LexErr | null } {
  const n = src.length;
  const base = toks.length;
  let err: LexErr | null = null;
${rxStateFrom}${emitRxTpl}  while (pos < n && (limit === undefined || toks.length - base < limit)) {
${loopBody}
  }
${tplEof(false)}  return { pos, pendingNl, prevLid, prevKid, hasPrev, bpLid, hasPrev2, parenHead, lastClose, lastBang, templateStack, err };
}
function lexAll(src: string): [Tok[], LexErr | null] {
  const toks: Tok[] = [];
  return [toks, lexFrom(src, 0, false, 0, 0, 0, false, false, [], false, false, [], toks).err];
}`;
  }
  if (rxOrTpl) {
    return `${renderIdTablesTS(ids)}${lxUniIdentConst}${rxModuleConsts}${scans}function lexAll(src: string): [Tok[], LexErr | null] {
  const toks: Tok[] = [];
  const n = src.length;
  let pos = 0;
  let pendingNl = false;
  let err: LexErr | null = null;
${rxState}${tplState}${nlState}${emitFn}  while (pos < n) {
${loopBody}
  }
${tpl ? tplEof(false) : ''}  return [toks, err];
}`;
  }
  if (newlineOnly) {
    return `${renderIdTablesTS(ids)}${lxUniIdentConst}${scans}function lexFrom(src: string, pos: number, pendingNl: boolean, flowDepth: number, toks: Tok[], limit?: number): { pos: number; pendingNl: boolean; flowDepth: number; err: LexErr | null } {
  const n = src.length;
  const base = toks.length;
  let err: LexErr | null = null;
${nlStateFrom}${pushFnDef}  while (pos < n && (limit === undefined || toks.length - base < limit)) {
${loopBody}
  }
  return { pos, pendingNl, flowDepth, err };
}
function lexAll(src: string): [Tok[], LexErr | null] {
  const toks: Tok[] = [];
  return [toks, lexFrom(src, 0, false, 0, toks).err];
}`;
  }
  return `${renderIdTablesTS(ids)}${lxUniIdentConst}${scans}function lexFrom(src: string, pos: number, pendingNl: boolean, toks: Tok[], limit?: number): { pos: number; pendingNl: boolean; err: LexErr | null } {
  const n = src.length;
  const base = toks.length;
  let err: LexErr | null = null;
${pushFnDef}  while (pos < n && (limit === undefined || toks.length - base < limit)) {
${loopBody}
  }
  return { pos, pendingNl, err };
}
function lexAll(src: string): [Tok[], LexErr | null] {
  const toks: Tok[] = [];
  return [toks, lexFrom(src, 0, false, toks).err];
}`;
}

// Lifted steps. A step printed as a function — the body of a star / opt / sep, an `alt`,
// `ctx` or `sameLine` step — reads no local of the function around its site (its state is the
// cursor and the child stack), so it is one module-level function, printed once per distinct body,
// instead of a closure allocated at every evaluation of its site. Per emit (keyed by its id plan):
// liftedFns prints them all.
const LIFTED = new WeakMap<LexIdPlan, Map<string, string>>();
function lift(ids: LexIdPlan, body: string): string {
  let m = LIFTED.get(ids);
  if (m === undefined) LIFTED.set(ids, (m = new Map()));
  let name = m.get(body);
  if (name === undefined) m.set(body, (name = `step${m.size}`));
  return name;
}
function liftedFns(ids: LexIdPlan): string {
  return [...(LIFTED.get(ids) ?? new Map<string, string>())].map(([body, name]) => `function ${name}(): boolean { ${body} }\n`).join('')
    + [...(CONSTS.get(ids) ?? new Map<string, string>())].map(([lit, name]) => `const ${name} = ${lit};\n`).join('');
}
// An array a step tests against (an inline alternation's literals, a led's left-leaf words) is a
// module constant, each distinct one once: an array literal at its site would be allocated at every
// call. (Go passes a slice literal that does not escape and Rust a promoted `&[..]`: neither allocates.)
const CONSTS = new WeakMap<LexIdPlan, Map<string, string>>();
function liftConst(ids: LexIdPlan, lit: string): string {
  let m = CONSTS.get(ids);
  if (m === undefined) CONSTS.set(ids, (m = new Map()));
  let name = m.get(lit);
  if (name === undefined) m.set(lit, (name = `_arr${m.size}`));
  return name;
}
// The step walk's TS spelling (parser-ir.ts, StepLowering), building ('w': children onto the
// child stack) or recognizing ('r': nothing built). TS: a body or a step's statements are a lifted
// module-level function (lift), so no closure is allocated where it runs.
const SUFFIX: Record<Mode, string> = { w: 'W', r: 'R' };
// The shape being emitted (emit option `shape`, src/shape/shape-plan.ts), for the length of one
// emitParser call; null: the CST builder, and every printed byte as without the option.
let SHAPE: ShapePlan | null = null;
// Where the engine accepts engine arm `key` of `rule`: the CST builder's node, or with a shape the
// arm's construct plan (finS / finPS: the value over the arm's slots, src/shape/shape-plan.ts).
// Re-parse on demand (shape-plan.ts Restart): a Pratt rule's spine attribute set around its
// operand calls; the check at a led / the binary operator / the loop's exit: when the left slot was
// built under another value than the one its reader gives it and its arm is a spine arm, the left
// is parsed again under that value (_rsRun), up to the reader's token.
const rsOf = (rule: string) => SHAPE?.restarts.find((x) => x.rule === rule);
const rsCall = (rule: string, which: 'right' | 'operand', callExpr: string): string => {
  const rs = rsOf(rule);
  if (!rs) return callExpr;
  const x = rs[which];
  return `_ipop(${rs.k}, _ipush(${rs.k}, ${'copy' in x ? `_iv[${x.copy}]` : J(x.c)}), ${callExpr})`;
};
const rsCheck = (rule: string, val: string, stop: string): string => {
  const rs = rsOf(rule)!;
  return `if (_bu[b] !== ${val} && _SPN_${rule}[_ar[b]!]) { if (++nr > 1) _rsOver++; _rsRun(${rs.k}, ${val}, p0, b, ${stop}, minBp, ${rule}_bpW); }`;
};
// The arm's records (shape-plan.ts: computed positions), published for its construct plan. TS: a
// record is a function-scoped `var` of the rule function (declared here, at the accept site: the
// step that takes it is an expression of the same function, and a `var` is the one declaration an
// expression's function can get from a statement after it).
const recsTs = (id: number): string => SHAPE!.recs[id]!.map((k) => `var _q${k}!: number; _Q${k} = _q${k}; `).join('');
const finRTs = (rule: string, key: string, b: string, save: string): string => (SHAPE ? `${recsTs(SHAPE.armId(rule, key))}finS(${SHAPE.armId(rule, key)}, ${b}, ${save})` : `finR(${J(rule)}, ${b}, ${save})`);
const finPTs = (rule: string, key: string, b: string): string => (SHAPE ? `${recsTs(SHAPE.armId(rule, key))}finPS(${SHAPE.armId(rule, key)}, ${b})` : `finP(${J(rule)}, ${b})`);
function tsSteps(ids: LexIdPlan, m: Mode): StepLowering {
  const S = SUFFIX[m];
  const fn = (cond: string) => lift(ids, `return ${cond};`);
  const L: StepLowering = {
    inner: () => L,
    shared: (id) => `sub${id}${S}()`,
    lit: (s) => (gtCompLit(ids, s) ? `_matchComp(${lidOf(ids, s.value)})` : `matchLit${S}(${lidOf(ids, s.value)})`),
    tok: (name) => `matchTok${S}(${kidOf(ids, name)})`,
    // Recognized, an interpolated template runs its building matcher and its node is dropped.
    template: (name, hole) => `(matchTok${S}(${kidOf(ids, name)}) || ${m === 'r' ? `_drop(_n, matchTemplateW(parse${hole}W))` : `matchTemplateW(parse${hole}W)`})`,
    rule: (name) => `parse${name}${S}()`,
    // Declared target contexts: built only in the building form (a recognized rd rule computes no form).
    acc: (call, mask) => (m === 'w' ? `(${call} && _accK(${mask}))` : call),
    accSep: () => (m === 'w' ? '_accS()' : 'true'),
    // A demand twin's Pratt child (DemandIR): the position is read before the call (arguments run left to right).
    dfix: (call) => `_dfix(pos, ${call})`,
    assignTarget: (mask) => { if (m !== 'w') throw new Error('ts: an assignTarget() step in a recognized body'); return `(_form & ${mask}) !== 0`; },
    accRun: (cond, f) => (m === 'w' ? `_accEnd(_accSwap(${f.init}), ${cond}, ${f.low}, ${f.last})` : cond),
    armForm: armFormTs,
    // Recognized, a Pratt rule runs its building form and its node is dropped (ParserIR.forms).
    ruleBp: (name, bp) => (m === 'r' ? `_drop(_n, ${name}_bpW(${bp}))` : `${name}_bpW(${bp})`),
    // A body guard (parser-ir.ts annotateSteps): opt / sep test it before their one attempt,
    // star before each attempt, so a refused attempt takes no mark. A clean body (Step.clean) is
    // attempted without a mark (starC / sepByC; an opt's attempt is the body itself). A body that
    // fails with leaves only (MarkForm 'leaves') takes the full mark: this target's mark is already
    // the position and the stack height (`_n`, its scratch list); it has no builder checkpoint.
    star: (body, g, mk) => { const c = mk === 'none'; return g === null ? `star${c ? 'C' : S}(${fn(body)})` : `starIn${c ? 'C' : S}(${g}, ${fn(body)})`; },
    opt: (body, g, mk) => {
      const c = mk === 'none';
      const attempt = c ? `${body} || true` : `opt${S}(${fn(body)})`;
      return g === null ? (c ? `(${attempt})` : attempt) : `(!ahead(${g}, true) || ${attempt})`;
    },
    sep: (elem, delim, g, mk) => {
      const c = mk === 'none';
      const call = `sepBy${c ? 'C' : ''}${S}(${fn(elem)}, ${sepDelimLid(ids, delim)})`;
      return g === null ? call : `(!ahead(${g}, true) || ${call})`;
    },
    altlit: (values) => `altLit${S}(${liftConst(ids, `[${values.map((v) => lidOf(ids, v)).join(', ')}]`)})`,
    look: (id, is) => `${is ? '' : '!'}look${id}()`,
    ahead: (set, is) => `ahead(${set}, ${is})`,
    aheadCtx: (set, is) => (is ? `(ahead(${set}, true) || ctxWord())` : `(ahead(${set}, false) && !ctxWord())`),
    sameLine: (flag) => `${lift(ids, flag === undefined ? 'const t = peek(); return t !== null && !t.nl;' : `const t = peek(); return t !== null && (t.fl & ${flag}) === 0;`)}()`,
    when: (mask, val) => `((_ctx & ${mask}) === ${val})`,
    mk: (cond) => `const _m = _mk; const _r = (${cond}); _mk = _m; return _r;`,
    mkTest: (op) => `_mk${op[0]!.toUpperCase()}${op.slice(1)}()`,
    inPlace: (_kind, stmts) => `${lift(ids, stmts)}()`,
    ret: (cond) => `return ${cond};`,
    ctx: (keep, set, cond) => `const _c = _ctx; _ctx = ${ctxWord(keep, set, '_c')}; const _r = (${cond}); _ctx = _c; return _r;`,
    // A branch that fails clean (Step.clean) has nothing to undo: no frame.
    branch: (cond, clean) => (clean ? `{ if (${cond}) return true; }` : branchTs(cond, m)),
    guarded: (first, branch) => `if (_ft !== null && ${firstCond(first, '_ft', ids)}) ${branch}`,
    choice: (peek, tries, total) => `${peek ? 'const _ft = peek(); ' : ''}${tries.join(' ')}${total ? '' : ' return false;'}`,
    predictive: (arms) => `const t = peek(); if (t === null) return false; ${arms.map((a) => `if (${firstCond(a.first, 't', ids)}) ${a.branch}`).join(' else ')} return false;`,
    // A shape's step: its slot tagged; a marked body's slots preceded by the iteration marker.
    // A call of an rd rule that reads inherited attributes sets each (restored after the call); a
    // threaded repetition starts from its state; a threaded body computes the next one.
    ...(SHAPE && m === 'w' ? { shaped: (s: Step, body: string) => {
      const iv = (x: ShapeInhVal) => ('copy' in x ? `_iv[${x.copy}]` : J(x.c));
      let core = body;
      for (const { k, v } of s.inh ?? []) core = `_ipop(${k}, _ipush(${k}, ${iv(v)}), ${core})`;
      if (s.threadInit) core = `_ipop(${s.threadInit.k}, _ipush(${s.threadInit.k}, ${iv(s.threadInit.v)}), ${core})`;
      const tagged = s.tag !== undefined ? `(${core} && _tag(${s.tag}))` : core;
      const rec = (x: string) => (s.rec !== undefined ? `(${x} && (_q${s.rec} = _n, true))` : x);
      if (s.mark === undefined) return rec(tagged);
      return rec(s.thread ? `_iterT(${s.mark}, ${fn(tagged)}, ${s.thread.next}, ${s.thread.k})` : `_iter(${s.mark}, ${fn(tagged)})`);
    } } : {}),
  };
  return L;
}
const stepCond = (s: Step, ids: LexIdPlan, m: Mode): string => stepExpr(s, tsSteps(ids, m));
// An arm's form when it won (assign-targets.ts ArmForm): a Pratt arm keeps its own low bits over a unit arm's.
const armFormTs = (f: ArmForm, pratt: boolean): string => (f.k === 'const' ? `${f.v}` : f.k === 'acc' ? '_accF' : pratt ? '(_form & -4)' : '_form');
// The low bits of a form (FORM_LOW), in a grammar with target contexts; the form itself otherwise.
const lowTs = (ir: { assignTargets?: AssignTargetsIR }, f: string): string => (ir.assignTargets ? `(${f} & 3)` : f);

// ParserIR.lookaheads, one function each, in recognize form (ParserIR.forms): whether the body
// matches here; it undoes the position (a Pratt rule it runs leaves nothing behind: its node is
// dropped).
function lookFns(ir: ParserIR, ids: LexIdPlan): string {
  return ir.lookaheads.map((body, id) => `function look${id}(): boolean { ${ckptTs('r')} const m = ${body.map((x) => stepCond(x, ids, 'r')).join(' && ')}; ${undoTs('r')} return m; }\n`).join('');
}

// ParserIR.shared, one function per form it is printed in (ParserIR.forms): the step, run against
// the caller's children (building: the child stack; recognized, none). It undoes nothing: a failed
// step leaves what it advanced and appended for the construct around its site to undo, as the
// inlined step did.
function sharedFns(ir: ParserIR, ids: LexIdPlan, m: Mode): string {
  const has = m === 'r' ? ir.forms.recognizeShared : ir.forms.buildShared;
  return ir.shared.map((s, id) => (has[id] ? `function sub${id}${SUFFIX[m]}(): boolean { ${stepStmts(s, tsSteps(ids, m))} }\n` : '')).join('');
}

// A rule in recognize form (ParserIR.forms): whether it matches here, advancing past it. An rd
// rule has rdRuleW's control flow building nothing: its longest match compares end positions only
// (a tie only chooses which node, and none is built). A Pratt rule runs its building form and
// drops the node.
function ruleR(r: RdRule | PrattRule, ids: LexIdPlan, memo: string[]): string {
  if (r.kind === 'pratt') return `function parse${r.name}R(): boolean { return _drop(_n, parse${r.name}W()); }`;
  const k = memo.indexOf(r.name);
  if (k < 0) return ruleShell(r, ids, tsRules(r, ids, 'r'));
  // A kept rule (ParserIR.memo): its recognizer runs through _memo.
  return `function parse${r.name}R(): boolean { return _memo(${k}, parse${r.name}Run); }\n${ruleShell(r, ids, tsRules(r, ids, 'r', `parse${r.name}Run`))}`;
}
// A rule's pick function (parser-ir.ts pickShell), over its recognize form: -2 no pair live, else
// the winner of its candidates (-1: none), the live frame entered (the caller leaves it: _pkDepth).
function pickTs(r: RdRule, ids: LexIdPlan): string {
  return pickShell(r, ids, tsRules(r, ids, 'r'), {
    fn: (lines) => `function pick${r.name}(): number {\n${lines.join('\n')}\n}`,
    open: '  const save = pos;\n  let bestPos = save, pi = -1;\n  const _ft = peek();',
    live: (alts) => `  if (_ft === null || !(${alts.map((c) => (c.length ? `(${c.join(' && ')})` : 'true')).join(' || ')})) return -2;\n  _pickIn();`,
    cand: (i, cond) => `{ if (${cond} && (pos > bestPos || pos === bestPos && ${i} < pi)) { bestPos = pos; pi = ${i}; } back(save); }`,
    close: '  return pi;',
  });
}
// Recognize, then build (parser-ir.ts markPicks): the kept ends of the rules in ParserIR.memo, per
// (position, rule): the epoch they belong to, the end (-1: no match), the run's folded look
// extent and its last peek, and the context word (where the parse has one). An epoch is one
// outermost live frame (_pickIn / _pickOut): no end outlives the call it was found in, and none
// is read over another token list (a capped one: the run then keeps nothing).
function memoRuntimeTs(ir: ParserIR): string {
  const n = ir.memo?.length ?? 0;
  if (n === 0) return '';
  const ctx = hasCtxSteps(ir), w = ctx ? 5 : 4;
  return `let _mm = new Int32Array(0);
let _mmToks: Tok[] = toks;
let _pkEpoch = 0, _pkDepth = 0;
function _pickIn(): void { if (_pkDepth++ === 0 || _mmToks !== toks) { _mmToks = toks; if (++_pkEpoch === 0x7fffffff) { _mm.fill(0); _pkEpoch = 1; } } }
function _memo(k: number, run: () => boolean): boolean {
  if (_pkDepth === 0 || _mmToks !== toks) return run();
  const at = (pos * ${n} + k) * ${w};
  if (at >= _mm.length) { const g = new Int32Array((toks.length + 1) * ${n * w}); g.set(_mm); _mm = g; }
  if (_mm[at] === _pkEpoch${ctx ? ` && _mm[at + 4] === _ctx` : ''}) {
    if (_mm[at + 2]! > maxLook) maxLook = _mm[at + 2]!;
    peekEnd = _mm[at + 3]!;
    if (_mm[at + 1]! < 0) return false;
    pos = _mm[at + 1]!;
    return true;
  }
  const ml = maxLook;
  maxLook = 0;
  const ok = run();
  _mm[at] = _pkEpoch; _mm[at + 1] = ok ? pos : -1; _mm[at + 2] = maxLook; _mm[at + 3] = peekEnd;${ctx ? ' _mm[at + 4] = _ctx;' : ''}
  if (ml > maxLook) maxLook = ml;
  return ok;
}
`;
}

/** An rd rule in building form, over the child stack. It returns whether it matched;
 *  matched, its node is the one slot it left on the stack (at the height `b` it found), else the
 *  stack is back at `b`. */
function rdRuleW(r: RdRule, ids: LexIdPlan): string {
  return ruleShell(r, ids, tsRules(r, ids, 'w'));
}

// The TS spelling of an rd rule's shell (parser-ir.ts, ruleShell) in form m: building ('w')
// keeps the child stack's height `b` beside the position and finishes the node (finR); a candidate
// that wins is moved down to `b` over the best it beat (candTs).
function tsRules(r: RdRule, ids: LexIdPlan, m: Mode, fnName = `parse${r.name}${m === 'w' ? 'W' : 'R'}`): RuleLowering {
  const w = m === 'w';
  // A rule of the target closure (RdRule.altForm) returns its winning arm's form in _form.
  const tf = w ? r.altForm : undefined;
  const setForm = (i: number) => (tf && tf[i]!.k !== 'unit' ? ` _form = ${armFormTs(tf[i]!, false)};` : '');
  return {
    steps: tsSteps(ids, m),
    fn: (lines) => `function ${fnName}(): boolean {\n${lines.join('\n')}\n}`,
    ind: '  ',
    noTokens: 'toks.length === 0',
    ifThen: (test, then) => `if (${test}) ${then}`,
    first: (f) => firstCond(f, 't', ids),
    accept: (i) => (w ? `{ ${finRTs(r.twinOf ?? r.name, `alt${i}`, 'b', 'save')};${setForm(i)} return true; }` : 'return true;'),
    open: () => (w ? '  const save = pos, b = _n;' : '  const save = pos;'),
    peekOrFail: '  const t = peek(); if (t === null) return false;',
    armJoin: ' ',
    fail: (clean) => (w ? (clean ? '  return false;' : '  back(save); _n = b;\n  return false;') : '  back(save);\n  return false;'),
    openBest: (d) => (w ? `  const save = pos, b = _n;\n  let bestPos = save${biTs(d)}${tf ? ', bfm = 0' : ''};` : '  const save = pos;\n  let bestPos = save;'),
    peekOpt: '  const _ft = peek();',
    cand: (d, i, cond) => candTs(d, i, m, cond, `${finRTs(r.twinOf ?? r.name, `alt${i}`, 'c', 'save')}; _keep(b, c); bestPos = pos;${markTs(d, i)}${tf ? ` bfm = ${armFormTs(tf[i]!, false)};` : ''}`),
    guard: (g, keyed, stmt) => { const c = guardCond(g, '_ft', keyed); return ifTs(c.length && !keyed ? ['_ft !== null', ...c] : c, stmt); },
    dispatch: dispatchTsL('_ft'),
    closeBest: w ? `  pos = bestPos;${tf ? '\n  _form = bfm;' : ''}\n  return _n !== b;` : '  pos = bestPos;\n  return bestPos > save;',
    commitPeek: '  const _ft = peek();',
    guardConds: (g) => guardCond(g, '_ft', false),
    commit: (i, conds, cond, undo, nullable) => commitTs(conds, w
      ? `{ const s = pos, b = _n; if (${cond}${nullable ? ' && pos > s' : ''}) { ${finRTs(r.twinOf ?? r.name, `alt${i}`, 'b', 's')};${setForm(i)} return true; }${undo ? ' back(s); _n = b;' : ''} }`
      : `{ ${undo ? 'const s = pos; ' : ''}if (${cond}${nullable ? ' && pos > s' : ''}) return true;${undo ? ' back(s);' : ''} }`, 'return false;'),
    commitFail: '{ return false; }',
    commitSw: commitSwTs('_ft'),
    pick: w ? {
      frame: (cases, walk) => `  const pi = pick${r.name}();\n  if (pi !== -2) {\n  switch (pi) {\n${cases.map((c) => `  case ${c.i}: ${c.stmt} break;`).join('\n')}\n  }\n  _pkDepth--;\n  } else {\n${walk}\n  }`,
    } : null,
  };
}

// The entry rule in builder form (parser-ir entryShell), recording what incremental reuse
// needs: shape A one EntryMeta per top-level entry, shape B one EntryMeta per segment (kidCount:
// its root kids, in handles). Engine-side metadata only (R2): consumer handles are never read or
// mutated; _entryHs is a copy of the root's children.
const ENTRY_META_TS = `type EntryMeta = { tokStart: number; tokEnd: number; ext: number; off: number; end: number; kidCount: number };
let _entries: EntryMeta[] = [];
let _entryHs: any[] = [];
`;
function rdEntryWithReuseW(r: RdRule, plan: ReusePlan, ids: LexIdPlan): string {
  return entryShell(plan, ids, {
    topCall: (n) => `  return parse${n}W();`,
    topTry: (n) => `  { const sp = pos; if (parse${n}W()) return true; back(sp); }`,
    topFail: '  return false;',
    // Shape A's segment for the reuse driver: one top-level entry. The fresh loop keeps it inline:
    // a call per entry measured +9% TS blocks on dense-semi.ts (1325b4d).
    entryA: (topOne) => `${ENTRY_META_TS}function parseTopOneW(): boolean {
${topOne}
}
function parseTopEntryW(): EntryMeta | null {
  const sp = pos, c = _n;
  lookReset();
  if (!parseTopOneW()) { back(sp); _n = c; return null; }
  const s = c * _SW, tokStart = _sp[s + 2]!;
  return { tokStart, tokEnd: pos, ext: Math.max(pos, lookEnd()), off: _sp[s]!, end: _sp[s + 1]!, kidCount: _count(c) };
}
function parse${r.name}W(): boolean {
  const save = pos, b = _n;
  const localE: EntryMeta[] = [];
  for (;;) {
    const sp = pos, c = _n;
    lookReset();
    if (!parseTopOneW()) { back(sp); _n = c; break; }
    const s = c * _SW;
    localE.push({ tokStart: _sp[s + 2]!, tokEnd: pos, ext: Math.max(pos, lookEnd()), off: _sp[s]!, end: _sp[s + 1]!, kidCount: 1 });
  }
  _entries = localE;
  _entryHs = _kids(b);
  finR(${J(r.name)}, b, save);
  return true;
}`,
    // A segment's head: the head rule's node, when it matched and the builder kept a handle of it.
    headSeg: (rule) => `function parseHeadSegW(): EntryMeta | null {
  lookReset();
  const c = _n;
  optW(parse${rule}W);
  if (_count(c) === 0) return null;
  const s = c * _SW;
  const tokStart = _sp[s + 2]!, tokEnd = pos;
  const ext = Math.max(tokEnd, lookEnd());
  return { tokStart, tokEnd, ext, off: _sp[s]!, end: _sp[(_n - 1) * _SW + 1]!, kidCount: 1 };
}
`,
    headUse: `  {
    const meta = parseHeadSegW();
    if (meta) localE.push(meta);
  }
`,
    // A loop segment: its leading token, then the loop rule when it follows; its span runs from
    // that token to the last child it left (the token itself when the builder dropped every child).
    loopSeg: (kid, rule) => `function parseLoopSegW(): EntryMeta | null {
  const sp = pos, c = _n;
  lookReset();
  const t = peek();
  if (t === null || !matchTokW(${kid})) { back(sp); _n = c; return null; }
  optW(parse${rule}W);
  const tokStart = sp, tokEnd = pos;
  const end = _n > c ? _sp[(_n - 1) * _SW + 1]! : t.end;
  const ext = Math.max(tokEnd, lookEnd());
  return { tokStart, tokEnd, ext, off: t.off, end, kidCount: _count(c) };
}`,
    entryB: (headSeg, headUse, loopSeg) => `${ENTRY_META_TS}${headSeg}${loopSeg}
function parse${r.name}W(): boolean {
  const save = pos, b = _n;
  const localE: EntryMeta[] = [];
${headUse}  for (;;) {
    const meta = parseLoopSegW();
    if (meta === null) break;
    localE.push(meta);
  }
  _entries = localE;
  _entryHs = _kids(b);
  finR(${J(r.name)}, b, save);
  return true;
}`,
  });
}

/** A Pratt rule's operator tables: the operator row (parser-ir prattOpRow) as a Uint32Array
 *  indexed by lid, and the prefix tables (parser-ir prattOpTables) keyed by the operator's lid:
 *  an object literal with integer keys, which V8 keeps as indexed elements (no hashing). The
 *  typed-AST printers read the same tables. */
/** The prefix operator's operand binding power at the buffered token t (undefined: no prefix
 *  operator): a gated operator (`await`, PrattRule.prefix's `when`) is one only where the context
 *  word passes its test, so the test runs only when t is that operator. */
function preLookupTs(r: PrattRule, ids: LexIdPlan): string {
  const gated = prattOpTables(r, ids).pre.filter((p) => p.when !== undefined);
  const off = gated.map((p) => `(t.lid === ${p.lid} && (_ctx & ${p.when!.mask}) !== ${p.when!.val})`).join(' || ');
  return gated.length ? `(${off} ? undefined : ${r.name}_PRE[t.lid])` : `${r.name}_PRE[t.lid]`;
}
function tsPrattOpTables(r: PrattRule, ids: LexIdPlan): string {
  const ops = prattOpTables(r, ids);
  const rec = <T extends { lid: number }>(xs: T[], v: (x: T) => string | number) => `{ ${xs.map((x) => `${x.lid}: ${v(x)}`).join(', ')} }`;
  const set = <T extends { lid: number; tgt: boolean }>(xs: T[]) => `new Set<number>([${xs.filter((x) => x.tgt).map((x) => x.lid).join(', ')}])`;
  return `const ${r.name}_ROW = new Uint32Array([${prattOpRow(r, ids).rows.join(', ')}]);
const ${r.name}_PRE: Record<number, number> = ${rec(ops.pre, (p) => p.rbp)};
const ${r.name}_PRE_FORM: Record<number, number> = ${rec(ops.pre, (p) => p.form)};
const ${r.name}_PRE_TGT = ${set(ops.pre)};`;
}

/** A Pratt rule in building form, over the child stack (parser-ir prattShell): its operator
 *  row ${name}_ROW and tables _PRE, then `X_bpW` / `X_nudW`, which return whether they matched;
 *  matched, the node is the one slot left at the height `b` they found, else the stack is back at
 *  `b`. In the led loop the left operand is slot `b`: a led appends its other children after it,
 *  and `finP` finishes them all into slot `b`, the new left operand. */
// A NUD arm's capped flag (parser-ir NodeCap): 'tail' is the flag its trailing operand left.
const capTs = (cap: NodeCap): string => (cap === 'arm' ? 'true' : cap === 'tail' ? '_capped' : 'false');
// A NUD that matched nothing: the state its frame leaves when no arm won (prattRuleW's nudClose).
const NUD_FAIL_TS = '{ return nudNone(); }';
function prattRuleW(r: PrattRule, ir: ParserIR, ids: LexIdPlan): string {
  const d = r.nudDispatch;
  // Each arm's form (assign-targets.ts; without target contexts every one but the prefix arm's is 0).
  const fm = (i: number) => (r.nudForm ? armFormTs(r.nudForm[i]!, true) : `${nudLowForm(r, i)}`);
  const postTokForm = (k: number) => r.postfixTokForm?.[r.postfixToks.findIndex((tok) => kidOf(ids, tok) === k)] ?? 0;
  const lf = (f: string) => lowTs(ir, f);
  // The binary node's form: not a target, plus its leaf bits and those its left operand passes.
  // The operators a target context reads (parser-ir binLeftOps) are a switch behind the table's
  // test bit: every other operator tests what it did without contexts and its node's form is a constant.
  const leftOps = binLeftOps(prattOpTables(r, ids));
  // The demand operators of this rule (DemandIR.ops): their node is ASSIGNED, and a left operand
  // with a twin number goes to the cold `<rule>_demand` (demandFnsTs).
  const D = ir.assignTargets?.demand;
  const dem = demandLids(r, ids, D);
  const tgtFail = `(${leftOps.map((o) => `opLid === ${o.lid} ? ${o.ctx ? `(form & ${o.ctx}) !== ${o.ctx}` : 'false'} : `).join('')}${lf('form')} !== 0)`;
  const keep = leftOps.filter((o) => o.acc);
  const binF = r.binForm ? `${1 | r.binForm.leaf}${keep.length ? ` | ((info & ${OP_ROW.test}) !== 0 ? ${keep.map((o) => `opLid === ${o.lid} ? form & ${o.acc} : `).join('')}0 : 0)` : ''}` : dem.length ? `((info & ${OP_ROW.test}) !== 0 && (${dem.map((l) => `opLid === ${l}`).join(' || ')}) ? ${1 | D!.assigned} : 1)` : '1';
  // A NUD arm that won: its node at slot c finished (`fin`), _keep moves it over the best it beat.
  const won = (i: number, fin: string, form: string, tail: boolean, capped: string) =>
    `${fin === 'finR' ? finRTs(r.name, `nud${i}`, 'c', 'save') : finPTs(r.name, `nud${i}`, 'c')}; _keep(b, c); bestPos = pos;${markTs(d, i)} bf = ${form}; bt = ${tail}; bc = ${capped};`;
  // The postfix token arm a token kind (or the template head) selects: the first one declared.
  const postKey = (kid: number) => `post${r.postfixToks.findIndex((tok) => kidOf(ids, tok) === kid)}`;
  const L: PrattLowering = {
    steps: tsSteps(ids, 'w'),
    ifAll: ifTs,
    kidIs: (k) => `t.kid === ${k}`,
    lidIs: (l) => `t.lid === ${l}`,
    capBelow: (bp) => `minBp < ${bp}`,
    nudGuard: (g, keyed) => guardCond(g, 't', keyed),
    beats: (i, end) => beatsTs(d, end, i),
    leafEnd: 'save + 1',
    nudLeaf: (i) => `{ const c = _n; leafSlotW(tok_kind(t), t); pos++; ${won(i, 'finP', fm(i), false, 'false')} back(save); }`,
    tplCooked: `tplCooked(t, ${ir.tpl ? tlen(ir.tpl.open) : 0})`,
    nudTpl: (i, hole, ck) => `  if (t.kid === ${kidOf(ids, '$templateHead')}) { const c = _n; if (matchTemplateW(parse${hole}W${ck ? ', true' : ''}) && ${beatsTs(d, 'pos', i)}) { ${won(i, 'finP', fm(i), false, 'false')} } else _n = c; back(save); }`,
    nudSeq: (i, cond, tail, cap) => candTs(d, i, 'w', cond, won(i, 'finR', fm(i), tail, capTs(cap))),
    // An operand that parses but is not the target the operator requires fails the whole Pratt
    // call, whatever another arm matched.
    nudPrefix: (i) => `  { const pbp = ${preLookupTs(r, ids)};
    if (pbp !== undefined) {
      const c = _n;
      leafSlotW('$operator', t);
      pos++;
      if (${rsCall(r.name, 'operand', `${r.name}_bpW(pbp)`)}) {
        if (${lf('_form')} !== 0 && ${r.name}_PRE_TGT.has(t.lid)) { back(save); _n = b; _capped = false; return false; }
        if (${beatsTs(d, 'pos', i)}) { ${won(i, 'finP', `${r.name}_PRE_FORM[t.lid]!`, true, 'false')} } else _n = c;
      } else _n = c;
      back(save);
    } }`,
    dispatch: dispatchTsL('t'),
    // A committed arm (parser-ir.ts Commit) leaves what the frame's close would: its node (the
    // one slot at b), form, tail and capped flag; failing, no node and the frame's empty state.
    commitLeaf: (i, conds) => commitTs(conds, `{ const b = _n; leafSlotW(tok_kind(t), t); pos++; ${finPTs(r.name, `nud${i}`, 'b')}; _form = ${fm(i)}; _tail = false; return true; }`, NUD_FAIL_TS, true),
    commitSeq: (i, conds, cond, tail, cap, undo, nullable) => commitTs(conds, `{ const s = pos, b = _n; if (${cond}${nullable ? ' && pos > s' : ''}) { ${finRTs(r.name, `nud${i}`, 'b', 's')};${cap === 'tail' ? '' : ` _capped = ${capTs(cap)};`} _form = ${fm(i)}; _tail = ${tail}; return true; }${undo ? ' back(s); _n = b;' : ''} }`, NUD_FAIL_TS),
    commitPrefix: (i, conds) => commitTs(conds, `{ const pbp = ${preLookupTs(r, ids)};
    if (pbp !== undefined) {
      const save = pos, b = _n;
      leafSlotW('$operator', t);
      pos++;
      if (${rsCall(r.name, 'operand', `${r.name}_bpW(pbp)`)}) {
        if (${lf('_form')} !== 0 && ${r.name}_PRE_TGT.has(t.lid)) { back(save); _n = b; _capped = false; return false; }
        ${finPTs(r.name, `nud${i}`, 'b')}; _form = ${r.name}_PRE_FORM[t.lid]!; _tail = true; _capped = false; return true;
      }
      back(save); _n = b;
    } }`, NUD_FAIL_TS),
    commitFail: NUD_FAIL_TS,
    nudEnd: '}',
    commitSw: commitSwTs('t'),
    led: {
      tailOpen: '!tailClosed',
      lbpAbove: (lbp) => `${lbp} > minBp`,
      sameLine: '!t.nl',
      notLeftLeaf: (words) => `!${liftConst(ids, J(words))}.includes(headLeafTextW(b))`,
      when: (mask, val) => `(_ctx & ${mask}) === ${val}`,
      ifAll: (parts) => (parts.length ? `if (${parts.join(' && ')}) ` : ''),
    },
    ledArm: (i, cond, form, closes, exit, _clean, rebind, capsFromTail) => {
      // Matched: the node over the left operand; capped by its trailing operand, it returns at once (as `binary`).
      const ok = `${finPTs(r.name, `led${i}`, 'b')};${capsFromTail ? ` if (_capped) { _form = ${form}; return true; }` : ''} form = ${form};${closes ? ' tailClosed = true;' : ''} continue ledLoop;`;
      return `{${rsOf(r.name) ? `\n      ${rsCheck(r.name, J(rsOf(r.name)!.leds[i] ?? false), 'pos')}` : ''}
      const ledSave = pos;
      if (${cond}) { ${ok} }
      back(ledSave); _n = b + 1;${rebind ? `\n      if (${rebind}) { ${ok} }` : ''}${exit ? ' break ledLoop;' : ''}
    }`;
    },
    rebind: (p) => `rbScan(${rbSite(ids, [p.open, p.operand, p.sep, p.rest])}, ${p.sepLid}, 0)`,
    opRow: `    const row = ${r.name}_ROW[t.lid]!;`,
    // on the row's dense led index (cases 1..k)
    ledSwitch: (cases) => `    switch (row >>> ${OP_ROW.ledShift}) {
${cases.map((c) => `      case ${c.idx}:\n${c.arms.map((a) => `      ${a}`).join('\n')}${c.leaves ? '' : '\n        break;'}`).join('\n')}
    }`,
    postfixToks: (kids) => `    switch (t.kid) {
${kids.map((k) => `      case ${k}:
        if (!tailClosed) { leafSlotW(tok_kind(t), t); pos++; ${finPTs(r.name, postKey(k), 'b')}; form = ${postTokForm(k)}; continue ledLoop; }
        break;`).join('\n')}
    }`,
    postfixTpl: (hole) => `
    if (!tailClosed && t.kid === ${kidOf(ids, '$templateHead')}) { if (matchTemplateW(parse${hole}W)) { ${finPTs(r.name, ir.tpl ? postKey(kidOf(ids, ir.tpl.token)) : 'post0', 'b')}; form = ${ir.tpl ? postTokForm(kidOf(ids, ir.tpl.token)) : 0}; continue ledLoop; } }`,
    // a postfix lbp of 0 is no postfix operator (minBp >= 0)
    postfixOp: `    if ((row & ${OP_ROW.bpMask << OP_ROW.postShift}) !== 0 && (row >>> ${OP_ROW.postShift} & ${OP_ROW.bpMask}) > minBp && !tailClosed${r.postfixSameLine ? ' && !t.nl' : ''}) {
      if (${lf('form')} !== 0 && (row & ${OP_ROW.postTgt}) !== 0) { _n = b; return false; }
      leafSlotW('$operator', t); pos++; ${finPTs(r.name, 'postop', 'b')}; tailClosed = true; form = ${r.postForm ?? 1}; continue;
    }`,
    noBinary: `    break;
  }`,
    // the composite read (_opLid) only at a lead lid (the row's lead bit); an lbp of 0 is no operator
    binary: `${ids.gtComps.length === 0 ? `    const opLid = t.lid, info = row; _opN = 1; _opEnd = t.end;` : `    let opLid = t.lid, info = row;
    if ((row & ${OP_ROW.lead}) !== 0) { opLid = _opLid(t); info = ${r.name}_ROW[opLid]!; } else { _opN = 1; _opEnd = t.end; }`}
    if ((info & ${OP_ROW.bpMask}) <= minBp) break;
    if ((info & ${OP_ROW.test}) !== 0 && ${leftOps.length ? tgtFail : dem.length ? `(${lf('form')} !== 0 || (form & ${D!.defer}) !== 0 && !${r.name}_demand(opLid, form, p0, pos))` : `${lf('form')} !== 0`} || (info & ${OP_ROW.noUnary}) !== 0 && ${lf('form')} === 2) { _n = b; return false; }
    const ledSave = pos;
    opLeafW(t, opLid);
    pos += _opN;${rsOf(r.name) ? `
    { const lv = ${(() => { const bn = rsOf(r.name)!.bin; return 'fn' in bn ? `${bn.fn}(b, 0, 0)` : J(bn.c); })()}; ${rsCheck(r.name, 'lv', 'ledSave').replace(/\}$/, ' _opLid(t); opLeafW(t, opLid); pos += _opN; }')} }` : ''}
    if (!${rsCall(r.name, 'right', `${r.name}_bpW(info >>> ${OP_ROW.rbpShift} & ${OP_ROW.bpMask})`)}) { back(ledSave); _n = b + 1; break; }
    ${finPTs(r.name, 'bin', 'b')};
    if (_capped) { _form = ${binF}; return true; }
    form = ${binF};${prattTail(r) === 'none' ? '' : ' tailClosed = true;'}
  }`,
    entry: (bp) => `${tsPrattOpTables(r, ids)}
function parse${r.name}W(): boolean {
  return ${r.name}_bpW(${bp ? '0' : ''});
}`,
    bpOpen: (label, nudBp, bp, tail) => `function ${r.name}_bpW(${bp ? 'minBp: number' : ''}): boolean {
  const b = _n;${rsOf(r.name) ? ' const p0 = pos; let nr = 0;' : dem.length ? ' const p0 = pos;' : ''}
  if (!${r.name}_nudW(${nudBp ? 'minBp' : ''})) return false;
  let form = _form;
  if (_capped) return true;   // an assignment-level arrow admits no led${tail === 'none' ? '' : `
  ${tail === 'reassigned' ? 'let' : 'const'} tailClosed = _tail;`}
  ${label ? 'ledLoop: ' : ''}for (;;) {
    const t = peek();
    if (t === null) break;${rsOf(r.name) ? '\n    if (pos === _stop) break;' : ''}`,
    bpClose: `${rsOf(r.name) ? `  ${rsCheck(r.name, `_iv[${rsOf(r.name)!.k}]`, 'pos')}\n` : ''}  _capped = false;
  _form = form;
  return true;
}`,
    nudEnter: (bp) => `function ${r.name}_nudW(${bp ? 'minBp: number' : ''}): boolean {
  _capped = false;
  const t = peek();
  if (t === null) return false;`,
    nudOpen: `  const save = pos, b = _n;
  let bestPos = save${biTs(d)}, bf = 0, bt = false, bc = false;`,
    nudClose: `  // A sub-parse may leave _capped set (e.g. grouping a capped arrow): only a capped arm that
  // won makes THIS node capped.
  _capped = bc;
  _form = bf;
  _tail = bt;
  pos = bestPos;
  return _n !== b;
}`,
  };
  return prattShell(r, ir, ids, L);
}

/** The parse engine: the builder protocol, the child stack, the step helpers in building and
 *  recognize form, and every rule in the forms its call sites need (ParserIR.forms). parse() runs
 *  it with cstBuilder, parseWith() with the caller's builder. */
// The mixfix operand re-bind (rebind-family.ts, the one `rbScan`): each led that has one is a site,
// its four steps (connector, operand, L2, the rest) the cases of `rbStep`. The engine's part: a mark
// is the position and the child stack's height, the cap `toks` sliced and put back (linear, on the
// failure path only).
const RB_SITES = new WeakMap<LexIdPlan, string[][]>();
function rbSite(ids: LexIdPlan, steps: string[]): number {
  let m = RB_SITES.get(ids);
  if (m === undefined) RB_SITES.set(ids, (m = []));
  m.push(steps);
  return m.length - 1;
}
function rebindRuntimeTs(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms): string {
  if (!hasRebind(ir)) return '';
  const sites = RB_SITES.get(ids) ?? [];
  return `
let rbMark_r1 = 0, rbMark_r2 = 0, rbMark_r3 = 0;
function rbMark(): number { rbMark_r1 = _n; return pos; }
function rbReset(p: number, s: number, _c: number, _e: number): void { back(p); _n = s; }
function rbPos(): number { return pos; }
function rbTokLid(i: number): number { return toks[i]!.lid; }
function rbCapped(led: number, i: number, d: number): boolean { const full = toks; toks = full.slice(0, i); const ok = rbStep(led, 1, d); toks = full; return ok; }
function rbStep(led: number, k: number, _d: number): boolean {
  switch (led * 4 + k) {
${sites.flatMap((st, i) => st.map((c, k) => `    case ${i * 4 + k}: return ${c};`)).join('\n')}
  }
  return false;
}
${shared.rebindFamily(ir, 'free')}
${shared.rebindFamily(ir, 'methods')}`;
}
// Declared target contexts (assign-targets.ts): the open container's accumulator `_acc` (its pass
// bits and the last bits of a child that must stay final; an enclosing one's is an argument in its
// arm's frame: _accSwap's result passed to _accEnd), and `_accF`, the form of the container arm that just matched.
function targetRuntimeTs(t: AssignTargetsIR): string {
  return `let _acc = 0, _accF = 0;
function _accSwap(init: number): number { const prev = _acc; _acc = init; return prev; }
function _accEnd(prev: number, ok: boolean, low: number, last: number): boolean { if (ok) { const p = _acc & ${t.passes}; _accF = p | low | ((p << 1) & last); } _acc = prev; return ok; }
function _accK(m: number): boolean { _acc = (_acc & ~((_acc >> 1) & ${t.passes}) & (_form | ~m) & ${t.passes}) | (_form & (m << 1)); return true; }
function _accS(): boolean { _acc &= ~((_acc >> 1) & ${t.passes}); return true; }
`;
}
// The demand form of a target context (parser-ir.ts DemandIR): the twins (each container arm's
// accumulating steps, `_twin<k>`; the closure's rd rules, `parse<rule>__twinW`), `_dfix` (a twin's
// Pratt child: its form read as the eager plan's), `_twinForm` (twin k over p0..stop by
// reparseFrom, src/ir/reparse-family.ts: its form, 0 when it fails), and per rule the cold
// `<rule>_demand` its demand operators reach on a left operand with a twin number.
function demandFnsTs(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms): string {
  const D = ir.assignTargets?.demand;
  if (!D) return '';
  const S = tsSteps(ids, 'w');
  const twinOf = (f: string) => `((${f} >> ${DEFER_SHIFT}) & 7) - 1`;
  return `
let _rpAt = -1, _rpN = 0, _rpOver = 0, rpMark_r1 = 0, rpMark_r2 = 0, rpMark_r3 = 0;
export function demandRestarts(): { restarts: number; overBound: number } { return { restarts: _rpN, overBound: _rpOver }; }
function rpMark(): number { rpMark_r1 = _n; return pos; }
function rpReset(p: number, s: number, _c: number, _e: number): void { back(p); _n = s; }
function rpPos(): number { return pos; }
function rpAt(): number { return _rpAt; }
function rpSetAt(p: number): void { _rpAt = p; }
function rpCount(over: boolean): void { _rpN++; if (over) _rpOver++; }
function rpTwin(k: number): boolean {
  switch (k) {
${D.twins.map((t) => `    case ${t.k}: return _twin${t.k}();`).join('\n')}
  }
  return false;
}
${D.twins.map((t) => `// twin of arm ${t.arm} of ${t.rule}\nfunction _twin${t.k}(): boolean { return ${demandTwinCond(t, S)}; }`).join('\n')}
${D.rd.map((r) => rdRuleW(r, ids)).join('\n')}
${shared.reparseFamily()}
function _twinForm(k: number, p0: number, stop: number): number { return reparseFrom(p0, stop, k) ? _accF : 0; }
function _dfix(p: number, ok: boolean): boolean {
  if (!ok) return false;
  const f = _form;
  _form = (f & ${D.assigned}) !== 0 ? ${D.pass} : (f & ${D.defer}) !== 0 ? _twinForm(${twinOf('f')}, p, pos) : _capped ? 0 : (f & 3) === 0 ? ${D.pass} : 0;
  return true;
}
${ir.rules.filter((r): r is PrattRule => r.kind === 'pratt' && demandLids(r, ids, D).length > 0).map((r) => `function ${r.name}_demand(op: number, form: number, p0: number, stop: number): boolean {
  if (${demandLids(r, ids, D).map((l) => `op !== ${l}`).join(' && ')}) return true;
  // The re-parse reads operators of its own: the operator read here (_opN, _opEnd) is kept for its leaf.
  const n = _opN, e = _opEnd;
  const ok = (_twinForm(${twinOf('form')}, p0, stop) & ${D.pass}) !== 0;
  _opN = n; _opEnd = e;
  return ok;
}`).join('\n')}`;
}
function engineRuntime(ir: ParserIR, ids: LexIdPlan): string {
  const reuse = ir.reuse;
  const ruleFns = [...ir.rules.filter((r) => ir.forms.buildRules.includes(r.name)).map((r) => {
    if (r.kind === 'pratt') return prattRuleW(r, ir, ids);
    if (reuse && r.name === ir.entry) return rdEntryWithReuseW(r, reuse, ids);
    return rdRuleW(r, ids);
  }), ...ir.rules.filter((r) => ir.forms.recognizeRules.includes(r.name)).map((r) => ruleR(r, ids, ir.memo ?? [])),
    ...ir.rules.filter((r): r is RdRule => r.kind === 'rd' && r.pick !== undefined && ir.forms.buildRules.includes(r.name)).map((r) => pickTs(r, ids))].join('\n\n');
  const ck = tplCookedUsed(ir);
  const matchTemplateW = ir.tpl ? `// interp: the rule that parses each \`\${…}\` hole — the one the matching reference declares.${ck ? `
// ck: each piece must have a cooked value (a \`cooked\` reference: tplCooked).` : ''}
// Matched, the template node is one slot at the height it found; else the stack is back there.
function matchTemplateW(interp: () => boolean${ck ? ', ck = false' : ''}): boolean {
  const t = peek();
  if (t === null || t.kid !== ${kidOf(ids, '$templateHead')}${ck ? ` || ck && !tplCooked(t, ${tlen(ir.tpl!.open)})` : ''}) return false;
  const save = pos, c = _n;
  leafSlotW('$templateHead', t); pos++;
  for (;;) {
    ${ir.tpl?.holeCtx ? `const _hc = _ctx; _ctx = ${ctxWord(ir.tpl.holeCtx.keep, ir.tpl.holeCtx.set, '_hc')}; const _ok = interp(); _ctx = _hc;
    if (!_ok) { back(save); _n = c; return false; }` : 'if (!interp()) { back(save); _n = c; return false; }'}
    const next = peek();
    if (next === null) { back(save); _n = c; return false; }
${ck ? `    if (ck && (next.kid === ${kidOf(ids, '$templateMiddle')} || next.kid === ${kidOf(ids, '$templateTail')}) && !tplCooked(next, ${tlen(ir.tpl!.interpClose)})) { back(save); _n = c; return false; }
` : ''}    if (next.kid === ${kidOf(ids, '$templateMiddle')}) { leafSlotW('$templateMiddle', next); pos++; continue; }
    if (next.kid === ${kidOf(ids, '$templateTail')}) { leafSlotW('$templateTail', next); pos++; break; }
    back(save); _n = c; return false;
  }
  finR('$template', c, save);
  return true;
}
` : '';
  return `// ─── Builder API: the parse engine, driven by a Builder (parse(): cstBuilder) ─
// Builder must be pure / bottom-up. Backtracking drops what the builder returned for an attempt
// that lost — there is no rollback callback; discarded handles become garbage.
// Optional shift: method presence (builder.shift == null → Doc.edit fresh parseWith).
// treeEq on validate: only when builder === cstBuilder (rust SUPPORTS_TREE_EQ analogue).
export type Builder<H> = {
  leaf(tokenType: string, kid: number, lid: number, off: number, end: number): H | null;
  node(rule: string, children: H[], off: number, end: number): H | H[] | null;
  /** Optional incremental shift. Missing → Doc.edit degenerates to fresh parseWith. */
  shift?(h: H, byteDelta: number, tokDelta: number): H;
};
let _builder: Builder<any> = null!;
// The child stack: the children of every node under construction, one SLOT per child, slots 0.._n-1.
// A slot holds what the builder returned for the child in _hs, and its span in _sp, _SW int32s per
// slot: off, end, tokStart, headOff, headEnd (the first leaf's span), kind — 1: one handle, 2: an
// array of handles to splice in, 0: none (the builder dropped it; its span still counts). A mark
// is the height _n (with the position); undoing an attempt sets _n back and allocates nothing.
// Finishing a node replaces its children's slots with the node's own slot; its children array is
// allocated there, once, at its exact size (_kids), so an attempt that does not finish never has
// one. Both buffers are kept across parses (parseWith clears what _hs still references).
const _SW = 6;
let _hs: any[] = [];
let _sp = new Int32Array(_SW * 256);
let _n = 0;
function _slot(h: any, kind: number, off: number, end: number, tokStart: number, headOff: number, headEnd: number): void {
  const s = _n * _SW;
  if (s === _sp.length) { const a = new Int32Array(s * 2); a.set(_sp); _sp = a; }${SHAPE ? `
  _tg[_n] = -1;` : ''}
  _hs[_n++] = h;
  _sp[s] = off; _sp[s + 1] = end; _sp[s + 2] = tokStart; _sp[s + 3] = headOff; _sp[s + 4] = headEnd; _sp[s + 5] = kind;
}
// The handles of slots b.._n-1 (spliced arrays flattened, dropped children left out), as a new array of exactly their count.
function _kids(b: number): any[] {
  for (let i = b; i < _n; i++) if (_sp[i * _SW + 5] !== 1) return _spread(b);
  return _hs.slice(b, _n);
}
function _spread(b: number): any[] {
  const out = new Array(_count(b));
  let k = 0;
  for (let i = b; i < _n; i++) {
    const kind = _sp[i * _SW + 5];
    if (kind === 1) out[k++] = _hs[i];
    else if (kind === 2) for (const h of _hs[i] as any[]) out[k++] = h;
  }
  return out;
}
// How many handles slots c.._n-1 hold.
function _count(c: number): number {
  let k = 0;
  for (let i = c; i < _n; i++) { const kind = _sp[i * _SW + 5]; k += kind === 1 ? 1 : kind === 2 ? (_hs[i] as any[]).length : 0; }
  return k;
}
// The node over slots b.._n-1 replaces them as one slot at b: the builder's node, with the span
// from the first child to the last and the first child's head.
function _put(rule: string, b: number, off: number, end: number, tokStart: number, headOff: number, headEnd: number): void {
  const r = _builder.node(rule, _kids(b), off, end);
  _n = b;
  _slot(r, r === null ? 0 : Array.isArray(r) ? 2 : 1, off, end, tokStart, headOff, headEnd);
}
// An rd rule's node (and a template's), tried from token save: with no child, its span is empty at that token.
function finR(rule: string, b: number, save: number): void {
  if (_n > b) { const s = b * _SW; _put(rule, b, _sp[s]!, _sp[(_n - 1) * _SW + 1]!, save, _sp[s + 3]!, _sp[s + 4]!); return; }
  const off = save < toks.length ? toks[save]!.off : 0;
  _put(rule, b, off, off, save, off, off);
}
// A Pratt rule's node: it starts at its first child's token (with none, at offset 0 and the current token).
function finP(rule: string, b: number): void {
  if (_n > b) { const s = b * _SW; _put(rule, b, _sp[s]!, _sp[(_n - 1) * _SW + 1]!, _sp[s + 2]!, _sp[s + 3]!, _sp[s + 4]!); return; }
  _put(rule, b, 0, 0, pos, 0, 0);
}
// A longest-match candidate's node, just finished at slot c, becomes the list's best at slot b,
// over the best it beat (if any: slot b, with c = b + 1).
function _keep(b: number, c: number): void {
  if (c === b) return;
  _hs[b] = _hs[c];${SHAPE ? `
  _tg[b] = _tg[c]; _ar[b] = _ar[c];${shapeKeepTs(SHAPE)}` : ''}
  _sp.copyWithin(b * _SW, c * _SW, c * _SW + _SW);
  _n = b + 1;
}
// A leaf the builder keeps, as a slot (a dropped one leaves none: a step's literal or token).
function leafW(ttype: string, t: Tok): void {
  const h = _builder.leaf(ttype, t.kid, t.lid, t.off, t.end);
  if (h !== null) _slot(h, 1, t.off, t.end, pos, t.off, t.end);
}
// A leaf whose span counts whether or not the builder keeps it (a Pratt operand or operator, a template part).
function leafSlotW(ttype: string, t: Tok): void {
  const h = _builder.leaf(ttype, t.kid, t.lid, t.off, t.end);
  _slot(h, h === null ? 0 : 1, t.off, t.end, pos, t.off, t.end);
}
// A binary operator leaf: the composite _opLid just read (lid, _opN tokens, ending at _opEnd).
function opLeafW(t: Tok, lid: number): void {
  const h = _builder.leaf('$operator', t.kid, lid, t.off, _opEnd);
  _slot(h, h === null ? 0 : 1, t.off, _opEnd, pos, t.off, _opEnd);
}
function headLeafTextW(b: number): string { return _src.slice(_sp[b * _SW + 3], _sp[b * _SW + 4]); }
// A literal is a \`$keyword\` leaf when it is a word (the lids from _LID_KW on), else \`$punct\`.
function matchLitW(lid: number): boolean {
  const t = peek();
  if (t === null || t.lid !== lid) return false;
  leafW(lid >= _LID_KW ? '$keyword' : '$punct', t); pos++;
  return true;
}
function matchTokW(kid: number): boolean {
  const t = peek();
  if (t === null || t.kid !== kid) return false;
  leafW(KIND_STR[kid]!, t); pos++;
  return true;
}
function starW(once: () => boolean): boolean {
  for (;;) { const sp = pos, bk = _n; if (!once()) { back(sp); _n = bk; break; } }
  return true;
}
function starInW(k: number, once: () => boolean): boolean {
  while (ahead(k, true)) { const sp = pos, bk = _n; if (!once()) { back(sp); _n = bk; break; } }
  return true;
}
// A clean body (Step.clean) leaves no trace when it fails: no mark, nothing to undo.
function starC(once: () => boolean): boolean { while (once()); return true; }
function starInC(k: number, once: () => boolean): boolean { while (ahead(k, true) && once()); return true; }
function sepByCW(elem: () => boolean, delimLid: number): boolean { if (elem()) while (matchLitW(delimLid) && elem()); return true; }
function optW(body: () => boolean): boolean {
  const sp = pos, bk = _n; if (!body()) { back(sp); _n = bk; } return true;
}
function sepByW(elem: () => boolean, delimLid: number): boolean {
  // Match interpreter matchSep: restore on elem failure (zero elems OK; trailing delim keeps delim).
  const sp0 = pos, bk0 = _n;
  if (!elem()) { back(sp0); _n = bk0; return true; }
  for (;;) {
    // A failed delimiter match changes nothing: no mark before it.
    if (!matchLitW(delimLid)) break;
    const sp2 = pos, bk2 = _n;
    if (!elem()) { back(sp2); _n = bk2; break; }
  }
  return true;
}
function altLitW(lids: number[]): boolean {
  for (const lid of lids) if (matchLitW(lid)) return true;
  return false;
}
// A recognized Pratt rule (ParserIR.forms) runs its building form: its node, if any, is dropped
// from the stack back to height b.
function _drop(b: number, ok: boolean): boolean { _n = b; return ok; }
// The recognize forms (ParserIR.forms): the same tokens examined, nothing built.
function matchLitR(lid: number): boolean {
  const t = peek();
  if (t === null || t.lid !== lid) return false;
  pos++; return true;
}
function matchTokR(kid: number): boolean {
  const t = peek();
  if (t === null || t.kid !== kid) return false;
  pos++; return true;
}
function starR(once: () => boolean): boolean {
  for (;;) { const sp = pos; if (!once()) { back(sp); break; } }
  return true;
}
function starInR(k: number, once: () => boolean): boolean {
  while (ahead(k, true)) { const sp = pos; if (!once()) { back(sp); break; } }
  return true;
}
function optR(body: () => boolean): boolean {
  const sp = pos; if (!body()) back(sp); return true;
}
function sepByCR(elem: () => boolean, delimLid: number): boolean { if (elem()) while (matchLitR(delimLid) && elem()); return true; }
function sepByR(elem: () => boolean, delimLid: number): boolean {
  const sp0 = pos;
  if (!elem()) { back(sp0); return true; }
  for (;;) {
    // A failed delimiter match changes nothing: no mark before it.
    if (!matchLitR(delimLid)) break;
    const sp2 = pos;
    if (!elem()) { back(sp2); break; }
  }
  return true;
}
function altLitR(lids: number[]): boolean {
  for (const lid of lids) if (matchLitR(lid)) return true;
  return false;
}
${matchTemplateW}${lookFns(ir, ids)}${sharedFns(ir, ids, 'w')}${sharedFns(ir, ids, 'r')}${ruleFns}

/** The default builder: the CST (plain Node / Leaf objects); parse() is parseWith(src, cstBuilder). */
export const cstBuilder: Builder<Cst> = {
  leaf(tokenType, _kid, _lid, off, end) {
    return { tokenType, offset: off, end };
  },
  node(rule, children, off, end) {
    return { rule, children, offset: off, end };
  },${reuse ? `
  shift(h, byteDelta, tokDelta) {
    shiftSubtree(h, byteDelta, tokDelta);
    return h;
  },` : ''}
};
`;
}

/** The library's entry points over the engine: parse, parseWith, and the incremental Doc. */
// createDoc().edit: a lexer error in the relex is the text's own (the relexed stream equals a fresh
// lex: relex-family.ts), so the text is rejected and the Doc keeps no token stream (the next edit
// relexes it all).
function docRuntime(ir: ParserIR): string {
  const reuse = ir.reuse;
  const topReuse = reuse !== null;
  const shapeA = reuse?.kind === 'A';
  const shapeB = reuse?.kind === 'B';
  const hasHeadB = reuse?.kind === 'B' && reuse.hasHead;
  const entryCst = ir.entry;
  return `// The one handle slot i holds, when it holds exactly one (a root; a reused top-level entry).
function _soleOk(i: number): boolean { const k = _sp[i * _SW + 5]; return k === 1 || k === 2 && (_hs[i] as any[]).length === 1; }
function _sole(i: number): any { return _sp[i * _SW + 5] === 1 ? _hs[i] : (_hs[i] as any[])[0]; }
// The entry rule over toks from token 0 with builder: its root handle, or null (no match, input
// left over, or a root the builder dropped or spliced into several handles).
function runW<H>(builder: Builder<H>): H | null {
  pos = 0;
  lookReset();
  _builder = builder;
  _n = 0;
  const ok = parse${ir.entry}W() && pos === toks.length;
  const sole = ok && _soleOk(0);
  const root = sole ? _sole(0) as H : null;
  _hs.fill(null);   // the stack keeps no handle of this parse alive
  // Accepting or rejecting is the parser's verdict, never the builder's: an accepted parse whose
  // builder kept no single node for the root (the entry rule) breaks the builder contract.
  if (ok && !sole) throw new Error('the builder kept no node for the root rule of an accepted parse (a Builder must return one for the entry rule)');
  return root;
}

/**
 * parseWith: the grammar's parser driven by \`builder\`.
 * Handles are opaque — the parser never reads offset/end/tok* from H.
 * Builder must be pure; backtracking drops handles without notifying the builder.
 */
export function parseWith<H>(src: string, builder: Builder<H>): H | null {
  _enter(); try {
  _src = src;
  toks = lex(src);
  return runW(builder);
  } finally { _busy = false; }
}

/** Parse with builder over AlignMeta-backed toks (Doc.edit path; avoids relex). */
function parseWithMeta<H>(text: string, meta: AlignMeta[], builder: Builder<H>): { root: H | null; entries: any[]; entryHs: any[] } {
  _src = text;
  toks = toksFromMeta(text, meta);
  const root = runW(builder);
  if (root === null) return { root: null, entries: [], entryHs: [] };
  return {
    root,
    entries: ${topReuse ? '_entries.slice()' : '[] as any[]'},
    entryHs: ${topReuse ? '_entryHs.slice()' : '[] as any[]'},
  };
}
${topReuse ? `
function tryReuseW<H>(builder: Builder<H>, shift: (h: H, bd: number, td: number) => H, oldRootHs: H[], oldEntries: EntryMeta[], newText: string, newMeta: AlignMeta[], byteDelta: number, oldN: number, newN: number, prefix: number, suffix: number): { root: H; entries: EntryMeta[]; entryHs: H[]; reused: number } | null {
  ${tsTake(['prefixLen', 'suffixStart', 'prefixEnd'], 'reuseBounds', 'oldEntries, prefix, oldN, suffix')}
  const prefixMeta = oldEntries.slice(0, prefixLen);
  const suffixMeta = oldEntries.slice(suffixStart);
  const prefixKids = oldRootHs.slice(0, prefixEnd);
  const tokDelta = newN - oldN;
  _src = newText;
  toks = toksFromMeta(newText, newMeta);
  pos = prefixLen > 0 ? prefixMeta[prefixLen - 1]!.tokEnd : 0;
  _builder = builder;
  const midKids: H[] = [];
  const midMeta: EntryMeta[] = [];
  const finish = (adoptFrom: number): { root: H; entries: EntryMeta[]; entryHs: H[]; reused: number } | null => {
    ${tsTake(['newEntries', 'adopted'], 'reuseEntries', 'prefixMeta, midMeta, suffixMeta, adoptFrom, byteDelta, tokDelta')}
    const ka = reuseKids(oldEntries, prefixLen, prefixEnd, suffixStart + adoptFrom);
    const adoptedKids = oldRootHs.slice(ka, ka + adopted).map((h) => shift(h, byteDelta, tokDelta));
    const children: H[] = [...prefixKids, ...midKids, ...adoptedKids];
    ${tsTake(['offset', 'end', '', 'tokEnd'], 'reuseSpan', 'newEntries')}
    const savePos = pos;
    pos = tokEnd;
    const r = builder.node(${J(entryCst)}, children, offset, end);
    pos = savePos;
    if (r === null || Array.isArray(r)) return null;
    return { root: r as H, entries: newEntries, entryHs: children, reused: prefixLen + suffixMeta.length - adoptFrom };
  };
  const tryHit = (): { root: H; entries: EntryMeta[]; entryHs: H[]; reused: number } | null => {
    const at = reuseAdoptAt(suffixMeta, oldN, suffix, newN - pos);
    return at >= 0 ? finish(at) : null;
  };
  {
    const early = tryHit();
    if (early) return early;
    if (reuseGaveUp(suffixMeta, oldN, newN - pos)) return null;
  }
  ${hasHeadB ? `if (prefixLen === 0) {
    _n = 0;
    const meta = parseHeadSegW();
    for (const h of _kids(0)) midKids.push(h);
    _hs.fill(null);
    if (meta) {
      midMeta.push(meta);
      const hit = tryHit();
      if (hit) return hit;
      if (reuseGaveUp(suffixMeta, oldN, newN - pos)) return null;
    }
  }
  ` : ''}for (;;) {
    if (pos >= toks.length) {
      return tryHit();
    }
    _n = 0;
    const meta = ${shapeA ? 'parseTopEntryW' : 'parseLoopSegW'}();
    for (const h of _kids(0)) midKids.push(h);
    _hs.fill(null);
    if (meta === null) {
      return tryHit();
    }
    midMeta.push(meta);
    const hit = tryHit();
    if (hit) return hit;
    if (reuseGaveUp(suffixMeta, oldN, newN - pos)) return null;
  }
}
` : ''}
/**
 * createDoc: an incremental document parsed with \`builder\` (default cstBuilder). An edit relexes
 * a window and, when the builder can shift, reuses the top-level entries the edit cannot affect.
 * validate: align() also reports whether the token stream (and, with cstBuilder, the tree) equals
 * a fresh parse's, and with cstBuilder the recorded entries are checked against the old tree.
 */
export function createDoc<H = Node>(src: string, opts?: { validate?: boolean; builder?: Builder<H> }): { text(): string; root(): H | null; align(): Align | null; lexError(): { off: number; message: string } | null; edit(edits: Edit[]): H | null } {
  const builder = opts?.builder ?? (cstBuilder as unknown as Builder<H>);
  const isCst = builder === (cstBuilder as unknown as Builder<H>);
  const validate = opts?.validate === true;${topReuse ? `
  const supportsShift = typeof builder.shift === 'function';
  const shift = supportsShift ? builder.shift!.bind(builder) : null;` : ''}
  let text = src;
  let [prevToks, lexErr] = scanMeta(src);
  let align: Align | null = null;${topReuse ? `
  let entries: EntryMeta[] = [];
  let entryHs: H[] = [];` : ''}
  let root: H | null = null;
  // A text that does not lex: the state an edit to it leaves (no tokens, no tree; the next edit
  // relexes it all), so the Doc reaches every later text an edit makes (edited ≡ fresh).
  if (lexErr !== null) prevToks = [];
  else {
    _enter(); try {
    const got = parseWithMeta(src, prevToks, builder);
    root = got.root;${topReuse ? `
    entries = got.entries;
    entryHs = got.entryHs as H[];` : ''}
    } finally { _busy = false; }
  }
  return {
    text(): string { return text; },
    root(): H | null { return root; },
    align(): Align | null { return align; },
    // the lexer error of the current text (null when it lexes): the Doc then has no tree
    lexError(): { off: number; message: string } | null { return lexErr === null ? null : { off: lexErr.off, message: lexError(text, lexErr).message }; },
    edit(edits: Edit[]): H | null {
      _enter(); try {
      const oldText = text, oldToks = prevToks;
      // A lexer error (the generator's docRuntime): the text's own. A malformed edit throws
      // (editRange) before any state is assigned.
      const [nextText, nextToks, relexed, nextErr] = ${tsTarget.shared.relexEdits(ir, 'oldText', 'oldToks', 'edits')};
      text = nextErr === null ? nextText : applyEdits(oldText, edits);
      prevToks = nextToks;
      lexErr = nextErr;
      if (lexErr !== null) {
        prevToks = [];
        root = null;${topReuse ? `
        entries = [];
        entryHs = [];` : ''}
        const lexReject = { oldN: oldToks.length, newN: 0, prefix: 0, suffix: 0, relexed: 0, reused: 0 };
        align = validate ? { ...lexReject, streamEq: true, treeEq: isCst ? true : null } : lexReject;
        return null;
      }
      ${tsTake(['oldN', 'newN', 'prefix', 'suffix'], 'computeAlignCore', 'oldText, oldToks, text, prevToks')}
      const core = { oldN, newN, prefix, suffix, relexed };${topReuse ? `
      const byteDelta = text.length - oldText.length;` : ''}
      let reused = 0;
      let next: H | null = null;${topReuse ? `
      const forceFresh = !supportsShift || root === null;
      if (!forceFresh${shapeB ? ' && entries.length > 0' : ''}) {
        if (validate && isCst) assertEntriesVs${shapeA ? 'Nodes' : 'Kids'}(entries, root as unknown as Node);
        const got = tryReuseW(builder, shift!, entryHs, entries, text, prevToks, byteDelta, core.oldN, core.newN, core.prefix, core.suffix);
        if (got) { next = got.root; entries = got.entries; entryHs = got.entryHs; reused = got.reused; }
      }` : ''}
      if (next === null) {
        const got = parseWithMeta(text, prevToks, builder);
        next = got.root;${topReuse ? `
        entries = got.entries;
        entryHs = got.entryHs as H[];` : ''}
        reused = 0;
      }
      root = next;
      if (validate) {
        _busy = false;
        let streamEq = false;
        try { streamEq = checkStreamEq(text, prevToks); } catch { streamEq = false; }
        // treeEq: the tree against a fresh parse's, with cstBuilder only; any other builder's
        // handles are opaque, so it reports null (rust SUPPORTS_TREE_EQ=false).
        align = { ...core, reused, streamEq, treeEq: isCst ? checkTreeEq(text, root as unknown as Node | null) : null };
      } else {
        align = { ...core, reused };
      }
      return root;
      } finally { _busy = false; }
    },
  };
}
`;
}

// The Doc's token metadata, the relex family and the edit-time checks.
function docEditBlock(ir: ParserIR, shared: SharedAlgorithms): string {
  const topReuse = ir.reuse;
  const shapeA = topReuse?.kind === 'A';
  const shapeB = topReuse?.kind === 'B';
  const relexFamily = `\n// ---- relex family: generated from src/ir/relex-family.ts (shared by the TS / Go / Rust targets) ----\n${shared.relexFamily(ir)}\n`;
  const reuseFamily = `\n// ---- reuse family: generated from src/ir/reuse-family.ts (shared by the TS / Go / Rust targets) ----\n${shared.reuseFamily(ir)}\n`;
  // validate with cstBuilder: the tree against a fresh parse's, and (reusing entries) the recorded
  // entries against the old tree.
  const reuseFns = `
function cstJSON(n: Cst): string {
  return JSON.stringify(n);
}
function checkTreeEq(text: string, root: Node | null): boolean {
  try {
    const fresh = parse(text);
    if (root === null || fresh === null) return root === fresh;
    return cstJSON(root) === cstJSON(fresh as Cst);
  } catch { return root === null; }
}
${topReuse ? `function shiftSubtree(n: Cst, byteDelta: number, tokDelta: number): void {
  n.offset += byteDelta;
  n.end += byteDelta;
  if ('children' in n) for (const c of n.children) shiftSubtree(c, byteDelta, tokDelta);
}
${shapeA ? `function assertEntriesVsNodes(entries: EntryMeta[], oldRoot: Node): void {
  const oldKids = oldRoot.children as Node[];
  if (entries.length !== oldKids.length) throw new Error('entry count vs root kids: ' + entries.length + ' vs ' + oldKids.length);
  for (let i = 0; i < entries.length; i++) {
    const nd = oldKids[i]!;
    const e = entries[i]!;
    if (e.tokStart > e.tokEnd || e.ext < e.tokEnd || (i > 0 && entries[i - 1]!.tokEnd !== e.tokStart)) throw new Error('tok span entry ' + i);
    if (e.off !== nd.offset) throw new Error('off entry ' + i);
    if (e.end !== nd.end) throw new Error('end entry ' + i);
  }
}
` : ''}${shapeB ? `function assertEntriesVsKids(entries: EntryMeta[], oldRoot: Node): void {
  const oldKids = oldRoot.children;
  let k = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const first = oldKids[k]!;
    k += e.kidCount;
    const last = oldKids[k - 1]!;
    if ('rule' in first && e.off !== first.offset) throw new Error('off entry ' + i);
    if ('rule' in last && e.end !== last.end) throw new Error('end entry ' + i);
  }
}
` : ''}` : ''}`;
  const code = `export type Edit = { start: number; end: number; text: string };
// Packed Doc-state token. kind → kid+KIND_STR; text → src.slice(off,end);
// nl/lc/lb/hd packed in flags; pd/fd/td are narrow depths (paren/flow/template).
// All constructions go through mk_align/shift_align for V8 hidden-class monomorphism.
type AlignMeta = { off: number; end: number; kid: number; pd: number; fd: number; flags: number; td: number };
function am_nl(m: AlignMeta): boolean { return (m.flags & 1) !== 0; }
function am_lc(m: AlignMeta): boolean { return (m.flags & 2) !== 0; }
function am_lb(m: AlignMeta): boolean { return (m.flags & 4) !== 0; }
function am_hd(m: AlignMeta): boolean { return (m.flags & 8) !== 0; }
${ir.indent ? `// An indent grammar's token flags beyond nl (Tok.fl: comment 2, multi-line flow 4) in bits 16 / 32;
// bit 64: the lexer gave the token no literal id (algo-ir.ts MkMeta.l0).
function am_cmt(m: AlignMeta): boolean { return (m.flags & 16) !== 0; }
function am_flw(m: AlignMeta): boolean { return (m.flags & 32) !== 0; }
` : ''}function am_text(src: string, m: AlignMeta): string { return src.slice(m.off, m.end); }
function mk_align(off: number, end: number, kid: number, nl: boolean, fd: number, pd: number, lc: boolean, lb: boolean, hd: boolean, td: number${ir.indent ? ', fl: number, l0: boolean' : ''}): AlignMeta {
  return { off, end, kid, pd, fd, flags: (nl ? 1 : 0) | (lc ? 2 : 0) | (lb ? 4 : 0) | (hd ? 8 : 0)${ir.indent ? ' | (fl << 3) | (l0 ? 64 : 0)' : ''}, td };
}
function shift_align(m: AlignMeta, delta: number): AlignMeta {
  return { off: m.off + delta, end: m.end + delta, kid: m.kid, pd: m.pd, fd: m.fd, flags: m.flags, td: m.td };
}
type Align = { oldN: number; newN: number; prefix: number; suffix: number; relexed: number; reused: number; streamEq?: boolean; treeEq?: boolean | null };
// relex-family.ts editRange: a position (not inside a surrogate pair); a malformed edit.
function editPos(s: string, p: number): boolean {
  return Number.isInteger(p) && p >= 0 && p <= s.length && !((s.charCodeAt(p) & 0xFC00) === 0xDC00 && (s.charCodeAt(p - 1) & 0xFC00) === 0xD800);
}
function editReject(start: number, end: number, n: number): void {
  throw new RangeError('edit: start ' + start + ', end ' + end + ' is not a range of the text (length ' + n + ')');
}
${relexFamily}${reuseFamily}
function toksFromMeta(text: string, meta: AlignMeta[]): Tok[] {
  return meta.map((m) => {
    const tx = am_text(text, m);
    ${ir.indent ? 'const t = ' : 'return '}mk_tok(m.off, m.end, am_nl(m), m.kid, ${ir.indent ? '(m.flags & 64) !== 0 ? 0 : ' : regionKids(ir, buildLexIdPlan(ir)).length ? `${regionKids(ir, buildLexIdPlan(ir)).map((k) => `m.kid === ${k}`).join(' || ')} ? 0 : ` : ''}lid_of(tx));${ir.indent ? `
    t.fl = (m.flags >> 3) & ${TOK_COMMENT | TOK_FLOW};
    return t;` : ''}
  });
}
${reuseFns}`;
  return code;
}

// ─── Shape AST codegen (SH1/SH2-0) ────────────────────────────────────────────

type ShapeStepKind =
  | 'lit' | 'tok' | 'rule' | 'ruleBp' | 'star' | 'opt' | 'sep'
  | 'altlit' | 'alt' | 'look' | 'ahead' | 'aheadCtx' | 'seq' | 'sameLine' | 'when' | 'ctx';
type ShapePrattKind =
  | 'atom' | 'group' | 'prefix' | 'binary' | 'postfix' | 'postfixTok'
  | 'led' | 'nudSeq' | 'nudCapped' | 'template';
type ShapeUnsupported = { rule: string; construct: string };

const SHAPE_STEP_KINDS: readonly ShapeStepKind[] = [
  'lit', 'tok', 'rule', 'ruleBp', 'star', 'opt', 'sep',
  'altlit', 'alt', 'look', 'ahead', 'aheadCtx', 'seq', 'sameLine', 'when', 'ctx',
];
const SHAPE_PRATT_KINDS: readonly ShapePrattKind[] = [
  'atom', 'group', 'prefix', 'binary', 'postfix', 'postfixTok',
  'led', 'nudSeq', 'nudCapped', 'template',
];

type ShapeEmitCtx = {
  rule: string;
  look: readonly Alt[];   // ParserIR.lookaheads: the body a `look` step runs
  step: Record<ShapeStepKind, number>;
  pratt: Record<ShapePrattKind, number>;
  unsupported: ShapeUnsupported[];
  note: (construct: string) => void;
};

function newShapeEmitCtx(rule: string, look: readonly Alt[]): ShapeEmitCtx {
  const step = Object.fromEntries(SHAPE_STEP_KINDS.map((k) => [k, 0])) as Record<ShapeStepKind, number>;
  const pratt = Object.fromEntries(SHAPE_PRATT_KINDS.map((k) => [k, 0])) as Record<ShapePrattKind, number>;
  const unsupported: ShapeUnsupported[] = [];
  return {
    rule,
    look,
    step,
    pratt,
    unsupported,
    note: (construct: string) => { unsupported.push({ rule, construct }); },
  };
}

function mergeShapeEmitCtx(into: ShapeEmitCtx, from: ShapeEmitCtx): void {
  for (const k of SHAPE_STEP_KINDS) into.step[k] += from.step[k];
  for (const k of SHAPE_PRATT_KINDS) into.pratt[k] += from.pratt[k];
  into.unsupported.push(...from.unsupported);
}

function isFieldBindObj(bind: FieldBind): bind is Exclude<FieldBind, 'opText'> {
  return typeof bind !== 'string';
}

function shapeSpanFields(spans: ShapeSpec['spans']): string {
  if (spans === 'none') return '';
  if (spans === 'required') return 'off: number; end: number;';
  return 'off?: number; end?: number;';
}

function shapeTsTypeHint(hint: string | string[] | undefined, fallback: string): string {
  if (!hint) return fallback;
  return Array.isArray(hint) ? hint.join(' | ') : hint;
}

function collectNodeTypes(shapeIR: ShapeIR): Map<string, NodeShape> {
  const out = new Map<string, NodeShape>();
  const walk = (s: RuleShape): void => {
    if (s.kind === 'node') out.set(s.type, s);
    else if (s.kind === 'choice') for (const a of s.arms) walk(a.shape);
    else if (s.kind === 'pratt') {
      for (const k of ['atom', 'group', 'nudSeq', 'nudCapped', 'prefix', 'binary', 'postfix', 'led', 'postfixTok', 'template'] as const) {
        const x = s[k];
        if (x && typeof x === 'object' && 'kind' in x) walk(x as RuleShape);
      }
    }
  };
  for (const r of shapeIR.rules) walk(r.shape);
  return out;
}

function choiceUnionName(ruleName: string, _shape: ChoiceShape): string {
  return ruleName + 'Shape';
}

function prattUnionName(ruleName: string): string {
  return ruleName + 'Shape';
}

function emitShapeTypeDecls(ir: ParserIR, shapeIR: ShapeIR): string {
  const span = shapeSpanFields(shapeIR.spans);
  const nodes = collectNodeTypes(shapeIR);
  const lines: string[] = ['// ─── Shape AST types (generated) ────────────────────────────────────────────'];
  const leafScalars = new Set<string>();
  for (const pol of Object.values(shapeIR.leaves) as TokenLeafPolicy[]) {
    if (pol.action === 'leafValue') {
      const ts = pol.fn === 'number' ? 'number' : pol.fn === 'bigint' ? 'bigint' : pol.fn === 'boolean' ? 'boolean' : 'string';
      leafScalars.add(ts);
    }
  }
  if (leafScalars.size) {
    for (const ts of [...leafScalars].sort()) {
      lines.push(`export type ${ts === 'string' ? 'Identifier' : ts[0]!.toUpperCase() + ts.slice(1)} = ${ts};`);
    }
  }
  for (const [type, node] of [...nodes.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const fields = node.fields.map((f: FieldDecl) => {
      const opt = f.optional ? '?' : '';
      let ty = shapeTsTypeHint(f.typeHint, 'unknown');
      if (f.bind === 'opText') ty = 'string';
      else if (isFieldBindObj(f.bind) && 'from' in f.bind && f.bind.from === 'list') ty = `${ty}[]`;
      return `${f.name}${opt}: ${ty};`;
    }).join(' ');
    lines.push(`export interface ${type} { type: ${J(type)}; ${fields}${fields && span ? ' ' : ''}${span} }`);
  }
  for (const r of shapeIR.rules) {
    if (r.shape.kind === 'choice') {
      const members = r.shape.arms.map((a: ChoiceArm) => {
        if (a.shape.kind === 'node') return a.shape.type;
        if (a.shape.kind === 'list') return `${shapeTsTypeHint(a.shape.elemHint, 'unknown')}[]`;
        return 'unknown';
      });
      const name = choiceUnionName(r.name, r.shape);
      lines.push(`export type ${name} = ${members.join(' | ')};`);
      if (r.name === 'Stmt') lines.push(`export type Statement = ${name};`);
      if (r.name === ir.entry) lines.push(`export type AstRoot = ${name};`);
    } else if (r.shape.kind === 'pratt') {
      const members: string[] = [];
      const add = (s: RuleShape | { kind: 'rule'; name: string } | undefined) => {
        if (!s) return;
        if (s.kind === 'rule') {
          members.push(`${s.name}Shape`);
          return;
        }
        if (s.kind === 'node') members.push(s.type);
        else if (s.kind === 'leafValue') {
          const ts = s.fn === 'number' ? 'number' : s.fn === 'bigint' ? 'bigint' : s.fn === 'boolean' ? 'boolean' : 'string';
          members.push(ts);
        } else if (s.kind === 'keep') {
          for (const [, pol] of Object.entries(shapeIR.leaves) as [string, TokenLeafPolicy][]) {
            if (pol.action === 'leafValue') {
              const ts = pol.fn === 'number' ? 'number' : pol.fn === 'bigint' ? 'bigint' : pol.fn === 'boolean' ? 'boolean' : 'string';
              members.push(ts);
            }
          }
        } else if (s.kind === 'custom') {
          members.push('unknown');
        }
      };
      add(r.shape.atom);
      add(r.shape.prefix);
      add(r.shape.binary);
      add(r.shape.group);
      add(r.shape.led);
      add(r.shape.postfix);
      const uniq = [...new Set(members)];
      const name = prattUnionName(r.name);
      lines.push(`export type ${name} = ${uniq.join(' | ')};`);
      if (r.name === 'Expr') lines.push(`export type Expression = ${name};`);
      if (r.name === ir.entry) lines.push(`export type AstRoot = ${name};`);
    } else if (r.shape.kind === 'node' && r.name === ir.entry) {
      lines.push(`export type AstRoot = ${r.shape.type};`);
    } else if (r.shape.kind === 'list' && r.name === ir.entry) {
      lines.push(`export type AstRoot = ${shapeTsTypeHint(r.shape.elemHint, 'unknown')}[];`);
    }
  }
  if (!lines.some((l) => l.includes('AstRoot'))) {
    lines.push(`export type AstRoot = unknown;`);
  }
  lines.push(`export type AstCustomCtx = { src: string; kids: readonly unknown[]; off: number; end: number; altPath: readonly number[]; opText?: string; left?: unknown; state?: unknown };`);
  lines.push(`export type AstCustoms = Record<string, (ctx: AstCustomCtx) => unknown>;`);
  lines.push('let _astCustoms: AstCustoms = {};');
  return lines.join('\n');
}

function leafDropped(ttype: string, leaves: Record<string, TokenLeafPolicy>): boolean {
  return leaves[ttype]?.action === 'drop';
}

function emitAstNodeCtor(
  node: NodeShape, spans: ShapeSpec['spans'], fields: Array<{ name: string; expr: string }>, offExpr: string, endExpr: string,
): string {
  const spanPart = spans === 'none' ? ''
    : spans === 'required' ? `, off: ${offExpr}, end: ${endExpr}`
    : `, ...( ${offExpr} >= 0 ? { off: ${offExpr}, end: ${endExpr} } : {} )`;
  const body = fields.map((f) => `${f.name}: ${f.expr}`).join(', ');
  return `{ type: ${J(node.type)}, ${body}${spanPart} }`;
}

/** Emit steps: push visible values into `_sk`, bind named fields, honour list/opt binds. */
function emitAstRdAltSteps(
  steps: Step[],
  ids: LexIdPlan,
  leaves: Record<string, TokenLeafPolicy>,
  _bindings: Map<number, string>,
  _listBindings: Map<number, string>,
  _optBindings: Map<number, string>,
  _listElemHints: Map<number, string>,
  ctx: ShapeEmitCtx,
): { ok: string } {
  const visible = (s: Step): boolean => {
    switch (s.t) {
      case 'mk': case 'mkTest': throw new Error('typed AST: markup containers are not printed (use the CST or a shape plan)');
      case 'lit': return !leafDropped(s.ttype, leaves);
      case 'tok': return !leafDropped(s.name, leaves);
      case 'rule':
      case 'ruleBp': return true;
      case 'star': return visible(s.step);
      case 'opt':
      case 'seq':
      case 'ctx': return s.steps.some(visible);
      case 'sep': return visible(s.elem);
      case 'altlit': return s.opts.some((o) => !leafDropped(o.ttype, leaves));
      case 'alt': return s.branches.some((b) => b.some(visible));
      case 'look':
      case 'ahead':
      case 'aheadCtx':
      case 'assignTarget':
      case 'when':
      case 'sameLine': return false;
    }
  };
  const valueOf = (name: string): string => {
    const fn = leaves[name]?.action === 'leafValue' ? leaves[name].fn : 'ident';
    return fn === 'number' ? '_shapeLeafNumber(t)'
      : fn === 'bigint' ? '_shapeLeafBigint(t)'
      : fn === 'boolean' ? '_shapeLeafBoolean(t)'
      : fn === 'string' ? '_shapeLeafString(t)'
      : '_shapeLeafIdent(t)';
  };
  let localId = 0;
  const local = (stem: string): string => `_shape${stem}${localId++}`;
  const emitSteps = (xs: Step[], sink: string): string =>
    xs.length ? xs.map((x) => emitStep(x, sink)).join(' && ') : 'true';
  const emitStep = (s: Step, sink: string): string => {
    if (s.t === 'assignTarget') throw new Error('ts typed AST: declared target contexts not printed yet');
    if (s.t === 'mk' || s.t === 'mkTest') throw new Error('typed AST: markup containers are not printed (use the CST or a shape plan)');
    ctx.step[s.t]++;
    switch (s.t) {
      case 'lit':
        return leafDropped(s.ttype, leaves)
          ? `_shapeDropLit(${lidOf(ids, s.value)})`
          : `(() => { if (!_shapeKeepLit(${lidOf(ids, s.value)}, ${J(s.ttype)})) return false; ${sink}.push(${J(s.value)}); return true; })()`;
      case 'tok':
        return leafDropped(s.name, leaves)
          ? `_shapeDropTok(${kidOf(ids, s.name)})`
          : `(() => { const t = peek(); if (t === null || t.kid !== ${kidOf(ids, s.name)}) return false; ${sink}.push(${valueOf(s.name)}); pos++; return true; })()`;
      case 'rule':
        return `(() => { const _rv = parseAst${s.name}(); if (_rv === null) return false; ${sink}.push(_rv); return true; })()`;
      case 'ruleBp':
        return `(() => { const _rv = parseAst${s.name}_bp(${s.bp}); if (_rv === null) return false; ${sink}.push(_rv); return true; })()`;
      case 'seq':
        return `(${emitSteps(s.steps, sink)})`;
      case 'sameLine':
        return `(() => { const t = peek(); return t !== null && !t.nl; })()`;
      case 'when':
        return `((_ctx & ${s.mask}) === ${s.val})`;
      case 'ahead':
        return `ahead(${s.set}, ${s.is})`;
      case 'aheadCtx':
        return s.is ? `(ahead(${s.set}, true) || ctxWord())` : `(ahead(${s.set}, false) && !ctxWord())`;
      case 'look': {
        const nv = local('Not');
        return `(() => { const ${nv}: unknown[] = []; return ${s.is ? '' : '!'}_shapeProbe(${nv}, _ap, () => ${emitSteps(ctx.look[s.id]!, nv)}); })()`;
      }
      case 'ctx':
        return `(() => { const _c = _ctx; _ctx = ${ctxWord(s.keep, s.set, '_c')}; const _r = (${emitSteps(s.steps, sink)}); _ctx = _c; return _r; })()`;
      case 'altlit': {
        const arms = s.opts.map((o) =>
          `if (t.lid === ${lidOf(ids, o.value)}) { pos++; ${visible(s) ? `${sink}.push(${leafDropped(o.ttype, leaves) ? 'null' : J(o.value)});` : ''} return true; }`,
        ).join(' ');
        return `(() => { const t = peek(); if (t === null) return false; ${arms} return false; })()`;
      }
      case 'alt': {
        const tries = s.branches.map((b, i) => {
          const av = local('Alt');
          return `{ const ${av}: unknown[] = []; if (_shapeTxn(${av}, _ap, () => { _ap.push(${i}); return ${emitSteps(b, av)}; })) { ${visible(s) ? `${sink}.push(_shapePack(${av}));` : ''} return true; } }`;
        }).join(' ');
        return `(() => { ${tries} return false; })()`;
      }
      case 'star': {
        const out = local('StarOut');
        const sv = local('StarValue');
        const body = emitStep(s.step, sv);
        return `(() => { const ${out}: unknown[] = []; for (;;) { const ${sv}: unknown[] = []; if (!_shapeTxn(${sv}, _ap, () => ${body})) break; ${visible(s.step) ? `${out}.push(_shapePack(${sv}));` : ''} } ${visible(s.step) ? `${sink}.push(${out});` : ''} return true; })()`;
      }
      case 'opt': {
        const ov = local('Opt');
        const body = emitSteps(s.steps, ov);
        return `(() => { const ${ov}: unknown[] = []; const _ok = _shapeTxn(${ov}, _ap, () => ${body}); ${s.steps.some(visible) ? `${sink}.push(_ok ? _shapePack(${ov}) : null);` : ''} return true; })()`;
      }
      case 'sep': {
        const out = local('SepOut');
        const ev = local('SepValue');
        const body = emitStep(s.elem, ev);
        const add = visible(s.elem) ? `${out}.push(_shapePack(${ev}));` : '';
        const finish = visible(s.elem) ? `${sink}.push(${out});` : '';
        return `(() => { const ${out}: unknown[] = []; let ${ev}: unknown[] = []; if (!_shapeTxn(${ev}, _ap, () => ${body})) { ${finish} return true; } ${add} for (;;) { const _d = pos; if (!_shapeDropLit(${lidOf(ids, s.delim)})) { pos = _d; break; } ${ev} = []; if (!_shapeTxn(${ev}, _ap, () => ${body})) break; ${add} } ${finish} return true; })()`;
      }
    }
  };
  return {
    ok: `const _ap: number[] = [];\n      if (!_shapeTxn(_sk, _ap, () => ${emitSteps(steps, '_sk')})) { pos = sp; return null; }`,
  };
}

function fieldMaps(node: NodeShape): {
  bindings: Map<number, string>;
  listBindings: Map<number, string>;
  optBindings: Map<number, string>;
  listElemHints: Map<number, string>;
} {
  const bindings = new Map<number, string>();
  const listBindings = new Map<number, string>();
  const optBindings = new Map<number, string>();
  const listElemHints = new Map<number, string>();
  for (const f of node.fields) {
    if (f.bind === 'opText') continue;
    if (isFieldBindObj(f.bind) && 'at' in f.bind) bindings.set(f.bind.at, f.name);
    if (isFieldBindObj(f.bind) && 'from' in f.bind && f.bind.from === 'list' && typeof f.bind.of === 'number') {
      listBindings.set(f.bind.of, f.name);
      if (f.typeHint) listElemHints.set(f.bind.of, shapeTsTypeHint(f.typeHint, 'unknown'));
    }
    if (isFieldBindObj(f.bind) && 'from' in f.bind && f.bind.from === 'opt') {
      optBindings.set(f.bind.at, f.name);
    }
  }
  return { bindings, listBindings, optBindings, listElemHints };
}

function nodeFieldExprs(node: NodeShape): Array<{ name: string; expr: string }> {
  return node.fields.map((f: FieldDecl) => {
    if (f.bind === 'opText') return { name: f.name, expr: `''` };
    if (isFieldBindObj(f.bind) && 'from' in f.bind && f.bind.from === 'list') {
      return { name: f.name, expr: `_sk[${f.bind.of}] as any` };
    }
    if (isFieldBindObj(f.bind) && 'from' in f.bind && f.bind.from === 'opt') {
      // Prefer null over undefined to match toy Guarded golden.
      return { name: f.name, expr: `_sk[${f.bind.at}] as any` };
    }
    if (isFieldBindObj(f.bind) && 'at' in f.bind) return { name: f.name, expr: `_sk[${f.bind.at}] as any` };
    return { name: f.name, expr: 'undefined' };
  });
}

function emitChoiceArmTry(
  r: RdRule,
  arm: ChoiceArm,
  altIdx: number,
  ids: LexIdPlan,
  shapeIR: ShapeIR,
  ctx: ShapeEmitCtx,
  finish: string,
): string {
  const alt = r.alts[altIdx];
  if (!alt) {
    ctx.note(`choice-oob-alt[${altIdx}]`);
    return '';
  }
  const leaves = shapeIR.leaves;
  const guard = astGuard(r, altIdx);

  if (arm.shape.kind === 'node') {
    const maps = fieldMaps(arm.shape);
    const stepsCode = emitAstRdAltSteps(alt, ids, leaves, maps.bindings, maps.listBindings, maps.optBindings, maps.listElemHints, ctx);
    // finish returns the node ctor using field vars
    return `  { const sp = pos; const spOff = sp < toks.length ? toks[sp]!.off : 0; if (${guard}) {
    const _got = (() => {
      const _sk: unknown[] = [];
      ${stepsCode.ok}
      ${AST_NOT_BETTER}
      ${finish.replaceAll('__ALT__', String(altIdx)).replaceAll('__SK__', '_sk').replaceAll('__SPOFF__', 'spOff')}
    })();
    if (_got !== null && _got !== undefined && pos > bestPos) { best = _got as any; bestPos = pos; }
    pos = sp;
  } }`;
  }
  if (arm.shape.kind === 'inline') {
    const emptyB = new Map<number, string>();
    const stepsCode = emitAstRdAltSteps(alt, ids, leaves, emptyB, emptyB, emptyB, emptyB, ctx);
    return `  { const sp = pos; const spOff = sp < toks.length ? toks[sp]!.off : 0; if (${guard}) {
    const _got = (() => {
      const _sk: unknown[] = [];
      ${stepsCode.ok}
      ${AST_NOT_BETTER}
      ${finish.replaceAll('__ALT__', String(altIdx)).replaceAll('__SK__', '_sk').replaceAll('__SPOFF__', 'spOff')}
    })();
    if (_got !== null && _got !== undefined && pos > bestPos) { best = _got as any; bestPos = pos; }
    pos = sp;
  } }`;
  }
  if (arm.shape.kind === 'custom') {
    const emptyB = new Map<number, string>();
    const stepsCode = emitAstRdAltSteps(alt, ids, leaves, emptyB, emptyB, emptyB, emptyB, ctx);
    return `  { const sp = pos; const spOff = sp < toks.length ? toks[sp]!.off : 0; if (${guard}) {
    const _got = (() => {
      const _sk: unknown[] = [];
      ${stepsCode.ok}
      ${AST_NOT_BETTER}
      ${finish.replaceAll('__ALT__', String(altIdx)).replaceAll('__SK__', '_sk').replaceAll('__SPOFF__', 'spOff')}
    })();
    if (_got !== null && _got !== undefined && pos > bestPos) { best = _got as any; bestPos = pos; }
    pos = sp;
  } }`;
  }
  if (arm.shape.kind === 'keep') {
    const emptyB = new Map<number, string>();
    const stepsCode = emitAstRdAltSteps(alt, ids, leaves, emptyB, emptyB, emptyB, emptyB, ctx);
    return `  { const sp = pos; const spOff = sp < toks.length ? toks[sp]!.off : 0; if (${guard}) {
    const _got = (() => {
      const _sk: unknown[] = [];
      ${stepsCode.ok}
      ${AST_NOT_BETTER}
      ${finish.replaceAll('__ALT__', String(altIdx)).replaceAll('__SK__', '_sk').replaceAll('__SPOFF__', 'spOff')}
    })();
    if (_got !== null && _got !== undefined && pos > bestPos) { best = _got as any; bestPos = pos; }
    pos = sp;
  } }`;
  }
  if (arm.shape.kind === 'drop' || arm.shape.kind === 'leafValue' || arm.shape.kind === 'list') {
    ctx.note(`choice-arm-${arm.shape.kind}`);
    return `  /* unsupported choice arm ${arm.name} kind=${arm.shape.kind} */`;
  }
  ctx.note(`choice-arm-${(arm.shape as { kind: string }).kind}`);
  return '';
}

// parseAst<rule> chooses among a rule's alternatives as parse<rule> does: longest match in
// declaration order (parser-ir.ts, RdRule) — an alternative is kept only when it ends past
// `bestPos`. A rule with one alternative has nothing to choose, so its match is taken as it is.
const astBestInit = (r: RdRule): string => (r.alts.length > 1 ? 'save' : 'save - 1');
// Emitted between an alternative's steps and its finish: an alternative that does not end past
// the best so far builds nothing, so no custom runs for it.
const AST_NOT_BETTER = 'if (pos <= bestPos) return null;';

function emitAstRdRule(r: RdRule, sir: ShapeIRRule, ids: LexIdPlan, shapeIR: ShapeIR, parentCtx: ShapeEmitCtx, built: boolean): string {
  const ctx = newShapeEmitCtx(r.name, parentCtx.look);
  const leaves = shapeIR.leaves;
  const spans = shapeIR.spans;
  const shape = sir.shape;

  const finalize = (code: string): string => {
    mergeShapeEmitCtx(parentCtx, ctx);
    return code;
  };

  // A rule without a building form (ParserIR.forms) is reached only inside lookaheads, so its AST
  // is only ever made inside a probe, which drops it: it is recognized instead (`true` stands for
  // the value a probe drops).
  if (!built && (shape.kind === 'drop' || shape.kind === 'keep')) {
    return finalize(shape.kind === 'drop'
      ? `function parseAst${r.name}(): null { const sp = pos; if (!parse${r.name}R()) pos = sp; return null; }`
      : `function parseAst${r.name}(): unknown { return parse${r.name}R() ? true : null; }`);
  }
  if (shape.kind === 'drop') {
    return finalize(`function parseAst${r.name}(): null { const sp = pos; if (!_drop(_n, parse${r.name}W())) pos = sp; return null; }`);
  }
  if (shape.kind === 'custom') {
    const tries = r.alts.map((alt, ai) => {
      const guard = astGuard(r, ai);
      const emptyB = new Map<number, string>();
      const stepsCode = emitAstRdAltSteps(alt, ids, leaves, emptyB, emptyB, emptyB, emptyB, ctx);
      const folds = J(shape.folds ?? []);
      return `  { const sp = pos; const spOff = sp < toks.length ? toks[sp]!.off : 0; if (${guard}) {
    const _got = (() => {
      const _sk: unknown[] = [];
      ${stepsCode.ok}
      ${AST_NOT_BETTER}
      const end = pos > 0 ? toks[pos - 1]!.end : spOff;
      const fn = _astCustoms[${J(shape.fn)}];
      if (!fn) throw new Error('shape: custom ${shape.fn} not provided');
      const _fold = _shapeFoldKids(_sk, ${folds});
      return fn({ src: _src, kids: _fold.kids, off: spOff, end, altPath: [${ai}, ..._ap]${shape.folds?.length ? ', state: _fold.state' : ''} });
    })();
    if (_got !== null && _got !== undefined && pos > bestPos) { best = _got; bestPos = pos; }
    pos = sp;
  } }`;
    }).join('\n');
    const needPeek = r.altGuard.some((g) => g !== null);
    return finalize(`function parseAst${r.name}(): unknown {
  const save = pos;
  let best: unknown = null, bestPos = ${astBestInit(r)};
${needPeek ? '  const _ft = peek();\n' : ''}${tries}
  pos = bestPos;
  return best;
}`);
  }
  if (shape.kind === 'inline') {
    return finalize(`function parseAst${r.name}(): unknown { throw new Error('shape: inline ${r.name} must be spliced by parent'); }`);
  }
  if (shape.kind === 'list') {
    const inner = r.alts[0]?.[0];
    const elemRule = inner?.t === 'star' && inner.step.t === 'rule' ? inner.step.name : null;
    if (!elemRule) {
      ctx.note('list-unsupported-IR');
      return finalize(`function parseAst${r.name}(): unknown[] { throw new Error('shape: list ${r.name} unsupported IR'); }`);
    }
    ctx.step.star++;
    ctx.step.rule++;
    const elemHint = shapeTsTypeHint(shape.elemHint, 'unknown');
    return finalize(`function parseAst${r.name}(): ${elemHint}[] | null {
  const sp = pos;
  const out: ${elemHint}[] = [];
  for (;;) {
    const sp2 = pos;
    const el = parseAst${elemRule}();
    if (el === null) { pos = sp2; break; }
    out.push(el);
  }
  if (pos === sp && out.length === 0) return null;
  return out;
}`);
  }
  if (shape.kind === 'keep') {
    return finalize(`function parseAst${r.name}(): unknown {
  const b = _n;
  if (!parse${r.name}W()) return null;
  const cst = _hs[b]; _n = b;   // the CST builder's node, taken off the stack
  return { type: ${J(r.name)}, children: cst };
}`);
  }
  if (shape.kind === 'leafValue') {
    ctx.note('rd-leafValue');
    return finalize(`function parseAst${r.name}(): unknown { throw new Error('shape: leafValue on RD ${r.name}'); }`);
  }
  if (shape.kind === 'choice') {
    const retType = choiceUnionName(r.name, shape);
    const armTries: Array<{ altIdx: number; code: string }> = [];
    for (const arm of shape.arms) {
      let finish: string;
      if (arm.shape.kind === 'node') {
        const maps = fieldMaps(arm.shape);
        // Declare field vars from maps; fields already assigned during steps via var ${bind}
        const decls = [
          ...[...maps.bindings.values()].map((n) => `/* field ${n} via bind */`),
          ...[...maps.listBindings.values()].map((n) => `/* list ${n} */`),
          ...[...maps.optBindings.values()].map((n) => `/* opt ${n} */`),
        ].join(' ');
        const ctor = emitAstNodeCtor(arm.shape, spans, nodeFieldExprs(arm.shape), '__SPOFF__', 'pos > 0 ? toks[pos - 1]!.end : __SPOFF__');
        finish = `${decls}\n    return ${ctor};`;
      } else if (arm.shape.kind === 'inline') {
        // Return the single visible kid (or last) after drops.
        finish = `if (__SK__.length === 1) return __SK__[0]; if (__SK__.length === 0) return null; return __SK__;`;
      } else if (arm.shape.kind === 'custom') {
        finish = `{
      const end = pos > 0 ? toks[pos - 1]!.end : __SPOFF__;
      const fn = _astCustoms[${J(arm.shape.fn)}];
      if (!fn) throw new Error('shape: custom ${arm.shape.fn} not provided');
      const _fold = _shapeFoldKids(__SK__, ${J(arm.shape.folds ?? [])});
      return fn({ src: _src, kids: _fold.kids, off: __SPOFF__, end, altPath: [__ALT__, ..._ap]${arm.shape.folds?.length ? ', state: _fold.state' : ''} });
    }`;
      } else if (arm.shape.kind === 'keep') {
        finish = `return { type: ${J(r.name)}, children: __SK__, arm: ${J(arm.name)}, alt: __ALT__ };`;
      } else {
        finish = `return null;`;
      }
      for (const altIdx of arm.altIndices) {
        armTries.push({ altIdx, code: emitChoiceArmTry(r, arm, altIdx, ids, shapeIR, ctx, finish) });
      }
    }
    const armBlocks = armTries.sort((x, y) => x.altIdx - y.altIdx).map((x) => x.code);
    const needPeek = r.altGuard.some((g) => g !== null);
    return finalize(`function parseAst${r.name}(): ${retType} | null {
  const save = pos;
  let best: ${retType} | null = null, bestPos = ${astBestInit(r)};
${needPeek ? '  const _ft = peek();\n' : ''}${armBlocks.filter(Boolean).join('\n')}
  pos = bestPos;
  return best;
}`);
  }
  if (shape.kind === 'node') {
    const node = shape;
    // Multi-alt node: try each alt with shared finish (true backtrack).
    const maps = fieldMaps(node);
    const ctor = emitAstNodeCtor(node, spans, nodeFieldExprs(node), 'spOff', 'pos > 0 ? toks[pos - 1]!.end : spOff');
    if (r.alts.length === 1) {
      const stepsCode = emitAstRdAltSteps(r.alts[0]!, ids, leaves, maps.bindings, maps.listBindings, maps.optBindings, maps.listElemHints, ctx);
      return finalize(`function parseAst${r.name}(): ${node.type} | null {
  const sp = pos;
  const spOff = sp < toks.length ? toks[sp]!.off : 0;
  const _sk: unknown[] = [];
  ${stepsCode.ok}
  return ${ctor};
}`);
    }
    const tries = r.alts.map((alt, ai) => {
      const guard = astGuard(r, ai);
      const stepsCode = emitAstRdAltSteps(alt, ids, leaves, maps.bindings, maps.listBindings, maps.optBindings, maps.listElemHints, ctx);
      return `  { const sp = pos; const spOff = sp < toks.length ? toks[sp]!.off : 0; if (${guard}) {
    const _got = (() => {
      const _sk: unknown[] = [];
      ${stepsCode.ok}
      ${AST_NOT_BETTER}
      return ${ctor};
    })();
    if (_got !== null && _got !== undefined && pos > bestPos) { best = _got; bestPos = pos; }
    pos = sp;
  } }`;
    }).join('\n');
    const needPeek = r.altGuard.some((g) => g !== null);
    return finalize(`function parseAst${r.name}(): ${node.type} | null {
  const save = pos;
  let best: ${node.type} | null = null, bestPos = ${astBestInit(r)};
${needPeek ? '  const _ft = peek();\n' : ''}${tries}
  pos = bestPos;
  return best;
}`);
  }
  if (shape.kind === 'pratt') {
    ctx.note('pratt-on-rd');
  }
  return finalize(`function parseAst${r.name}(): unknown { throw new Error('shape: unsupported RD shape for ${r.name}'); }`);
}

function emitAstPrattRule(r: PrattRule, sir: ShapeIRRule, ids: LexIdPlan, shapeIR: ShapeIR, parentCtx: ShapeEmitCtx, ir: ParserIR): string {
  const ctx = newShapeEmitCtx(r.name, parentCtx.look);
  const finalize = (code: string): string => {
    mergeShapeEmitCtx(parentCtx, ctx);
    return code;
  };
  // Bare keep on a Pratt IR rule → empty pratt shape (all slots default keep).
  let shape: RuleShape = sir.shape;
  if (shape.kind === 'keep') shape = { kind: 'pratt' };
  if (shape.kind !== 'pratt') {
    ctx.note('expected-pratt-shape');
    return finalize(`function parseAst${r.name}(): unknown { throw new Error('shape: expected pratt shape'); }`);
  }
  const ps = shape;
  const retType = prattUnionName(r.name);
  const spans = shapeIR.spans;
  const leaves = shapeIR.leaves;
  const tpl = ir.tpl;
  const emptyB = new Map<number, string>();

  const spanKeep = (off: string, end: string) =>
    spans === 'none' ? '' : `, off: ${off}, end: ${end}`;

  /** Missing Pratt slot → keep (positional), matching RD unmapped default. */
  const slotOf = (declared: { kind: string } | undefined, present: boolean): { kind: string } | null => {
    if (!present) return null;
    return declared ?? { kind: 'keep' };
  };

  const txnInner = (steps: Step[], armCtx: ShapeEmitCtx): string => {
    const emit = emitAstRdAltSteps(steps, ids, leaves, emptyB, emptyB, emptyB, emptyB, armCtx);
    const m = emit.ok.match(/_shapeTxn\(_sk, _ap, \(\) => ([\s\S]*)\)\) \{ pos = sp; return null; \}/);
    return m ? m[1]! : 'true';
  };

  const keepFinish = (kidsExpr: string, saveExpr: string) =>
    `{ type: ${J(r.name)}, children: ${kidsExpr}, headText: _shapeHeadText(${kidsExpr}[0])${spanKeep(
      `${saveExpr} < toks.length ? toks[${saveExpr}]!.off : 0`,
      `pos > 0 ? toks[pos - 1]!.end : (${saveExpr} < toks.length ? toks[${saveExpr}]!.off : 0)`,
    )} }`;

  const customFinish = (
    fn: string, kidsExpr: string, saveExpr: string, altExpr: string,
    leftExpr?: string, opTextExpr?: string,
  ) =>
    `(() => { const _fn = _astCustoms[${J(fn)}]; if (!_fn) throw new Error(${J('shape: custom ' + fn + ' not provided')});`
    + ` const _off = ${saveExpr} < toks.length ? toks[${saveExpr}]!.off : 0;`
    + ` const _end = pos > 0 ? toks[pos - 1]!.end : _off;`
    + ` return _fn({ src: _src, kids: ${kidsExpr}, off: _off, end: _end, altPath: ${altExpr}${opTextExpr ? `, opText: ${opTextExpr}` : ''}${leftExpr ? `, left: ${leftExpr}` : ''} }); })()`;

  const nodeFieldsFromSk = (node: NodeShape, leftExpr?: string): Array<{ name: string; expr: string }> =>
    node.fields.map((f: FieldDecl) => {
      if (f.bind === 'opText') return { name: f.name, expr: 'opText' };
      if (isFieldBindObj(f.bind) && 'from' in f.bind && f.bind.from === 'list') {
        return { name: f.name, expr: `_sk[${f.bind.of}] as any` };
      }
      if (isFieldBindObj(f.bind) && 'from' in f.bind && f.bind.from === 'opt') {
        return { name: f.name, expr: `_sk[${f.bind.at}] as any` };
      }
      if (isFieldBindObj(f.bind) && 'at' in f.bind) {
        if (leftExpr && f.bind.at === 0) return { name: f.name, expr: leftExpr };
        if (leftExpr) return { name: f.name, expr: `_sk[${f.bind.at - 1}] as any` };
        return { name: f.name, expr: `_sk[${f.bind.at}] as any` };
      }
      return { name: f.name, expr: 'undefined' };
    });

  const leafValExpr = (tok: string, tVar = 't'): string => {
    const pol = leaves[tok];
    if (pol?.action === 'leafValue') {
      if (pol.fn === 'number') return `_shapeLeafNumber(${tVar})`;
      if (pol.fn === 'bigint') return `_shapeLeafBigint(${tVar})`;
      if (pol.fn === 'boolean') return `_shapeLeafBoolean(${tVar})`;
      if (pol.fn === 'string') return `_shapeLeafString(${tVar})`;
      return `_shapeLeafIdent(${tVar})`;
    }
    return `_shapeLeafIdent(${tVar})`;
  };

  /** Explicit pratt.template only — omitted means legacy `$template` (hole = caller rule). */
  const templateSlot = ps.template as CustomShape | KeepShape | undefined;
  const hasTplNud = r.nudTplHole !== undefined;
  const hasTplPostfix = r.postfixTplHole !== undefined;
  if (templateSlot && (hasTplNud || hasTplPostfix)) ctx.pratt.template++;

  /** Finish kids from matchTemplateAstKids / no-subst leaf via template slot. */
  const templateFinish = (kidsExpr: string, saveExpr: string): string => {
    if (!templateSlot || templateSlot.kind === 'keep') {
      return `{ type: ${J('$template')}, children: ${kidsExpr}, headText: _shapeHeadText(${kidsExpr}[0])${spanKeep(
        `${saveExpr} < toks.length ? toks[${saveExpr}]!.off : 0`,
        `pos > 0 ? toks[pos - 1]!.end : (${saveExpr} < toks.length ? toks[${saveExpr}]!.off : 0)`,
      )} }`;
    }
    return customFinish(templateSlot.fn, kidsExpr, saveExpr, '[]');
  };

  // ── atom ──────────────────────────────────────────────────────────────────
  // One arm per atom token (its place in PrattRule.nudOrder); '' when the shape maps no atom.
  ctx.pratt.atom++;
  const atomArm = (tok: string): string => {
    const k = kidOf(ids, tok);
    // A `cooked` template reference (PrattRule.nudTplCooked 'all'): the token must have a cooked value.
    const atomHead = `t.kid === ${k}${tpl && tok === tpl.token && r.nudTplCooked === 'all' ? ` && tplCooked(t, ${tlen(tpl.open)})` : ''}`;
    if (ps.atom?.kind === 'rule') return `  if (${atomHead} && save + 1 > bestPos) {\n    return parseAst${ps.atom.name}() as ${retType};\n  }`;
    if (ps.atom?.kind === 'custom') {
      return `  if (${atomHead} && save + 1 > bestPos) {
    const spOff = t.off; const leafKids: unknown[] = [${leafValExpr(tok)}];
    pos++;
    const fn = _astCustoms[${J(ps.atom.fn)}];
    if (!fn) throw new Error('shape: custom ${ps.atom.fn} not provided');
    return fn({ kids: leafKids, altPath: [], src: _src, off: spOff, end: t.end }) as ${retType};
  }`;
    }
    if (!ps.atom || ps.atom.kind === 'drop') return '';
    const atomShape = ps.atom;
    const pol = leaves[tok];
    if (tpl && tok === tpl.token && templateSlot) {
      return `  if (${atomHead} && save + 1 > bestPos) { const save = pos; const _lv = ${leafValExpr(tok)}; pos++; return ${templateFinish('[_lv]', 'save')} as ${retType}; }`;
    }
    if (atomShape.kind === 'leafValue') {
      const fn = atomShape.fn === 'number' ? '_shapeLeafNumber'
        : atomShape.fn === 'ident' ? '_shapeLeafIdent'
        : atomShape.fn === 'bigint' ? '_shapeLeafBigint'
        : atomShape.fn === 'boolean' ? '_shapeLeafBoolean'
        : '_shapeLeafString';
      return `  if (${atomHead} && save + 1 > bestPos) { pos++; return ${fn}(t) as ${retType}; }`;
    }
    if (pol?.action === 'leafValue') {
      return `  if (${atomHead} && save + 1 > bestPos) { pos++; return ${leafValExpr(tok)} as ${retType}; }`;
    }
    return `  if (${atomHead} && save + 1 > bestPos) { const save = pos; const _lv = ${leafValExpr(tok)}; pos++; return ${keepFinish('[_lv]', 'save')} as ${retType}; }`;
  };

  // ── template NUD ──────────────────────────────────────────────────────────
  // Each hole is parsed, and its AST produced, by the rule the matching reference declares
  // (PrattRule.nudTplHole / postfixTplHole) ≡ CST matchTemplate.
  let tplNudCode = '';
  if (hasTplNud) {
    if (templateSlot) {
      tplNudCode = `  if (t.kid === ${kidOf(ids, '$templateHead')}) {
    const _tm = matchTemplateAstKids(parseAst${r.nudTplHole}${r.nudTplCooked ? ', true' : ''});
    if (_tm === null || pos <= bestPos) return undefined;
    return ${templateFinish('_tm.kids', '_tm.save')} as ${retType};
  }
`;
    } else {
      tplNudCode = `  if (t.kid === ${kidOf(ids, '$templateHead')}) {
    const node = matchTemplateAstLegacy(parseAst${r.nudTplHole}${r.nudTplCooked ? ', true' : ''});
    if (node === null || pos <= bestPos) return undefined;
    return node as ${retType};
  }
`;
    }
  }

  // ── group / nudBrackets ───────────────────────────────────────────────────
  const groupSlot = slotOf(ps.group as { kind: string } | undefined, r.nudBrackets.length > 0);
  let bracketArms: string[] = [];
  if (groupSlot && r.nudBrackets.length > 0) {
    ctx.pratt.group += r.nudBrackets.length;
    {
      bracketArms = r.nudBrackets.map((b, bi) => {
        const armCtx = newShapeEmitCtx(r.name, ctx.look);
        const inner = txnInner(b.steps, armCtx);
        mergeShapeEmitCtx(ctx, armCtx);
        let finish: string;
        if (groupSlot.kind === 'inline') {
          finish = `if (_sk.length === 1) return _sk[0] as ${retType}; if (_sk.length === 0) return null; return _sk as unknown as ${retType};`;
        } else if (groupSlot.kind === 'custom') {
          finish = `return ${customFinish((groupSlot as CustomShape).fn, '_sk', 'save', `[${bi}]`)} as ${retType};`;
        } else if (groupSlot.kind === 'node') {
          const node = groupSlot as NodeShape;
          finish = `return ${emitAstNodeCtor(node, spans, nodeFieldsFromSk(node), 'save < toks.length ? toks[save]!.off : 0', 'pos > 0 ? toks[pos - 1]!.end : (save < toks.length ? toks[save]!.off : 0)')} as ${retType};`;
        } else {
          finish = `return ${keepFinish('_sk', 'save')} as ${retType};`;
        }
        return `  if (t.lid === ${lidOf(ids, b.first)}) {
        const save = pos;
        const _sk: unknown[] = [];
        const _ap: number[] = [];
        if (_shapeTxn(_sk, _ap, () => ${inner}) && pos > bestPos) {
          ${r.nudBracketForm[bi] ? `pf = ${r.nudBracketForm[bi]}; ` : ''}${r.nudBracketClosesTail[bi] ? 'pt = true; ' : ''}${r.nudBracketCapsFromTail[bi] ? 'pc = _capped; ' : ''}${finish}
        }
        pos = save;
      }`;
      });
    }
  }

  // ── prefix ────────────────────────────────────────────────────────────────
  const prefixSlot = slotOf(ps.prefix as { kind: string } | undefined, r.prefix.length > 0);
  let prefixCode = '';
  if (prefixSlot) {
    ctx.pratt.prefix += Math.max(1, r.prefix.length);
    if (prefixSlot.kind === 'node') {
      const prefixNode = prefixSlot as NodeShape;
      prefixCode = `  const pbp = ${preLookupTs(r, ids)};
  if (pbp !== undefined) {
    const save = pos;
    const opText = _src.slice(t.off, t.end);
    pos++;
    const argument = parseAst${r.name}_bp(pbp);
    if (argument === null) { pos = save; return undefined; }
    if (_form !== 0 && ${r.name}_PRE_TGT.has(t.lid)) { hard = true; return undefined; }
    if (pos <= bestPos) return undefined;
    pf = ${r.name}_PRE_FORM[t.lid]!; pt = true;
    const spOff = save < toks.length ? toks[save]!.off : 0;
    const end = pos > 0 ? toks[pos - 1]!.end : spOff;
    const _sk: unknown[] = [argument];
    return ${emitAstNodeCtor(prefixNode, spans, nodeFieldsFromSk(prefixNode), 'spOff', 'end')} as ${retType};
  }`;
    } else if (prefixSlot.kind === 'custom') {
      prefixCode = `  const pbp = ${preLookupTs(r, ids)};
  if (pbp !== undefined) {
    const save = pos;
    const opText = _src.slice(t.off, t.end);
    pos++;
    const argument = parseAst${r.name}_bp(pbp);
    if (argument === null) { pos = save; return undefined; }
    if (_form !== 0 && ${r.name}_PRE_TGT.has(t.lid)) { hard = true; return undefined; }
    if (pos <= bestPos) return undefined;
    pf = ${r.name}_PRE_FORM[t.lid]!; pt = true;
    return ${customFinish((prefixSlot as CustomShape).fn, '[argument]', 'save', '[]', undefined, 'opText')} as ${retType};
  }`;
    } else if (prefixSlot.kind === 'inline') {
      prefixCode = `  const pbp = ${preLookupTs(r, ids)};
  if (pbp !== undefined) {
    const save = pos;
    pos++;
    const argument = parseAst${r.name}_bp(pbp);
    if (argument === null) { pos = save; return undefined; }
    if (_form !== 0 && ${r.name}_PRE_TGT.has(t.lid)) { hard = true; return undefined; }
    if (pos <= bestPos) return undefined;
    pf = ${r.name}_PRE_FORM[t.lid]!; pt = true;
    return argument;
  }`;
    } else {
      prefixCode = `  const pbp = ${preLookupTs(r, ids)};
  if (pbp !== undefined) {
    const save = pos;
    const opText = _src.slice(t.off, t.end);
    pos++;
    const argument = parseAst${r.name}_bp(pbp);
    if (argument === null) { pos = save; return undefined; }
    if (_form !== 0 && ${r.name}_PRE_TGT.has(t.lid)) { hard = true; return undefined; }
    if (pos <= bestPos) return undefined;
    pf = ${r.name}_PRE_FORM[t.lid]!; pt = true;
    return ${keepFinish('[opText, argument]', 'save')} as ${retType};
  }`;
    }
  }

  // ── nudSeq ────────────────────────────────────────────────────────────────
  const nudSeqSlot = slotOf(ps.nudSeq as { kind: string } | undefined, r.nudSeqs.length > 0);
  let seqArms: string[] = [];
  if (nudSeqSlot) {
    ctx.pratt.nudSeq += r.nudSeqs.length;
    seqArms = r.nudSeqs.map((seq, si) => {
      const armCtx = newShapeEmitCtx(r.name, ctx.look);
      const inner = txnInner(seq, armCtx);
      mergeShapeEmitCtx(ctx, armCtx);
      let finish: string;
      if (nudSeqSlot.kind === 'custom') {
        finish = `return ${customFinish((nudSeqSlot as CustomShape).fn, '_sk', 'save', `[${si}]`)} as ${retType};`;
      } else if (nudSeqSlot.kind === 'node') {
        const node = nudSeqSlot as NodeShape;
        finish = `return ${emitAstNodeCtor(node, spans, nodeFieldsFromSk(node), 'save < toks.length ? toks[save]!.off : 0', 'pos > 0 ? toks[pos - 1]!.end : (save < toks.length ? toks[save]!.off : 0)')} as ${retType};`;
      } else if (nudSeqSlot.kind === 'inline') {
        finish = `if (_sk.length === 1) return _sk[0] as ${retType}; if (_sk.length === 0) return null; return _sk as unknown as ${retType};`;
      } else {
        finish = `return ${keepFinish('_sk', 'save')} as ${retType};`;
      }
      return `  { const save = pos; const _sk: unknown[] = []; const _ap: number[] = []; if (_shapeTxn(_sk, _ap, () => ${inner}) && pos > bestPos) { ${r.nudSeqForm[si] ? `pf = ${r.nudSeqForm[si]}; ` : ''}${r.nudSeqClosesTail[si] ? 'pt = true; ' : ''}${r.nudSeqCapsFromTail[si] ? 'pc = _capped; ' : ''}${finish} } pos = save; }`;
    });
  }

  // ── nudCapped ─────────────────────────────────────────────────────────────
  const nudCappedSlot = slotOf(ps.nudCapped as { kind: string } | undefined, r.nudCapped.length > 0);
  let cappedArms: string[] = [];
  if (nudCappedSlot) {
    ctx.pratt.nudCapped += r.nudCapped.length;
    cappedArms = r.nudCapped.map((c, ci) => {
      const armCtx = newShapeEmitCtx(r.name, ctx.look);
      const inner = txnInner(c.steps, armCtx);
      mergeShapeEmitCtx(ctx, armCtx);
      let finish: string;
      if (nudCappedSlot.kind === 'custom') {
        finish = `return ${customFinish((nudCappedSlot as CustomShape).fn, '_sk', 'save', `[${ci}]`)} as ${retType};`;
      } else if (nudCappedSlot.kind === 'node') {
        const node = nudCappedSlot as NodeShape;
        finish = `return ${emitAstNodeCtor(node, spans, nodeFieldsFromSk(node), 'save < toks.length ? toks[save]!.off : 0', 'pos > 0 ? toks[pos - 1]!.end : (save < toks.length ? toks[save]!.off : 0)')} as ${retType};`;
      } else if (nudCappedSlot.kind === 'inline') {
        finish = `if (_sk.length === 1) return _sk[0] as ${retType}; if (_sk.length === 0) return null; return _sk as unknown as ${retType};`;
      } else {
        finish = `return ${keepFinish('_sk', 'save')} as ${retType};`;
      }
      return `  if (minBp < ${c.capBp}) { const save = pos; const _sk: unknown[] = []; const _ap: number[] = []; if (_shapeTxn(_sk, _ap, () => ${inner}) && pos > bestPos) { pc = true; ${finish} } pos = save; }`;
    });
  }

  // ── NUD selection ─────────────────────────────────────────────────────────
  // Longest match over the arms in declaration order (parser-ir.ts, PrattRule.nudOrder),
  // as the CST parser does. Each arm's code returns its value when it matches and falls out
  // otherwise; it is tried from `save`, and kept only when it ends past the best so far.
  // `hard` is the prefix arm's "operand is not the target the operator requires": the whole
  // Pratt call fails.
  const tryArm = (code: string): string => code === '' ? '' : `  { pf = 0; pt = false; pc = false;
    const _a = ((): ${retType} | null | undefined => {
${code}
      return undefined;
    })();
    if (hard) { pos = save; _capped = false; return null; }
    if (_a !== null && _a !== undefined && pos > bestPos) { best = _a; bestPos = pos; bf = pf; bt = pt; bc = pc; }
    pos = save; }`;
  const guarded = (g: Guard, arm: string): string => { const c = guardCond(g, 't', false); return arm !== '' && c.length ? `  if (${c.join(' && ')}) {\n${arm}\n  }` : arm; };
  const nudArm = (a: NudRef): string => {
    switch (a.kind) {
      case 'tok': {
        const tok = r.nudToks[a.index]!;
        return [tryArm(atomArm(tok)), tpl && tok === tpl.token ? tryArm(tplNudCode) : ''].filter(Boolean).join('\n');
      }
      case 'bracket': return tryArm(bracketArms[a.index] ?? '');
      case 'seq': return guarded(r.nudSeqGuard[a.index]!, tryArm(seqArms[a.index] ?? ''));
      case 'capped': return guarded(r.nudCappedGuard[a.index]!, tryArm(cappedArms[a.index] ?? ''));
      case 'prefix': return tryArm(prefixCode);
    }
  };

  // ── binary / postfix / postfixTok / led slots ─────────────────────────────
  const binarySlot = slotOf(ps.binary as { kind: string } | undefined, r.binary.length > 0);
  if (binarySlot) ctx.pratt.binary += Math.max(1, r.binary.length);
  const postfixSlot = slotOf(ps.postfix as { kind: string } | undefined, r.postfix.length > 0);
  if (postfixSlot) ctx.pratt.postfix += r.postfix.length;
  const postfixTokSlot = slotOf(ps.postfixTok as { kind: string } | undefined, r.postfixToks.length > 0);
  if (postfixTokSlot) ctx.pratt.postfixTok += r.postfixToks.length;
  const ledSlot = slotOf(ps.led as { kind: string } | undefined, r.leds.length > 0);
  if (ledSlot) ctx.pratt.led += r.leds.length;

  const ledGuard = (i: number) => {
    const parts: string[] = [];
    if (r.ledAccessTail[i]) parts.push('!tailClosed');
    if (r.ledLbp[i] !== null && r.ledLbp[i] !== undefined) parts.push(`${r.ledLbp[i]} > minBp`);
    if (r.ledSameLine[i]) parts.push('!t.nl');
    if (r.ledNotLeftLeaf[i]) parts.push(`!${J(r.ledNotLeftLeaf[i])}.includes(_shapeHeadText(left))`);
    const gate = r.ledWhen[i];
    if (gate) parts.push(`(_ctx & ${gate.mask}) === ${gate.val}`);
    return parts.length ? `if (${parts.join(' && ')}) ` : '';   // the `if` before the led's block; none when nothing gates it
  };
  // A lid that ALSO has a binary entry (`<` is both a type-arg LED and the
  // relational operator) must fall through to the binary check on LED failure
  // (CST / interpreter parity). Multiple arms sharing a lid fall through to
  // each other; only the LAST arm of a group emits `break ledLoop`.
  const binLids = new Set(r.binary.map((b) => lidOf(ids, b.op)));

  let ledSwitch = '';
  if (ledSlot && r.leds.length > 0) {
    const groups = groupByPreserveOrder(r.leds, (b) => lidOf(ids, b.first));
    const cases = groups.map((g) => {
      const lid = g.key as number;
      const hasBin = binLids.has(lid);
      const arms = g.members.map(({ item: b, index: i }, j) => {
        const armCtx = newShapeEmitCtx(r.name, ctx.look);
        const inner = txnInner(b.steps, armCtx);
        mergeShapeEmitCtx(ctx, armCtx);
        let finish: string;
        if (ledSlot.kind === 'custom') {
          finish = `left = ${customFinish((ledSlot as CustomShape).fn, '_sk', 'ledSave', `[${i}]`, 'left', 'opText')} as ${retType};`;
        } else if (ledSlot.kind === 'node') {
          const ledNode = ledSlot as NodeShape;
          // Visible _sk after drops; at:0 binds left (LED callee / receiver).
          finish = `{ const spOff = leftOff; const end = pos > 0 ? toks[pos - 1]!.end : spOff;
          left = ${emitAstNodeCtor(ledNode, spans, nodeFieldsFromSk(ledNode, 'left'), 'spOff', 'end')} as ${retType};
          leftOff = spOff; leftEnd = end; }`;
        } else if (ledSlot.kind === 'inline') {
          finish = `{ left = (_sk.length === 1 ? _sk[0] : _sk) as ${retType}; leftEnd = pos > 0 ? toks[pos - 1]!.end : leftOff; }`;
        } else {
          finish = `{ const _kids = [left, ..._sk]; left = ${keepFinish('_kids', 'ledSave')} as ${retType}; leftEnd = pos > 0 ? toks[pos - 1]!.end : leftOff; }`;
        }
        return `      ${ledGuard(i)}{
        const ledSave = pos;
        const opText = _src.slice(t.off, t.end);
        const _cappedSave = _capped;
        const _sk: unknown[] = [];
        const _ap: number[] = [];
        if (_shapeTxn(_sk, _ap, () => ${inner})) {
          ${finish}${r.ledCapsFromTail[i] ? `\n          if (_capped) { _form = ${r.ledForm[i]!}; return left; }` : ''}
          form = ${r.ledForm[i]!};${r.ledClosesTail[i] ? ' tailClosed = true;' : ''}
          continue ledLoop;
        }
        pos = ledSave;
        _capped = _cappedSave;
${hasBin ? '' : (j === g.members.length - 1 ? '        break ledLoop;' : '')}
      }`;
      }).join('\n');
      return `      case ${lid}:\n${arms}\n        break;`;
    }).join('\n');
    ledSwitch = `    switch (t.lid) {\n${cases}\n    }`;
  }

  let postfixTokSwitch = '';
  if (postfixTokSlot && r.postfixToks.length > 0) {
    const groups = groupByPreserveOrder(r.postfixToks, (tok) => kidOf(ids, tok));
    const hasTpl = hasTplPostfix;
    const cases = groups.map((g) => {
      const tokName = r.postfixToks.find((t) => kidOf(ids, t) === g.key)!;
      let finish: string;
      if (postfixTokSlot.kind === 'custom') {
        finish = `left = ${customFinish((postfixTokSlot as CustomShape).fn, '[leaf]', 'leftTokStart', '[]', 'left', '_src.slice(t.off, t.end)')} as ${retType};`;
      } else if (postfixTokSlot.kind === 'node') {
        const node = postfixTokSlot as NodeShape;
        finish = `{ const spOff = leftOff; const end = t.end;
          left = ${emitAstNodeCtor(node, spans, node.fields.map((f: FieldDecl) => {
            if (isFieldBindObj(f.bind) && 'at' in f.bind && f.bind.at === 0) return { name: f.name, expr: 'left' };
            if (isFieldBindObj(f.bind) && 'at' in f.bind && f.bind.at === 1) return { name: f.name, expr: 'leaf' };
            return { name: f.name, expr: 'left' };
          }), 'spOff', 'end')} as ${retType}; leftOff = spOff; leftEnd = end; }`;
      } else {
        finish = `{ const _kids = [left, leaf]; left = ${keepFinish('_kids', 'leftTokStart')} as ${retType}; leftEnd = t.end; }`;
      }
      const leafInit = (tpl && tokName === tpl.token && templateSlot)
        ? `const leftTokStart = pos; const _lv = ${leafValExpr(tokName)}; const leaf = ${templateFinish('[_lv]', 'leftTokStart')}; pos++;`
        : `const leaf = ${leafValExpr(tokName)}; const leftTokStart = pos; pos++;`;
      return `      case ${g.key}:
        if (!tailClosed) {
          ${leafInit}
          ${finish}
          form = 0;
          continue ledLoop;
        }
        break;`;
    }).join('\n');
    let tplFinish: string;
    if (postfixTokSlot.kind === 'custom') {
      tplFinish = `left = ${customFinish((postfixTokSlot as CustomShape).fn, '[node]', 'leftTokStart', '[]', 'left', '_src.slice(node_off, node_end)')} as ${retType};`;
    } else if (postfixTokSlot.kind === 'node') {
      const node = postfixTokSlot as NodeShape;
      tplFinish = `{ const spOff = leftOff; const end = pos > 0 ? toks[pos - 1]!.end : leftOff;
          left = ${emitAstNodeCtor(node, spans, node.fields.map((f: FieldDecl) => {
            if (isFieldBindObj(f.bind) && 'at' in f.bind && f.bind.at === 0) return { name: f.name, expr: 'left' };
            if (isFieldBindObj(f.bind) && 'at' in f.bind && f.bind.at === 1) return { name: f.name, expr: 'node' };
            return { name: f.name, expr: 'left' };
          }), 'spOff', 'end')} as ${retType}; leftOff = spOff; leftEnd = end; }`;
    } else {
      tplFinish = `{ const _kids = [left, node]; left = ${keepFinish('_kids', 'leftTokStart')} as ${retType}; leftEnd = pos > 0 ? toks[pos - 1]!.end : leftEnd; }`;
    }
    let tplPart = '';
    if (hasTpl) {
      if (templateSlot) {
        tplPart = `
    if (!tailClosed && t.kid === ${kidOf(ids, '$templateHead')}) {
      const leftTokStart = pos;
      const node_off = t.off;
      const _tm = matchTemplateAstKids(parseAst${r.postfixTplHole});
      if (_tm !== null) {
        const node = ${templateFinish('_tm.kids', '_tm.save')};
        const node_end = pos > 0 ? toks[pos - 1]!.end : node_off;
        ${tplFinish}
        leftEnd = pos > 0 ? toks[pos - 1]!.end : leftEnd;
        form = 0;
        continue ledLoop;
      }
    }`;
      } else {
        tplPart = `
    if (!tailClosed && t.kid === ${kidOf(ids, '$templateHead')}) {
      const leftTokStart = pos;
      const node_off = t.off;
      const node = matchTemplateAstLegacy(parseAst${r.postfixTplHole});
      const node_end = pos > 0 ? toks[pos - 1]!.end : node_off;
      if (node !== null) {
        ${tplFinish}
        leftEnd = pos > 0 ? toks[pos - 1]!.end : leftEnd;
        form = 0;
        continue ledLoop;
      }
    }`;
      }
    }
    postfixTokSwitch = `    switch (t.kid) {\n${cases}\n    }${tplPart}`;
  }

  // The operator row (tsPrattOpTables' ${name}_ROW, parser-ir prattOpRow): a postfix lbp of 0
  // is no postfix operator, a binary lbp of 0 no binary one (minBp >= 0).
  const postRead = `    const prow = ${r.name}_ROW[t.lid]!;
    if (!tailClosed && (prow >>> ${OP_ROW.postShift} & ${OP_ROW.bpMask}) > minBp${r.postfixSameLine ? ' && !t.nl' : ''}) {
      if (form !== 0 && (prow & ${OP_ROW.postTgt}) !== 0) return null;`;
  const binRead = `    const info = ${r.name}_ROW[_opLid(t)]!;
    if ((info & ${OP_ROW.bpMask}) <= minBp) break;
    if ((info & ${OP_ROW.test}) !== 0 && form !== 0 || (info & ${OP_ROW.noUnary}) !== 0 && form === 2) return null;`;
  let postfixCode = '';
  if (postfixSlot) {
    if (postfixSlot.kind === 'node') {
      const node = postfixSlot as NodeShape;
      postfixCode = `${postRead}
      const opText = _src.slice(t.off, t.end);
      pos++;
      const spOff = leftOff;
      const end = t.end;
      const _sk: unknown[] = [left];
      left = ${emitAstNodeCtor(node, spans, nodeFieldsFromSk(node), 'spOff', 'end')} as ${retType};
      leftOff = spOff; leftEnd = end;
      tailClosed = true; form = 1; continue;
    }`;
    } else if (postfixSlot.kind === 'custom') {
      postfixCode = `${postRead}
      const opText = _src.slice(t.off, t.end);
      const save = pos; pos++;
      left = ${customFinish((postfixSlot as CustomShape).fn, '[]', 'save', '[]', 'left', 'opText')} as ${retType};
      leftEnd = pos > 0 ? toks[pos - 1]!.end : leftEnd;
      tailClosed = true; form = 1; continue;
    }`;
    } else {
      postfixCode = `${postRead}
      const opText = _src.slice(t.off, t.end);
      const save = pos; pos++;
      const _kids = [left, opText];
      left = ${keepFinish('_kids', 'save')} as ${retType};
      leftEnd = t.end;
      tailClosed = true; form = 1; continue;
    }`;
    }
  }

  let binaryCode = '    break;';
  if (binarySlot) {
    if (binarySlot.kind === 'node') {
      const binaryNode = binarySlot as NodeShape;
      binaryCode = `${binRead}
    const ledSave = pos;
    const opText = _src.slice(t.off, _opEnd);
    pos += _opN;
    const right = parseAst${r.name}_bp(info >>> ${OP_ROW.rbpShift} & ${OP_ROW.bpMask});
    if (right === null) { pos = ledSave; break; }
    const spOff = leftOff;
    const end = pos > 0 ? toks[pos - 1]!.end : spOff;
    const _sk: unknown[] = [left, right];
    left = ${emitAstNodeCtor(binaryNode, spans, nodeFieldsFromSk(binaryNode), 'spOff', 'end')} as ${retType};
    leftOff = spOff;
    leftEnd = end;`;
    } else if (binarySlot.kind === 'custom') {
      binaryCode = `${binRead}
    const ledSave = pos;
    const opText = _src.slice(t.off, _opEnd);
    pos += _opN;
    const right = parseAst${r.name}_bp(info >>> ${OP_ROW.rbpShift} & ${OP_ROW.bpMask});
    if (right === null) { pos = ledSave; break; }
    left = ${customFinish((binarySlot as CustomShape).fn, '[right]', 'ledSave', '[]', 'left', 'opText')} as ${retType};
    leftEnd = pos > 0 ? toks[pos - 1]!.end : leftEnd;`;
    } else {
      binaryCode = `${binRead}
    const ledSave = pos;
    const opText = _src.slice(t.off, _opEnd);
    pos += _opN;
    const right = parseAst${r.name}_bp(info >>> ${OP_ROW.rbpShift} & ${OP_ROW.bpMask});
    if (right === null) { pos = ledSave; break; }
    const _kids = [left, opText, right];
    left = ${keepFinish('_kids', 'ledSave')} as ${retType};
    leftEnd = pos > 0 ? toks[pos - 1]!.end : leftEnd;`;
    }
  }

  const hasLedLoop = !!(ledSwitch || postfixTokSwitch || postfixCode);

  // Capped NUD returns early with _capped=true BEFORE the IIFE (CST oracle).
  // Non-capped path forces _capped=false after the IIFE — only the capped arms above produce a capped node.
  return finalize(`function parseAst${r.name}(): ${retType} | null {
  return parseAst${r.name}_bp(0);
}
function parseAst${r.name}_bp(minBp: number): ${retType} | null {
  let left = parseAst${r.name}_nud(minBp);
  if (left === null) return null;
  let form = _form;
  if (_capped) return left;
  let leftOff = (typeof left === 'object' && left !== null && 'off' in left && typeof (left as { off?: number }).off === 'number')
    ? (left as { off: number }).off
    : (pos > 0 ? toks[Math.max(0, pos - 1)]!.off : 0);
  let leftEnd = (typeof left === 'object' && left !== null && 'end' in left && typeof (left as { end?: number }).end === 'number')
    ? (left as { end: number }).end
    : (pos > 0 ? toks[pos - 1]!.end : leftOff);
  let tailClosed = _tail;
  ${hasLedLoop ? 'ledLoop: ' : ''}for (;;) {
    const t = peek();
    if (t === null) break;
${ledSwitch}
${postfixTokSwitch}
${postfixCode}
${binaryCode}${binarySlot ? '\n    if (_capped) { _form = 1; return left; }\n    form = 1; tailClosed = true;' : ''}
  }
  _capped = false;
  _form = form;
  return left;
}
function parseAst${r.name}_nud(minBp: number): ${retType} | null {
  _capped = false;
  const t = peek();
  if (t === null) return null;
  const save = pos;
  let best: ${retType} | null = null, bestPos = save, bf = 0, bt = false, bc = false;
  let pf = 0, pt = false, pc = false, hard = false;   // set by the arm being tried
${r.nudOrder.map(nudArm).filter(Boolean).join('\n')}
  _capped = bc;
  _form = bf;
  _tail = bt;
  pos = bestPos;
  return best;
}`);
}

function emitShapeParseHelpers(ir: ParserIR, ids: LexIdPlan): string {
  const tpl = ir.tpl;
  const ck = tplCookedUsed(ir);
  // Shape template kids helper. CST matchTemplate is untouched (byte-identical).
  // interp: the rule that parses each hole and yields its AST — the one the matching
  // reference declares (≡ CST matchTemplate).
  const tplHelper = tpl ? `function _shapeTplSnap(): { pos: number; capped: boolean } {
  return { pos, capped: _capped };
}
function _shapeTplRestore(s: { pos: number; capped: boolean }): void {
  pos = s.pos; _capped = s.capped;
}
function matchTemplateAstKids(interp: () => unknown | null${ck ? ', ck = false' : ''}): { kids: unknown[]; save: number } | null {
  const t = peek();
  if (t === null || t.kid !== ${kidOf(ids, '$templateHead')}${ck ? ` || ck && !tplCooked(t, ${tlen(tpl!.open)})` : ''}) return null;
  const kids: unknown[] = [];
  const save = pos;
  const saveSnap = _shapeTplSnap();
  kids.push(_shapeLeafString(t));
  pos++;
  for (;;) {
    ${ir.tpl?.holeCtx ? `const _hc = _ctx; _ctx = ${ctxWord(ir.tpl.holeCtx.keep, ir.tpl.holeCtx.set, '_hc')}; const holeAst = interp(); _ctx = _hc;` : 'const holeAst = interp();'}
    if (holeAst === null) { _shapeTplRestore(saveSnap); return null; }
    kids.push(holeAst);
    const next = peek();
    if (next === null) { _shapeTplRestore(saveSnap); return null; }
${ck ? `    if (ck && (next.kid === ${kidOf(ids, '$templateMiddle')} || next.kid === ${kidOf(ids, '$templateTail')}) && !tplCooked(next, ${tlen(tpl!.interpClose)})) { _shapeTplRestore(saveSnap); return null; }
` : ''}    if (next.kid === ${kidOf(ids, '$templateMiddle')}) {
      kids.push(_shapeLeafString(next));
      pos++;
      continue;
    }
    if (next.kid === ${kidOf(ids, '$templateTail')}) {
      kids.push(_shapeLeafString(next));
      pos++;
      break;
    }
    _shapeTplRestore(saveSnap);
    return null;
  }
  return { kids, save };
}
function matchTemplateAstLegacy(interp: () => unknown | null${ck ? ', ck = false' : ''}): unknown | null {
  const _tm = matchTemplateAstKids(interp${ck ? ', ck' : ''});
  if (_tm === null) return null;
  const off = _tm.save < toks.length ? toks[_tm.save]!.off : 0;
  const end = pos > 0 ? toks[pos - 1]!.end : off;
  return { type: '$template', children: _tm.kids, headText: _shapeHeadText(_tm.kids[0]), off, end };
}
` : '';
  return `// ─── Shape parse helpers ─────────────────────────────────────────────────────
function _shapeDropLit(lid: number): boolean {
  if (_GT_LIT[lid] !== 0) return _matchComp(lid);
  const t = peek();
  if (t === null || t.lid !== lid) return false;
  pos++; return true;
}
function _shapeKeepLit(lid: number, _tt: string): boolean {
  if (_GT_LIT[lid] !== 0) return _matchComp(lid);
  const t = peek();
  if (t === null || t.lid !== lid) return false;
  pos++; return true;
}
function _shapeDropTok(kid: number): boolean {
  const t = peek();
  if (t === null || t.kid !== kid) return false;
  pos++; return true;
}
function _shapeKeepTok(kid: number): boolean {
  const t = peek();
  if (t === null || t.kid !== kid) return false;
  pos++; return true;
}
function _shapeLeafNumber(t: Tok): number { return Number(_src.slice(t.off, t.end)); }
function _shapeLeafIdent(t: Tok): string { return _src.slice(t.off, t.end); }
function _shapeLeafString(t: Tok): string { return _src.slice(t.off, t.end); }
function _shapeLeafBigint(t: Tok): bigint { const s = _src.slice(t.off, t.end); return BigInt(s.endsWith('n') ? s.slice(0, -1) : s); }
function _shapeLeafBoolean(t: Tok): boolean { return _src.slice(t.off, t.end) === 'true'; }
function _shapePack(values: unknown[]): unknown {
  return values.length === 0 ? null : values.length === 1 ? values[0] : values.slice();
}
/** Head-leaf text for notLeftLeaf guards (CST headLeafText analogue). */
function _shapeHeadText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.headText === 'string' && o.headText.length > 0) return o.headText;
    // Unary / Update: CST first child is the operator leaf.
    if (typeof o.operator === 'string' && 'argument' in o && !('left' in o) && !('right' in o)) return o.operator;
    if (typeof o.name === 'string') return o.name;
    if (typeof o.value === 'string' || typeof o.value === 'number' || typeof o.value === 'bigint') return String(o.value);
    if ('left' in o) return _shapeHeadText(o.left);
    if ('callee' in o) return _shapeHeadText(o.callee);
    if (Array.isArray(o.children) && o.children.length > 0) return _shapeHeadText(o.children[0]);
    if ('argument' in o) return _shapeHeadText(o.argument);
    if ('expression' in o) return _shapeHeadText(o.expression);
  }
  return '';
}
/** Transaction boundary for every speculative RD/Pratt body. */
function _shapeTxn(kids: unknown[], altPath: number[], body: () => boolean): boolean {
  const sp = pos;
  const kk = kids.length;
  const ak = altPath.length;
  const cap = _capped;
  if (body()) return true;
  pos = sp;
  kids.length = kk;
  altPath.length = ak;
  _capped = cap;
  return false;
}
/** Zero-width trial: restore all recognizer state whether the body succeeds or fails. */
function _shapeProbe(kids: unknown[], altPath: number[], body: () => boolean): boolean {
  const sp = pos;
  const kk = kids.length;
  const ak = altPath.length;
  const cap = _capped;
  const ok = body();
  pos = sp;
  kids.length = kk;
  altPath.length = ak;
  _capped = cap;
  return ok;
}
/** sepBy aligned with CST: zero elements ok; trailing delimiter consumed. */
function _shapeSepRule(elem: () => unknown | null, delimLid: number, out: unknown[]): boolean {
  const first = elem();
  if (first === null) return true;
  out.push(first);
  for (;;) {
    const sp = pos;
    if (!_shapeDropLit(delimLid)) { pos = sp; break; }
    const el = elem();
    if (el === null) break; // trailing delimiter — keep consumed delim, stop
    out.push(el);
  }
  return true;
}

function _shapeIsPartial(v: unknown): v is { __shapePartial: string; mode: 'start' | 'append'; value: unknown } {
  return typeof v === 'object' && v !== null && '__shapePartial' in (v as object);
}
function _shapeFoldList(
  list: unknown[],
  folds: { tag: string; into: string }[],
  state: Record<string, { starts: number; appends: number }>,
): unknown[] {
  const byTag = new Map(folds.map((f) => [f.tag, f.into]));
  const out: unknown[] = [];
  for (const k of list) {
    if (_shapeIsPartial(k) && byTag.has(k.__shapePartial)) {
      const into = byTag.get(k.__shapePartial)!;
      if (k.mode === 'start') {
        state[k.__shapePartial]!.starts++;
        out.push(k.value);
      } else if (k.mode === 'append') {
        const prev = out[out.length - 1];
        if (prev === null || prev === undefined || typeof prev !== 'object') {
          throw new Error('shape: partial append has no preceding start for ' + k.__shapePartial);
        }
        const p = prev as Record<string, unknown>;
        let arr = p[into];
        if (!Array.isArray(arr)) { arr = []; p[into] = arr; }
        (arr as unknown[]).push(k.value);
        state[k.__shapePartial]!.appends++;
      }
      continue;
    }
    if (Array.isArray(k)) { out.push(_shapeFoldList(k, folds, state)); continue; }
    out.push(k);
  }
  return out;
}
/** Fold child partial markers per parent custom folds spec (recursive into list slots). */
function _shapeFoldKids(kids: unknown[], folds: { tag: string; into: string }[]): {
  kids: unknown[];
  state?: Record<string, { starts: number; appends: number }>;
} {
  if (!folds.length) return { kids };
  const state = Object.fromEntries(folds.map((f) => [f.tag, { starts: 0, appends: 0 }]));
  return { kids: _shapeFoldList(kids, folds, state), state };
}
${tplHelper}`;
}

function emitShapeCoverageExport(cov: ShapeEmitCtx): string {
  return `export const shapeCoverage = ${J({
    step: cov.step,
    pratt: cov.pratt,
    unsupported: cov.unsupported,
  })} as const;
`;
}

function emitShapeAstAddon(ir: ParserIR, shapeIR: ShapeIR, ids: LexIdPlan): string {
  if (ir.assignTargets) throw new Error('ts typed AST: declared target contexts are not printed in the typed-AST form yet');
  const cov = newShapeEmitCtx('(aggregate)', ir.lookaheads);
  const fns = shapeIR.rules.map((sir: ShapeIRRule) => {
    const r = ir.rules.find((x) => x.name === sir.name);
    if (!r) return '';
    if (r.kind === 'pratt') return emitAstPrattRule(r, sir, ids, shapeIR, cov, ir);
    return emitAstRdRule(r, sir, ids, shapeIR, cov, ir.forms.buildRules.includes(r.name));
  }).filter(Boolean).join('\n\n');

  if (cov.unsupported.length > 0) {
    const lines = cov.unsupported.map((u) => `  ${u.rule}: ${u.construct}`);
    throw new Error(
      `shape emit: ${cov.unsupported.length} unsupported construct(s):\n${lines.join('\n')}`,
    );
  }

  const entry = ir.entry;
  const rootType = 'AstRoot';
  return `
${emitShapeTypeDecls(ir, shapeIR)}

${emitShapeParseHelpers(ir, ids)}

${fns}

${emitShapeCoverageExport(cov)}

// ─── Shape parseAst entry ────────────────────────────────────────────────────
export function parseAst(src: string, opts?: { customs?: AstCustoms }): ${rootType} | null {
  _enter(); try {
  _astCustoms = opts?.customs ?? {};
  _src = src;
  toks = lex(src);
  pos = 0;
  // The engine runs under the typed layer where it builds nothing it keeps: a dropped rule, a
  // Pratt rule inside a lookahead (ParserIR.forms).
  _builder = cstBuilder; _n = 0;
  const root = parseAst${entry}();
  return root !== null && pos === toks.length ? (root as ${rootType}) : null;
  } finally { _busy = false; }
}
`;
}

const TS_TYPES: Record<Ty, string> = {
  int: 'number', lid: 'number', depth: 'number', pos: 'number', idx: 'number', bool: 'boolean', str: 'string', meta: 'AlignMeta', tok: 'Tok', edit: 'Edit',
  metas: 'AlignMeta[]', toks: 'Tok[]', bools: 'boolean[]', depths: 'number[]', ints: 'number[]', edits: 'Edit[]',
};
// Operator spelling and binding strength; unary is 90, a negative literal 7.
const TS_OPS: Record<BinOp, [string, number]> = {
  or: ['||', 1], and: ['&&', 2], eq: ['===', 3], ne: ['!==', 3], lt: ['<', 4], le: ['<=', 4], gt: ['>', 4], ge: ['>=', 4], shr: ['>>', 5], shl: ['<<', 5], add: ['+', 6], sub: ['-', 6],
};
const TS_IND = '  ';
const tsWrap = (r: R, min: number): string => (r.prec < min ? `(${r.c})` : r.c);
const tsBlock = (lines: string[]): string[] => lines.map((l) => TS_IND + l);

// Shared-algorithm lowering: untyped numbers, GC-managed arrays (capacity is never reserved).
// A construct plan's slot reads (shape-plan.ts EXTERNS) are this target's slot arrays: printed in
// place, as the CST builder reads them (the slot layout, _hs / _sp / _tg, is this printer's).
const SHAPE_SLOT_TS: Record<string, (a: string[]) => string> = {
  slotVal: ([i]) => `_hs[${i}]`, slotTag: ([i]) => `_tg[${i}]!`, slotTop: () => '_n', slotRec: ([k]) => `_Q${k}`,
  slotOff: ([i]) => `_sp[(${i}) * _SW]!`, slotEnd: ([i]) => `_sp[(${i}) * _SW + 1]!`, srcText: ([a, b]) => `_src.slice(${a}, ${b})`,
  textSpan: ([a, b]) => `_src.slice(${a}, ${b})`,
  // An IdentifierName with no escape is its text (the cook's own check is the slow path's).
  cookIdentSpan: ([a, b]) => `(_esc.length === 0 || !_esc.includes(${a}) ? _src.slice(${a}, ${b}) : cook_identifierName(_src.slice(${a}, ${b})))`,
  // The one-slot check (its operands are an index expression and locals: evaluated more than once).
  // A reader-applied top's read under the attribute = true (its operands are an index expression
  // and an int: evaluated more than once).
  slotValT: ([i, m]) => `(_tb[${i}] ? _topR(${i}, ${m === '0' ? `_hs[${i}]` : `slotValV(${i}, ${m})`}) : ${m === '0' ? `_hs[${i}]` : `slotValV(${i}, ${m})`})`,
  topBit: ([c]) => `(_tbit = ${c})`,
  slotAt: ([i, lo, hi, t0, t1]) => `((${i}) >= ${lo} && (${i}) < ${hi} && _tg[${i}]! >= ${t0} && _tg[${i}]! <= ${t1} ? ${i} : -1)`,
};
const tsLowering: Lowering = {
  units: UNITS,
  ident: (n) => n,
  num: { int: 'number', lid: 'number', depth: 'number', pos: 'number', idx: 'number' },
  type: (t) => (isRecList(t) ? `${recName(t)}[]` : isRec(t) ? recName(t) : isOpt(t) ? `${recName(t)} | null` : isValList(t) ? 'ShapeValue[]' : isValTy(t) ? 'any' : TS_TYPES[t]),
  owns: false,
  // Shape values: the evaluator's own representation (src/shape/shape2-eval.ts ShapeValue), absent as
  // undefined; the helpers are the shape runtime's (shapeRuntimeTs).
  shape: {
    vConst: (cx, val) => cx.atom(val === null ? 'null' : JSON.stringify(val), 'val_any', 'val_any'),
    vAbsent: (cx) => cx.atom('undefined', 'val_any', 'val_any'),
    vText: (cx, r) => cx.atom(r.c, 'val_any', 'val_any'),
    // ONE flat object literal: the shape's node keys (ShapePlan.nodeKeys), then the fields in the
    // term's order, an absent one undefined (so every node of one arm has one hidden class; JSON
    // leaves an undefined field out, as the evaluator does).
    mkNode: (cx, kind, fields, start, end) => { const k = SHAPE!.nodeKeys; return cx.atom(`{ ${J(k.kind)}: ${kind.c}, ${J(k.start)}: ${start.c}, ${J(k.end)}: ${end.c}${fields.map(([n, r]) => `, ${J(n)}: ${r.c}`).join('')} }`, 'val_any', 'val_any'); },
    mkRecord: (cx, fields) => cx.atom(`{ record: { ${fields.map(([n, r]) => `${J(n)}: ${r.c}`).join(', ')} } }`, 'val_any', 'val_any'),
    vList: (cx, l) => cx.atom(l.c, 'val_any', 'val_any'),
    // The array is the value itself (the node's field): built in place.
    vNewList: (cx) => cx.atom('[]', 'vals_any', 'vals_any', { owned: true }),
    vPush: (_cx, l, r) => [`${l}.push(${r.c});`],
    vItems: (cx, r) => cx.atom(`(${r.c} as ShapeValue[])`, 'vals_any', 'vals_any'),
    vIs: (_cx, r, val) => ({ c: `${tsWrap(r, 4)} === ${val === null ? 'null' : JSON.stringify(val)}`, prec: 3 }),
    vPresent: (_cx, r) => ({ c: `${tsWrap(r, 4)} !== undefined`, prec: 3 }),
    // Inline: a call of _need is a function entry per child read (one V8 block each); the check is the
    // throw's only branch.
    vNeed: (cx, r) => cx.atom(`((_nv = ${r.c}) instanceof _Missing ? _throwM(_nv) : _nv)`, 'val_any', 'val_any'),
    vMissing: (cx, where, why) => cx.atom(`_missing(${J(where)}, ${J(why)})`, 'val_any', 'val_any'),
    switch: (_cx, on, cases, dflt) => [`switch (${on.c}) {`, ...cases.flatMap((c) => [`${TS_IND}case ${J(c.v)}: {`, ...tsBlock(tsBlock(c.body)), `${TS_IND}${TS_IND}break;`, `${TS_IND}}`]), `${TS_IND}default: {`, ...tsBlock(tsBlock(dflt)), `${TS_IND}}`, '}'],
  },
  charSet: (name, rs) => `const ${name} = /*#__PURE__*/ (() => { const a = new Uint8Array(256); for (const [lo, hi] of [${rs.map(([lo, hi]) => `[${lo},${hi}]`).join(', ')}]) for (let i = lo; i <= hi; i++) a[i] = 1; return a; })();`,
  // A code unit past 255 indexes no table entry (undefined), so it ends the run.
  // A unit loop: Rust's four-per-round shape did not pay in V8 (measure-targets, PR #138: ts-parse
  // -3.9% to +2.6%, ts-parseWith +0.7% to +2.6%, within the 3% noise floor).
  runEndFn: `// The end of the run of code units in set from i: the first j >= i at which s ends or s[j] is not in it.
function lexRunEnd(s: string, i: number, set: Uint8Array): number {
  while (i < s.length && set[s.charCodeAt(i)] === 1) i++;
  return i;
}`,
  findFn: `// Where lit next occurs in s from i: the first j >= i at which s has it, or s.length.
function lexFind(s: string, i: number, lit: string): number {
  const k = s.indexOf(lit, i);
  return k < 0 ? s.length : k;
}`,
  // One code unit per round, compared with each stop: no allocation, no regular expression.
  findAnyFn: (stops) => `// Where the next of ${stops.map((c) => `U+${c.toString(16).toUpperCase().padStart(4, '0')}`).join(', ')} is in s from i, or s.length.
function ${findAnyName(stops)}(s: string, i: number): number {
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (${stops.map((c) => `c === ${c}`).join(' || ')}) return i;
  }
  return s.length;
}`,
  expr: {
    literal: (v) => ({ c: typeof v === 'string' ? JSON.stringify(v) : String(v), prec: typeof v === 'number' && v < 0 ? 7 : ATOM }),
    not: (r) => ({ c: `!${tsWrap(r, ATOM)}`, prec: 90 }),
    bin: (op, a, b) => {
      const [sp, p] = TS_OPS[op];
      const side = (r: R, right: boolean): string =>
        (r.prec < p || (right && r.prec === p) || ((op === 'shr' || op === 'shl') && r.prec < ATOM) || (COMPARISON.has(op) && r.prec >= 3 && r.prec <= 4) ? `(${r.c})` : r.c);
      return { c: `${side(a, false)} ${sp} ${side(b, true)}`, prec: p };
    },
    call: (name, args) => (SHAPE && name in SHAPE_SLOT_TS ? SHAPE_SLOT_TS[name]!(args) : `${name}(${args.join(', ')})`),
    len: (cx, l) => cx.atom(`${tsWrap(l, ATOM)}.length`, 'int', 'number'),
    code: (cx, s, i) => cx.atom(`${tsWrap(s, ATOM)}.charCodeAt(${i.c})`, 'int', 'number'),
    hasAt: (cx, s, i, lit) => cx.atom(`${tsWrap(s, ATOM)}.startsWith(${J(lit)}, ${i.c})`, 'bool', 'bool'),
    inSet: (_cx, set, c) => ({ c: `${set}[${c.c}] === 1`, ty: 'bool', nat: 'bool', prec: TS_OPS.eq[1] }),
    runEnd: (cx, set, s, i) => cx.atom(`lexRunEnd(${s.c}, ${i.c}, ${set})`, 'int', 'number'),
    find: (cx, s, i, lit) => cx.atom(`lexFind(${s.c}, ${i.c}, ${J(lit)})`, 'int', 'number'),
    findAny: (cx, s, i, stops) => cx.atom(`${findAnyName(stops)}(${s.c}, ${i.c})`, 'int', 'number'),
    own: (_cx, r) => r,
    cat: (_cx, parts) => ({ c: parts.map((r) => tsWrap(r, TS_OPS.add[1] + 1)).join(' + '), ty: 'str', nat: 'str', prec: TS_OPS.add[1] }),
    // The decoded table is a module variable (the engine is the module), decoded once on first use.
    tab: (cx, name, i) => cx.atom(`_tab_${name}[${i.c}]`, 'int', 'number'),
  },
  intTable: (name, packed) => `const _TABS_${name} = ${J(packed)};\nlet _tab_${name}: number[] = [];`,
  stmt: {
    comment: (text) => [`// ${text}`],
    let: (cx, s) => [`${s.reassigned ? 'let' : 'const'} ${s.id}${s.infer ? '' : `: ${cx.type(s.ty, 'local')}`} = ${s.r.c};`],
    set: (id, val) => [`${id} = ${val};`],
    if: (s) => {
      const head = `if (${s.c})`;
      if (s.inline !== undefined && TS_IND.length * s.depth + head.length + 1 + s.inline.length <= 110) return [`${head} ${s.inline}`];
      return [`${head} {`, ...tsBlock(s.then), ...(s.else ? ['} else {', ...tsBlock(s.else)] : []), '}'];
    },
    while: (c, body) => [`while (${c}) {`, ...tsBlock(body), '}'],
    break: () => ['break;'],
    run: (call) => `${call};`,
    return: (vals, fn) => {
      if (!tsSlotted(fn.ret)) return [vals.length === 0 ? 'return;' : `return ${vals.length === 1 ? vals[0] : `[${vals.join(', ')}]`};`];
      // The first value is returned, the others are left in the function's slots. When a value
      // calls a family function, every value is computed first, in order, as an array literal
      // computes them: the call (this function again, or one that calls it) would otherwise run
      // after a slot was stored and overwrite it. Without a call no order is observable.
      const store = (v: (i: number) => string) => vals.slice(1).map((_, i) => `${fn.name}_r${i + 1} = ${v(i + 1)};`).join(' ');
      if (fn.calls) return [`const ${vals.map((v, i) => `${fn.name}_t${i} = ${v}`).join(', ')};`, store((i) => `${fn.name}_t${i}`), `return ${fn.name}_t0;`];
      return [store((i) => vals[i]), `return ${vals[0]};`];
    },
    fn: (f) => [
      ...(tsSlotted(f.retTys)
        ? [`// ${f.name}'s values after the first (tsSlotted).`, f.rets.slice(1).map((t, i) => `var ${f.name}_r${i + 1}: ${t} = ${t === 'boolean' ? 'false' : '0'};`).join(' ')]
        : []),
      ...f.doc.map((l) => `// ${l}`),
      `function ${f.name}(${f.params.map((p) => `${p.name}: ${p.type}`).join(', ')}): ${f.rets.length === 0 ? 'void' : f.rets.length === 1 || tsSlotted(f.retTys) ? f.rets[0] : `[${f.rets.join(', ')}]`} {`,
      ...tsBlock(f.body),
      '}',
    ].join('\n'),
  },
  relex: {
    index: 'number',
    expr: {
      index: (l, i) => ({ c: `${tsWrap(l, ATOM)}[${i.c}]`, prec: ATOM }),
      metaInt: (cx, m, f) => cx.atom(`${tsWrap(m, ATOM)}.${f}`, 'int', 'number'),
      metaFlag: (cx, m, f) => cx.atom(`am_${f}(${m.c})`, 'bool', 'bool'),
      tokInt: (cx, t, f) => cx.atom(`${tsWrap(t, ATOM)}.${f}`, 'int', 'number'),
      tokNl: (cx, t) => cx.atom(`${tsWrap(t, ATOM)}.nl`, 'bool', 'bool'),
      editInt: (cx, e, f) => cx.atom(`${e.c}.${f}`, 'int', 'number'),
      editText: (cx, e) => cx.atom(`${e.c}.text`, 'str', 'str'),
      metaText: (cx, t, m) => cx.atom(`am_text(${t.c}, ${m.c})`, 'str', 'str'),
      substr: (cx, s, a, b) => cx.atom(`${tsWrap(s, ATOM)}.slice(${a.c}, ${b.c})`, 'str', 'str'),
      lidOf: (cx, s) => cx.atom(`lid_of(${s.c})`, 'lid', cx.nat('lid')),
      mkMeta: (cx, fs) => cx.atom(`mk_align(${fs.map(([, r]) => r.c).join(', ')})`, 'meta', 'meta'),
      shiftMeta: (cx, m, d) => cx.atom(`shift_align(${m.c}, ${d.c})`, 'meta', 'meta'),
      metaEq: (_cx, a, b) => ({
        c: ['off', 'end', 'kid', 'pd', 'fd', 'flags', 'td'].map((f) => `${a.c}.${f} === ${b.c}.${f}`).join(' && '),
        ty: 'bool', nat: 'bool', prec: TS_OPS.and[1],
      }),
      splice: (_cx, s, a, b, ins) => ({ c: `${tsWrap(s, ATOM)}.slice(0, ${a.c}) + ${ins.c} + ${tsWrap(s, ATOM)}.slice(${b.c})`, ty: 'str', nat: 'str', prec: TS_OPS.add[1] }),
      newList: (cx, ty) => cx.atom('[]', ty, ty, { owned: true }),
      falses: (cx, n) => cx.atom(`new Array<boolean>(${n.c}).fill(false)`, 'bools', 'bools', { owned: true }),
      prefix: (cx, l, n) => cx.atom(`${tsWrap(l, ATOM)}.slice(0, ${n.c})`, l.ty, l.ty, { owned: true }),
    },
    stmt: {
      setAt: (id, i, val) => [`${id}[${i}] = ${val};`],
      push: (_cx, l, r) => [`${l}.push(${r.c});`],
      for: (_cx, v, from, to, body) => [`for (let ${v} = ${from.c}; ${v} < ${to.c}; ${v}++) {`, ...tsBlock(body), '}'],
      forEach: (v, l, body) => [`for (const ${v} of ${l}) {`, ...tsBlock(body), '}'],
      destructure: (_cx, s) => {
        if (tsSlotted(s.callee.ret)) {
          const kw = s.declare ? (s.names.some((n) => s.reassigned(n)) ? 'let ' : 'const ') : '';
          return s.names.map((n, i) => (n === '_' ? (i === 0 ? `${s.call};` : '') : `${kw}${s.ids[i]} = ${i === 0 ? s.call : `${s.callee.name}_r${i}`};`)).filter(Boolean);
        }
        const pat = `[${s.names.map((n) => (n === '_' ? '' : n)).join(', ').replace(/(, )+$/, '')}]`;
        if (!s.declare) return [`${pat} = ${s.call};`];
        return [`${s.names.some((n) => s.reassigned(n)) ? 'let' : 'const'} ${pat} = ${s.call};`];
      },
      lexStep: (_cx, s) => [`({ ${[s.posName === 'pos' ? 'pos' : `pos: ${s.posName}`, ...s.state, s.err === 'err' ? 'err' : `err: ${s.err}`].join(', ')} } = lexFrom(${s.text.c}, ${s.pos}, ${[...s.state, s.out].join(', ')}, 1${s.total ? ', true' : ''}));`],
      lexAll: (_cx, s) => [`${s.total ? 'let' : 'const'} [${s.out}, ${s.err}] = lexAll(${s.text.c}${s.total ? ', true' : ''});`],
    },
  },  record: {
    field: (cx, r, _rec, f, ty, nat) => cx.atom(`${tsWrap(r, ATOM)}.${f}`, ty, nat),
    setField: (id, f, val) => [`${id}.${f} = ${val};`],
    make: (cx, rec, fs) => cx.atom(`{ ${fs.map(([f, v]) => `${f}: ${v}`).join(', ')} }`, `rec_${rec}`, `rec_${rec}`, { owned: true }),
    refType: (rec) => rec,
    refArg: (r) => r.c,
    copy: (cx, r) => cx.atom(`{ ...${r.c} }`, r.ty, r.nat, { owned: true }),
    none: (cx, rec) => cx.atom('null', `opt_${rec}`, `opt_${rec}`),
    some: (cx, rec, r) => cx.atom(r.c, `opt_${rec}`, `opt_${rec}`, { prec: r.prec }),
    isSome: (_cx, r) => ({ c: `${tsWrap(r, 4)} !== null`, prec: 3 }),
    unwrap: (cx, rec, r) => cx.atom(`${tsWrap(r, ATOM)}!`, `rec_${rec}`, `rec_${rec}`),
    // One push per element: a spread passes one argument per element (the engine's argument limit).
    extend: (_cx, l, from) => [`for (const el of ${from.c}) ${l}.push(el);`],
  },
};

// A function of several values whose values after the first are numbers and booleans returns its
// first value and leaves the others in module slots (`<fn>_r1` …, read by the caller right after
// the call): TypeScript has no multiple return values, and an array per call is an allocation per
// call (the element lexer's frame step runs once per element token). A slot is a `var` (no
// temporal-dead-zone check on each access). A later value that owns memory (a string, a list, a
// record) is returned in an array instead: a slot would keep it alive past its caller.
const tsSlotted = (ret: Ty[]): boolean => ret.length > 1 && ret.slice(1).every((t) => isNum(t) || t === 'bool');
// The same read, printed where the hand-written runtime calls a family function of several numbers:
// the element lexer's opens / frame / raw steps (src/ir/lex-family.ts), the Doc's reuse bounds and
// span (src/ir/reuse-family.ts) and its alignment core (src/ir/relex-family.ts). A result nothing
// reads is named '' and not read (the first one is the call itself).
const tsTake = (names: string[], fn: string, args: string): string =>
  names.map((n, i) => i === 0 ? `const ${n} = ${fn}(${args});` : n === '' ? '' : `const ${n} = ${fn}_r${i};`).filter((t) => t !== '').join(' ');

// No callee-FIRST body guards: a JS rd call refused at its dispatch costs less than the guard's test
// on every iteration (measured: TS blocks +0.19% to +0.53% on the real inputs with them).
export const FACTS: PortableFacts = { calleeFirstGuards: false };

// The trivia region (EmitOptions.trivia): the skip tokens of a gap between two tokens, from the
// shared trivia walk (lex-family.ts TRIVIA_FN).
function triviaRegionTs(ir: ParserIR, shared: SharedAlgorithms, recovery = false): string {
  return `
// The skip tokens (comments) the lexer read between tokens: trivia(src, a, b) over the gap [a, b)
// between two consecutive tokens (or before the first, or after the last) is a flat list of
// (start, end, kind) triples, kind an index into TRIVIA_KINDS (the skip tokens' names).
export const TRIVIA_KINDS: readonly string[] = ${JSON.stringify(shared.triviaKinds(ir))};
${shared.lexTrivia(ir, recovery)}
export function trivia(src: string, a: number, b: number): number[] { return lexTrivia(src, a, b); }
`;
}

export const tsTarget = defineParserTarget({
  name: 'typescript',
  ext: 'ts',
  lowering: tsLowering,
  emitParser(grammar: Grammar, shared: SharedAlgorithms, opts: EmitOptions): string {
    const ir = portableIR(grammar, FACTS);
    if (opts.shape) {
      if (opts.recovery) throw new Error('tsTarget: a shape-building parser has no total parsing yet (emit options `shape` and `recovery` together)');
      if (opts.shape.source !== grammar) throw new Error('tsTarget: the shape was defined on another grammar object than the one emitted');
      const plan = shared.shapePlan(opts.shape, ir);
      SHAPE = plan;
      try { return dropUnreferenced(emitTsLibrary(plan.ir, buildLexIdPlan(plan.ir), shared) + '\n' + shared.shapeFamily(plan) + (opts.trivia ? triviaRegionTs(plan.ir, shared) : '')); } finally { SHAPE = null; }
    }
    const rec = !!opts.recovery;
    return dropUnreferenced(emitTsLibrary(ir, buildLexIdPlan(ir), shared, rec) + (rec ? recoveryRegionTs(ir, shared, opts.recovery === 'verify') : '') + (opts.trivia ? triviaRegionTs(ir, shared, rec) : ''));
  },
  emitRunner,
});

// '>'-led composite operators (ir.gtComps): the lexer scans every '>' alone. Where an operator or a
// composite literal is read, a lone '>' extends over each adjacent single-character punct token
// after it while the text stays a composite. _opLid returns the lid read at token pos (peeked as
// t), its token count in _opN and its end offset in _opEnd; the reads count toward maxLook.
function gtRuntime(ir: ParserIR, ids: LexIdPlan): string {
  const lits = new Array<number>(ids.lids.length).fill(0);
  for (const c of ir.gtComps) lits[lidOf(ids, c)] = 1;
  const head = `const _GT_LIT = Uint8Array.from([${lits.join(',')}]);
let _opN = 1, _opEnd = 0;`;
  if (ir.gtComps.length === 0) {
    return `${head}
function _opLid(t: Tok): number { _opN = 1; _opEnd = t.end; return t.lid; }
function _matchComp(_lid: number): boolean { return false; }`;
  }
  return `${head}
const _GT_COMP: Record<string, number> = { ${ir.gtComps.map((c) => `${J(c)}: ${lidOf(ids, c)}`).join(', ')} };
function _opLid(t: Tok): number {
  _opN = 1; _opEnd = t.end;
  if (${compLeadLids(ids).map((l) => `t.lid !== ${l}`).join(' && ')}) return t.lid;
  let lid = t.lid;
  for (let j = pos + 1; j < toks.length; j++) {
    const u = toks[j];
    if (u.kid !== 0 || u.off !== _opEnd || u.end !== u.off + 1) break;
    const c = _GT_COMP[_src.slice(t.off, u.end)];
    if (c === undefined) break;
    lid = c; _opN++; _opEnd = u.end;
  }
  maxLook = Math.max(maxLook, pos + _opN + 1);
  return lid;
}
function _matchComp(lid: number): boolean {
  const t = peek();
  if (t === null || _opLid(t) !== lid) return false;
  pos += _opN; return true;
}`;
}

// The `ahead` test: whether the next token is in tokenSets[k] (see tokenSetBits), compared with `is`.
function tokenSetRuntime(ir: ParserIR, ids: LexIdPlan): string {
  const b = tokenSetBits(ids, ir.tokenSets);
  return `const _SET_WIDTH = ${b.width};
const _SET_KID = ${b.kidBase};
const _SETS = new Uint32Array([${b.words.join(', ')}]);
function inSet(k: number, t: Tok): boolean {
  const w = k >>> 5;
  return (((_SETS[t.lid * _SET_WIDTH + w]! | _SETS[(_SET_KID + t.kid) * _SET_WIDTH + w]!) >>> (k & 31)) & 1) === 1;
}
function ahead(k: number, is: boolean): boolean {
  const t = peek();
  return t === null ? !is : inSet(k, t) === is;
}
// Whether the next token is a word the context in force reserves (ParserIR.ctxWords): with the
// \`ahead\` test of the guard's own set, an \`aheadCtx\` test. Outside every context it reads nothing.
${ctxWordLids(ir, ids).length ? `function ctxWord(): boolean {
  if ((_ctx & ${ctxWordBits(ir)}) === 0) return false;
  const t = peek();
  return t !== null && inCtxWords(t);
}
// Whether t is a word the context in force reserves (a guard's lead test reads the buffered token).
function inCtxWords(t: Tok): boolean {
  return (_ctx & ${ctxWordBits(ir)}) !== 0 && (false${ctxWordLids(ir, ids).map((w) => ` || ((_ctx & ${w.bit}) !== 0 && t.lid === ${w.lid})`).join('')});
}` : `function ctxWord(): boolean { return false; }`}
// Whether the token after the current one is in set k (a longest-match candidate's SECOND guard).
function secondIn(k: number): boolean {
  maxLook = Math.max(maxLook, pos + 2);
  return pos + 1 < toks.length && inSet(k, toks[pos + 1]!);
}`;
}

// A markup container's tests (parser-ir.ts MkOp) over the cursor: the register _mk is the index of
// the element's name token; the name tests are the shared family's (lex-family.ts markupFns).
function markupRuntimeTs(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms): string {
  const m = ir.markup!;
  return `let _mk = 0;
function _mkOpen(): boolean { _mk = pos - 1; return true; }
function _mkMore(): boolean {
  const t = peek();
  if (t === null || t.lid !== ${lidOf(ids, m.tagOpen)}) return true;
  maxLook = Math.max(maxLook, pos + 2);
  if (pos + 1 >= toks.length) return true;
  const u = toks[pos + 1]!, o = toks[_mk]!;
  return !((${m.nameKinds.map((k) => `u.kid === ${kidOf(ids, k)}`).join(' || ') || 'false'}) && ${shared.markupFn('trigger')}(_src, o.off, o.end, u.off, u.end));
}
function _mkSame(): boolean { const o = toks[_mk]!, t = toks[pos - 1]!; return ${shared.markupFn('same')}(_src, o.off, o.end, t.off, t.end); }
function _mkOptional(): boolean { const o = toks[_mk]!; return ${shared.markupFn('optional')}(_src, o.off, o.end); }
`;
}

// One parse at a time (the emitted `_busy` / `_enter`, uncommented there to keep every module
// small): the parse state is the module's, so each public parse or document entry calls `_enter()`
// first, which throws when a parse of the module is running (a builder callback calling back in),
// and clears `_busy` in a `finally`. tokenize / tokenizeTotal touch no parse state: unguarded.
// A validating Doc edit clears `_busy` once its parse is done, before checkTreeEq calls parse().
// A total document's edit refuses first (`if (_busy) _enter();`), before it assigns its text and
// tokens; its reparse takes the flag (a refused nested edit leaves the document as it was).
function emitTsLibrary(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, recovery = false): string {
    return `// GENERATED by parser-ir.ts (tsTarget) — parser LIBRARY for grammar "${ir.grammarName}" (exports \`tokenize\` + \`parse\`).
// The CLI runner (stdin → CST JSON) is a SEPARATE piece — tsTarget.emitRunner(), appended by the harness.

type Tok = { off: number; end: number; nl: boolean; kid: number; lid: number${ir.indent ? '; fl: number' : ''} };
export type Token = { kind: string; text: string; off: number; end: number; nl: boolean; kid: number; lid: number${ir.indent ? '; fl: number /* the flags beyond nl: comment 2, multi-line flow 4 */' : ''} };
// The CST is spans over the source: a leaf's text is src.slice(offset, end). Token indices are
// parse bookkeeping (a composed '>'-led operator spans several tokens, and incremental reuse
// shifts them), so they are not part of it.
export type Leaf = { tokenType: string; offset: number; end: number };
export type Node = { rule: string; children: Cst[]; offset: number; end: number };
export type Cst = Node | Leaf;

${tsLexErr(ir)}${recovery ? tsTotalParam(lexer(ir, ids, shared, true)) : lexer(ir, ids, shared, false)}

let toks: Tok[] = [];
let pos = 0;
// An entry's extent (EntryMeta.ext): one past the furthest token its parse examined. A read past
// the current token (secondIn, a composed '>') records into maxLook at once; a peek records only
// peekEnd, one past its token. Between two moves back the position only grows, so the latest peek
// is the furthest since the last move back: back() folds it into maxLook before the position
// returns, and lookEnd() folds in the stretch since. Every move of the position to an earlier
// token goes through back().
let maxLook = 0;
let peekEnd = 0;
let _capped = false;
let _form = 0;   // assignment-target form of the node the last _nud/_bp call returned
${ir.assignTargets ? targetRuntimeTs(ir.assignTargets) : ''}let _tail = false;   // whether the node the last _nud call returned closes the access tail
// A NUD that matched nothing, from its commit switch: the state its frame leaves then.
function nudNone(): boolean { _capped = false; _form = 0; _tail = false; return false; }
// The context word in force (parser-ir.ts's context word: a bit per context parameter, set where it differs from
// its entry value). A \`ctx\` step sets it for its body and puts back what it found, so outside
// every such body it is 0.
let _ctx = 0;
let _src = '';
let _busy = false;
function _enter(): void { if (_busy) throw new Error('parse re-entered from a builder callback: a module parses one text at a time'); _busy = true; }
function peek(): Tok | null { peekEnd = pos + 1; return pos < toks.length ? toks[pos] : null; }
// Move the position back to sp (sp <= pos), first folding the abandoned stretch's furthest peek into maxLook.
function back(sp: number): void { if (peekEnd > maxLook) maxLook = peekEnd; pos = sp; }
// One past the furthest token the current entry examined.
function lookEnd(): number { return peekEnd > maxLook ? peekEnd : maxLook; }
// Start recording an entry's extent.
function lookReset(): void { maxLook = 0; peekEnd = 0; }
${tplCookedUsed(ir) ? `${recovery ? `// The farthest template piece a \`cooked\` reference refused (its token index; -1: none) and the
// backslash it refused at (rejectDiag reads them).
let _tf = -1, _tq = 0;
` : ''}// The offset of the first backslash in a template piece's text from at that begins no escape, or
// -1 (the span scanner, strict: lex-family.ts tplSpan).
function tplEsc(at: number): number {
  const q = ${shared.tplSpan(ir.tpl!).call('_src', 'at', 'true')};
  return q < -1 ? -2 - q : -1;
}
// Whether the template piece t, its lead delimiter lead units, has a cooked value${recovery ? '; a piece without\n// one is recorded' : ''}.
function tplCooked(t: Tok, lead: number): boolean {
  const q = tplEsc(t.off + lead);
${recovery ? '  if (q >= 0 && pos > _tf) { _tf = pos; _tq = q; }\n' : ''}  return q < 0;
}
` : ''}${memoRuntimeTs(ir)}${tokenSetRuntime(ir, ids)}
${ir.markup ? markupRuntimeTs(ir, ids, shared) : ''}${gtRuntime(ir, ids)}
${engineRuntime(ir, ids)}${rebindRuntimeTs(ir, ids, shared)}${demandFnsTs(ir, ids, shared)}
// Library entry. tokenize(src) is the lexer alone: fresh Token objects the caller owns, and no
// parser state touched. parse(src) lexes and parses; the CST is plain objects, independent of
// any later call. No I/O — see emitRunner() for the stdin → JSON wrapper.
export function tokenize(src: string): Token[] {
  return lex(src).map((t) => ({ kind: tok_kind(t), text: tok_text(src, t), off: t.off, end: t.end, nl: t.nl, kid: t.kid, lid: t.lid${ir.indent ? ', fl: t.fl' : ''} }));
}
${SHAPE ? `// A shape-building parser: parse(src) is the shape's value of the text (its entry rule's), or
// null when the grammar rejects the text; reading an arm the shape leaves out throws.
export function parse(src: string): ShapeValue | null {
  _enter(); try {
  _src = src;
  _iv = _IV0.slice();
  toks = lex(src);
  _esc = escScan(src, toks, ${J(SHAPE.identCookTokens.map((t) => { const k = ids.kids.indexOf(t); if (k < 0) throw new Error(`tsTarget: the cooked token ${t} has no kind id`); return k; }))});
  const root = runW(_shapeBuilder);
  if (root instanceof _Missing) throw new ShapeMissing(root.where, root.why);
  return root;
  } finally { _busy = false; }
}
${shapeRuntimeTs(SHAPE)}` : `export function parse(src: string): Cst | null {
  _enter(); try {
  _src = src;
  return parseTokens(lex(src));
  } finally { _busy = false; }
}
// The entry rule over a token list of the CURRENT _src, with the CST builder.
function parseTokens(tokens: Tok[]): Cst | null {
  toks = tokens;
  return runW(cstBuilder);
}
`}
${docEditBlock(ir, shared)}
${docRuntime(ir)}
// The lifted steps (lift), printed after every site that names one.
${liftedFns(ids)}`;
}

// The emit option `recovery` (src/emit.ts): total parsing's entry, a region appended to the default
// module and touching none of it. A rejected parse is run again for its reject facts (the cold path:
// valid input is runW's parse alone); the recovery family decides the diagnostic and its words.
// The interpreter's engine (src/ir/recovery-family.ts ENGINE_EXTERNS) over this module's parse state:
// each a call of what the native functions do. The module is the engine, so they are module
// functions; the native dispatch by id is a switch over the plan's ids or a table of the functions,
// the shorter (ParserIR.forms says which functions exist in building form).
function recoveryEngineTs(ir: ParserIR, verify: boolean): string {
  const ids = buildLexIdPlan(ir), ar = buildArenaIdPlan(ir, ids);
  // The native dispatch (recovery-family.ts nativeCases): a switch, or a table of the functions
  // that `use` calls as f (a hole: undefined).
  const nc = nativeCases(ir, ar);
  const disp = <X>(on: string, cases: [number, X][], fn: (x: X) => string, use: (f: string) => string) => {
    const none = `\n  throw new Error('recovery: no native function ' + ${on});`;
    return shorterDispatch(cases, fn, (cs) => `switch (${on}) {${cs.map(([k, c]) => ` case ${k}: return ${use(c)};`).join('')} }${none}`,
      (slots) => ({ body: `const f = [${slots.map((x) => x ?? '').join(', ')}][${on}];\n  if (f !== undefined) return ${use('f')};${none}` })).body;
  };
  return `const _RNAMES: string[] = ${J(withReservedRules(ar).ruleNames)};
// The marks (position, children height, repair memory length) the interpreter takes, in triples;
// the repair memory (recovery-family.ts RM_*); the offset of the node last finished; the
// interpreted steps of the run.
let _rmarks: number[] = [];
let _rm: number[] = [];
let _rfinOff = 0, _rsteps = 0, _ropLid = 0;
function enPos(): number { return pos; }
function enSetPos(p: number): void { pos = p; }
function enBack(p: number): void { back(p); }
function enPeekKid(): number { const t = peek(); return t === null ? -1 : t.kid; }
function enPeekLid(): number { const t = peek(); return t === null ? -1 : t.lid; }
function enPeekNl(): boolean { const t = peek(); return t !== null && t.nl; }
function enPeekWide(): boolean { const t = peek(); return t !== null && t.end > t.off; }
${ir.indent ? 'function enPeekFl(f: number): boolean { const t = peek(); return t !== null && (t.fl & f) !== 0; }\n' : ''}function enLit(l: number): boolean { return matchLitW(l); }
function enComp(l: number): boolean { return _matchComp(l); }
function enTok(k: number): boolean { return matchTokW(k); }
function enAhead(set: number, is: boolean): boolean { return ahead(set, is); }
function enCtxWord(): boolean { return ctxWord(); }
function enWhen(mask: number, val: number): boolean { return (_ctx & mask) === val; }
function enCtxSet(keep: number, set: number): void { _ctx = (_ctx & keep) | set; }
function enSecondIn(set: number): boolean { return secondIn(set); }
function enInSet(k: number, lid: number, kid: number): boolean { const w = k >>> 5; return (((_SETS[lid * _SET_WIDTH + w]! | _SETS[(_SET_KID + kid) * _SET_WIDTH + w]!) >>> (k & 31)) & 1) === 1; }
function enLook(id: number): boolean {
  ${disp('id', nc.look, (i) => `look${i}`, (f) => `${f}()`)}
}
function enRule(r: number): boolean {
  ${disp('r', nc.rule, (r) => `parse${r}W`, (f) => `${f}()`)}
}
function enBp(r: number, bp: number): boolean {
  ${nc.bp.length ? disp('r', nc.bp, (r) => `${r}_bpW`, (f) => `${f}(bp)`) : `// Without a Pratt rule the interpreter never reaches enBp: it throws naming its arguments.
  throw new Error('recovery: no Pratt rule (rule ' + r + ', binding power ' + bp + ')');`}
}
function enShared(i: number): boolean {
  ${disp('i', nc.shared, (i) => `sub${i}W`, (f) => `${f}()`)}
}
function enTpl(hole: number): boolean {
  ${disp('hole', nc.tpl, (h) => `parse${h}W`, (f) => `matchTemplateW(${f})`)}
}
${tplCookedUsed(ir) ? `function enTplCk(hole: number): boolean {
  ${disp('hole', nc.tpl.filter(([, h]) => tplCookedHoles(ir).includes(h)), (h) => `parse${h}W`, (f) => `matchTemplateW(${f}, true)`)}
}
function enTplEsc(): number {
  const t = toks[pos];
  if (t === undefined) return -1;
  return tplEsc(t.off + (t.kid === ${kidOf(ids, '$templateMiddle')} || t.kid === ${kidOf(ids, '$templateTail')} ? ${tlen(ir.tpl!.interpClose)} : ${tlen(ir.tpl!.open)}));
}
` : ''}${nc.pick.length ? `function enPick(r: number): number {
  switch (r) {${nc.pick.map(([k, r]) => ` case ${k}: return pick${r}();`).join('')} }
  return -2;
}
function enPickOut(): void { _pkDepth--; }
` : ''}function enSh(): number { return _n; }
function enMark(): number { _rmarks.push(pos, _n, _rm.length); return _rmarks.length / 3 - 1; }
function enReset(k: number): void { back(_rmarks[3 * k]!); _n = _rmarks[3 * k + 1]!; _rm.length = _rmarks[3 * k + 2]!; }
function enUnmark(k: number): void { _rmarks.length = 3 * k; }
function enMarkDrop(k: number): void { _rmarks.splice(3 * k, 3); }
function enRm(i: number): number { return _rm[i]!; }
function enRmSet(i: number, v: number): void { _rm[i] = v; }
function enRmLen(): number { return _rm.length; }
function enRmPush(v: number): void { _rm.push(v); }
function enRmCut(n: number): void { _rm.length = n; }
${measureOn(ir) ? `// The measure memo (recovery-family.ts riMemo): an int list, made fresh per parse.
let _mo: number[] = [];
function enMo(i: number): number { return _mo[i]!; }
function enMoSet(i: number, v: number): void { _mo[i] = v; }
function enMoLen(): number { return _mo.length; }
function enMoCut(n: number): void { _mo.length = n; }
${verify ? "function enMoBad(): void { throw new Error('recovery: a kept outcome of the measure memo differs from its rule interpreted again'); }\n" : ''}` : ''}function enMiss(r: number): void { const off = pos < toks.length ? toks[pos]!.off : pos > 0 ? toks[pos - 1]!.end : 0; _put(_RNAMES[r]!, _n, off, off, pos, off, off); _rfinOff = off; }
function enLookEnd(): number { return lookEnd(); }
function enLookSet(e: number): void { maxLook = e; peekEnd = 0; }
function litText(x: number): string { return _LIDS[x]!; }
function kindText(x: number): string { return KIND_STR[x]!; }
function ruleText(x: number): string { return _RNAMES[x]!; }
// A fresh repair memory: not recovering, no failure, no probe, no frame, no attempt, no bar.
function _rmFresh(): void { _rm = new Array<number>(${RM_DIAGS}).fill(0); _rm[${RM_FAIL}] = -1; _rm[${RM_PROBE}] = -1; _rm[${RM_SP}] = -1;${measureOn(ir) ? ' _mo = [];' : ''} }
function enWin(r: number, c: number, save: number, sb: number): void { finR(_RNAMES[r]!, c, save); _rfinOff = _sp[c * _SW]!; _keep(sb, c); }
function enFinLed(r: number, sb: number, _off: number, _tok: number): void { finP(_RNAMES[r]!, sb); _rfinOff = _sp[sb * _SW]!; }
function enFinOff(): number { return _rfinOff; }
function enOpLid(): number { _ropLid = _opLid(peek()!); return _ropLid; }
function enLeafOpN(): void { opLeafW(peek()!, _ropLid); pos += _opN; }
function enLeafOp(): void { leafSlotW('$operator', peek()!); pos++; }
function enLeafKid(): void { const t = peek()!; leafSlotW(tok_kind(t), t); pos++; }
function enHeadLid(sb: number): number { return sb < _n ? lid_of(headLeafTextW(sb)) : 0; }
function enSt(k: number): number { return ${ir.markup ? `k === ${ST_MK} ? _mk : ` : ''}k === ${ST_CAPPED} ? (_capped ? 1 : 0) : k === ${ST_FORM} ? _form : k === ${ST_TAIL} ? (_tail ? 1 : 0) : _ctx; }
function enSetSt(k: number, v: number): void { ${ir.markup ? `if (k === ${ST_MK}) _mk = v; else ` : ''}if (k === ${ST_CAPPED}) _capped = v !== 0; else if (k === ${ST_FORM}) _form = v; else if (k === ${ST_TAIL}) _tail = v !== 0; else _ctx = v; }
${ir.markup ? `function enMk(op: number): boolean { return ${MK_OPS.map((o, i) => `${i < MK_OPS.length - 1 ? `op === ${i} ? ` : ''}_mk${o[0]!.toUpperCase()}${o.slice(1)}()`).join(' : ')}; }\n` : ''}function enTick(): void { _rsteps++; }
${hasRebind(ir) ? '// The re-bind\'s capped operand, interpreted (rebind-family.ts; the marks are the native forms\'): the cap is `toks` sliced for the call.\nfunction riRbCapped(led: number, i: number, d: number): boolean { const full = toks; toks = full.slice(0, i); const ok = riRbStep(led, 1, d); toks = full; return ok; }\n' : ''}/**
 * parseInterpreted: the strict interpreter of the parse plan (the recovery family) from the entry
 * rule, \`depth\` rule levels interpreted and the native functions below: parseWith's root and
 * verdict on every input. \`steps\`: the interpreted steps it took.
 */
export function parseInterpreted<H>(src: string, builder: Builder<H>, depth: number): { root: H | null; steps: number } {
  _enter(); try {
  _src = src;
  const [ts, err] = lexAll(src);
  if (err !== null) return { root: null, steps: 0 };
  toks = ts;
  if (_tab_rt.length === 0) _tab_rt = unpackInts(_TABS_rt);
  pos = 0;
  lookReset();
  _builder = builder;
  _n = 0;
  _rmarks = [];
  _rmFresh();
  _rsteps = 0;
  const ok = riRule(${ar.ruleNames.indexOf(ir.entry)}, depth) && pos === toks.length;
  const sole = ok && _soleOk(0);
  const root = sole ? _sole(0) as H : null;
  _hs.fill(null);
  if (ok && !sole) throw new Error('the builder kept no node for the root rule of an accepted parse (a Builder must return one for the entry rule)');
  return { root, steps: _rsteps };
  } finally { _busy = false; }
}`;
}

function recoveryRegionTs(ir: ParserIR, shared: SharedAlgorithms, verify: boolean): string {
  const ext = ir.reuse ? '\n  for (const m of _entries) if (m.ext > look) look = m.ext;' : '';
  return `
// ---- recovery: the emit option { recovery: true }; generated from src/ir/recovery-family.ts (shared by the TS / Go / Rust targets) ----
type Diag = { kind: number; off: number; end: number; relOff: number; relEnd: number; arg: number };
// The recovery interpreter's best longest-match candidate so far (recovery-family.ts BEST).
type BestCand = { pos: number; off: number; won: number; form: number; tail: number; capped: number; h0: number; hb: number };
${shared.recoveryFamily(ir, undefined, verify)}
${shared.lexDiags(ir)}
// ---- the total relex (the total document's): generated from src/ir/relex-family.ts ----
${shared.relexTotal(ir)}
${recoveryEngineTs(ir, verify)}
/** A diagnostic: a span of the source, its message, and a related location (relOff >= 0). */
export type Diagnostic = { offset: number; end: number; message: string; related?: { offset: number; end: number; message: string } };
function diagnosticOf(src: string, d: Diag): Diagnostic {
  const out: Diagnostic = { offset: d.off, end: d.end, message: diagMessage(src, d) };
  if (d.relOff >= 0) out.related = { offset: d.relOff, end: d.relEnd, message: diagRelated() };
  return out;
}
// The strict parse's error over toks: the entry rule run as runW runs it, and its diagnostic. The
// examined extent is the furthest of every top-level entry's (lookEnd() holds the last one's).
function rejectRun<H>(builder: Builder<H>): Diag {
  pos = 0;
  lookReset();${tplCookedUsed(ir) ? '\n  _tf = -1;' : ''}
  _builder = builder;
  _n = 0;
  const ok = parse${ir.entry}W();
  let look = lookEnd();${ext}
  _hs.fill(null);
  return rejectDiag(toks, pos, ok, look${tplCookedUsed(ir) ? ', _tf, _tq' : ''});
}
// The work of the last parseTotal (the gate's measurement): interpreted steps, attempts, the most
// attempts one scope took.
let _rwork = [0, 0, 0];
/** The interpreted steps, the attempts and the most attempts of one scope the last parseTotal took (0 for an accepted text). */
export function lastTotalWork(): { steps: number; attempts: number; maxAttempts: number } { return { steps: _rwork[0]!, attempts: _rwork[1]!, maxAttempts: _rwork[2]! }; }
// The strict error of a text a total lex found errors in: where parse() stops, the lexer's error
// or, where the strict lex succeeds, the strict parse's over its tokens (run before the total
// parse, which then starts afresh). A strict parse that accepts it would be a total lex that
// changed a valid text's tokens: loud.
function strictOf<H>(src: string, builder: Builder<H>): Diagnostic {
  const [st, se] = lexAll(src);
  if (se !== null) return { offset: se.off, end: Math.max(se.off, se.end), message: lexError(src, se).message };
  toks = st;
  if (runW(builder) !== null) throw new Error('parseTotal: a total lex found an error in a text the strict parse accepts');
  return diagnosticOf(src, rejectRun(builder));
}
/** The tokens of src as total parsing reads them (a total lex): a text no strict lex accepts still
 *  has them, an unterminated token delivered as its kind (where it ends: lex-family.ts openForm). */
export function tokenizeTotal(src: string): Token[] {
  return lexAll(src, true)[0].map((t) => ({ kind: tok_kind(t), text: tok_text(src, t), off: t.off, end: t.end, nl: t.nl, kid: t.kid, lid: t.lid${ir.indent ? ', fl: t.fl' : ''} }));
}
/**
 * parseTotal: parseWith that also parses a rejected text. An accepted text gives parseWith's root
 * and no errors. A rejected one gives a tree all the same, with its repairs (recovery-family.ts):
 * \`$missing\` nodes (zero-width, no children) where a literal or token the parse required is
 * absent, \`$error\` nodes over tokens it skipped, and one diagnostic per repair, in order; and
 * \`strict\`, the error of the strict parse (where it stopped: the interpreter's primary error,
 * with the farthest token it examined as its related location). A repair is placed where the fix
 * goes, which can lie before the place the strict parse noticed the error. The text is lexed
 * totally (tokenizeTotal): an unterminated token is delivered as its kind with one diagnostic
 * ("unterminated <Kind>", its span the token; a template hole open at the end of input is closed
 * by a zero-width tail there), an identifier with an invalid escape as the identifier with one
 * ("invalid escape in <Kind>"), a character no token begins with is a token the
 * repairs skip; the diagnostics are in offset order, and \`strict\` is then parse()'s error (the
 * lexer's, or the strict parse's). A lexer error a total lex does not yet continue past (an
 * invalid escape in a template) gives no root and that error.
 */
export function parseTotal<H>(src: string, builder: Builder<H>): { root: H | null; errors: Diagnostic[]; strict?: Diagnostic } {
  _enter(); try {
  _src = src;
  _rwork = [0, 0, 0];
  const [ts, err] = lexAll(src, true);
${hardLexTest(!!ir.indent, 'err.kind', '===') === null ? '' : `  // A lexer error a total lex does not continue past: no root, and parse()'s error (the strict lex's).
  if (err !== null && ${hardLexTest(!!ir.indent, 'err.kind', '===')}) { const e = lexAll(src)[1] ?? err; return { root: null, errors: [{ offset: e.off, end: Math.max(e.off, e.end), message: lexError(src, e).message }] }; }
`}  if (err === null) return parseTotalToks(src, ts, false, [], builder);
  // A lexer error the total lex continued past: parse()'s error is the strict lex's (or the strict parse's).
  const strict = strictOf(src, builder);
  return { ...parseTotalToks(src, ts, true, lexDiagnostics(src, ts), builder), strict };
  } finally { _busy = false; }
}
// parseTotal from a total lex's tokens: soft, whether the lex found an error it continued past
// (lexd, its diagnostics: an unterminated token, an invalid escape in an identifier; a character
// no token begins with is a token the repairs skip). The strict error of a soft text (strictOf) is
// the caller's: it needs a strict lex.
function parseTotalToks<H>(src: string, ts: Tok[], soft: boolean, lexd: Diagnostic[], builder: Builder<H>): { root: H | null; errors: Diagnostic[]; strict?: Diagnostic } {
  _src = src;
  _rwork = [0, 0, 0];
  toks = ts;
  const root = runW(builder);
  if (root !== null) return { root, errors: lexd };
  const strict = soft ? undefined : diagnosticOf(src, rejectRun(builder));
  if (_tab_rt.length === 0) _tab_rt = unpackInts(_TABS_rt);
  pos = 0;
  lookReset();
  _builder = builder;
  _n = 0;
  _capped = false; _form = 0; _tail = false; _ctx = 0;
  _rmarks = [];
  _rmFresh();
  _rsteps = 0;
  riTotal();
  const sole = _soleOk(0);
  const rec = sole ? _sole(0) as H : null;
  _hs.fill(null);
  if (!sole) throw new Error('the builder kept no node for the root rule of a recovered parse (a Builder must return one for the entry rule)');
  const errors: Diagnostic[] = [];
  for (let i = ${RM_DIAGS}; i + 2 < _rm.length; i += 3) errors.push(diagnosticOf(src, repairDiag(toks, _rm[i]!, _rm[i + 1]!, _rm[i + 2]!)));
  _rwork = [_rsteps, _rm[${RM_ATT}]!, _rm[${RM_AMAX}]!];
  const all = lexd.length === 0 ? errors : [...lexd, ...errors].sort((a, b) => a.offset - b.offset);
  return strict === undefined ? { root: rec, errors: all } : { root: rec, errors: all, strict };
}
/** The lexer diagnostics of src lexed totally as toks: its unterminated tokens and identifiers with an invalid escape (lexDiags). */
function lexDiagnostics(src: string, toks: Tok[]): Diagnostic[] {
  const u = lexDiags(src, toks), out: Diagnostic[] = [];
  for (let i = 0; i + 3 < u.length; i += 4) out.push(diagnosticOf(src, { kind: u[i + 3]!, off: u[i]!, end: u[i + 1]!, relOff: -1, relEnd: -1, arg: u[i + 2]! }));
  return out;
}
/** A total document's alignment after an edit: tokens before and after, tokens relexed, top-level entries reused, and with validate whether the tokens equal a fresh total lex's. */
export type TotalAlign = { oldN: number; newN: number; relexed: number; reused: number; streamEq?: boolean };
// A token of no kind and no literal: a character no token begins with (a total lex's own token).
function hasUnknownTok(ts: Tok[]): boolean { for (const t of ts) if (t.kid === 0 && t.lid === 0) return true; return false; }
/**
 * createTotalDoc: an incremental document of any text, lexed totally (tokenizeTotal) and parsed
 * totally (parseTotal, with cstBuilder). Created from or edited into any text, its tokens and
 * lexer diagnostics are a fresh total lex's, and its tree (root), diagnostics (errors) and strict
 * error (strict) are parseTotal's of its text. An edit relexes a window (relex-family.ts, its total
 * relex) and parses the document's own tokens: where the text before and after the edit parses
 * strictly, it reuses the top-level entries the edit cannot affect as createDoc does; otherwise it
 * parses them totally. A total lex stops only at an invalid escape in a template: the document then
 * holds no tokens and no tree, that error (lexError), and the next edit relexes the whole text.
 * validate: align() also reports whether the tokens equal a fresh total lex's.
 */
export function createTotalDoc(src: string, opts?: { validate?: boolean }): { text(): string; tokens(): Token[]; lexDiagnostics(): Diagnostic[]; lexError(): { off: number; message: string } | null; root(): Cst | null; errors(): Diagnostic[]; strict(): Diagnostic | undefined; align(): TotalAlign | null; edit(edits: Edit[]): void } {
  const validate = opts?.validate === true;
  let text = src;
  let [meta, err] = scanMetaTotal(src);
  if (err !== null) meta = [];
  let align: TotalAlign | null = null;
  // The tree and its diagnostics; soft: the text's total lex found an error it continued past;${ir.reuse ? `
  // strictTree: the tree is the strict parse's (no diagnostic), so the next edit may reuse it.` : ''}
  let tree: { root: Cst | null; errors: Diagnostic[]; strict?: Diagnostic } = { root: null, errors: [] };
  let soft = false${ir.reuse ? ', strictTree = false' : ''};
  let strictOfSoft: { d: Diagnostic } | null = null;${ir.reuse ? `
  let entries: EntryMeta[] = [];
  let entryHs: Cst[] = [];` : ''}
  // Parse the document's tokens after the text oldText (oldToks) changed into text: the entries reused.
  const reparse = (${ir.reuse ? 'oldText: string | null, oldToks: AlignMeta[]' : ''}): number => { _enter(); try {${ir.reuse ? `
    const reusable = strictTree;
    strictTree = false;` : ''}
    strictOfSoft = null;
    soft = false;
    if (err !== null) {
      // parseTotal's: no root, and parse()'s error (the strict lex's)
      const e = lexAll(text)[1] ?? err;
      tree = { root: null, errors: [{ offset: e.off, end: Math.max(e.off, e.end), message: lexError(text, e).message }] };
      return 0;
    }
    const ts = toksFromMeta(text, meta);
    const lexd = lexDiagnostics(text, ts);
    soft = lexd.length > 0 || hasUnknownTok(ts);${ir.reuse ? `
    if (reusable && !soft && oldText !== null${ir.reuse.kind === 'B' ? ' && entries.length > 0' : ''}) {
      ${tsTake(['oldN', 'newN', 'prefix', 'suffix'], 'computeAlignCore', 'oldText, oldToks, text, meta')}
      const got = tryReuseW(cstBuilder, cstBuilder.shift!, entryHs, entries, text, meta, text.length - oldText.length, oldN, newN, prefix, suffix);
      if (got) { tree = { root: got.root, errors: [] }; entries = got.entries; entryHs = got.entryHs; strictTree = true; return got.reused; }
    }` : ''}
    tree = parseTotalToks(text, ts, soft, lexd, cstBuilder);${ir.reuse ? `
    strictTree = !soft && tree.strict === undefined;
    entries = strictTree ? _entries.slice() : [];
    entryHs = strictTree ? _entryHs.slice() as Cst[] : [];` : ''}
    return 0;
    } finally { _busy = false; }
  };
  reparse(${ir.reuse ? 'null, []' : ''});
  return {
    text(): string { return text; },
    tokens(): Token[] { return toksFromMeta(text, meta).map((t) => ({ kind: tok_kind(t), text: tok_text(text, t), off: t.off, end: t.end, nl: t.nl, kid: t.kid, lid: t.lid${ir.indent ? ', fl: t.fl' : ''} })); },
    lexDiagnostics(): Diagnostic[] { return lexDiagnostics(text, toksFromMeta(text, meta)); },
    lexError(): { off: number; message: string } | null { return err === null ? null : { off: err.off, message: lexError(text, err).message }; },
    root(): Cst | null { return tree.root; },
    errors(): Diagnostic[] { return tree.errors; },
    // a soft text's strict error needs a strict lex: computed when asked
    strict(): Diagnostic | undefined {
      if (!soft) return tree.strict;
      if (strictOfSoft === null) { _enter(); try { _src = text; strictOfSoft = { d: strictOf(text, cstBuilder) }; } finally { _busy = false; } }
      return strictOfSoft.d;
    },
    align(): TotalAlign | null { return align; },
    edit(edits: Edit[]): void {
      if (_busy) _enter();
      const oldText = text, oldToks = meta;
      // a malformed edit throws (editRange) before any state is assigned
      const [nextText, nextMeta, nextRelexed, nextErr] = ${shared.relexEditsTotal(ir, 'oldText', 'oldToks', 'edits')};
      // the error a total lex stops at: no tokens (the text and tokens the relex returns are unspecified)
      text = nextErr === null ? nextText : applyEdits(oldText, edits);
      meta = nextErr === null ? nextMeta : [];
      err = nextErr;
      const relexed = nextErr === null ? nextRelexed : 0;
      const reused = reparse(${ir.reuse ? 'oldText, oldToks' : ''});
      align = { oldN: oldToks.length, newN: meta.length, relexed, reused };
      if (validate) align.streamEq = err !== null ? scanMetaTotal(text)[1] !== null : checkStreamEqTotal(text, meta);
    },
  };
}
`;
}

function emitRunner(): string {
    return `// CLI runner (harness only): stdin → CST JSON. Appended to the parser library by the gate;
// NOT part of the emitted parser. The import is hoisted, so it may follow the library code.
import { readFileSync } from 'node:fs';
const _raw = readFileSync(0, 'utf8');
const _editFast = process.argv.includes('edit-session-fast');
const _cstJSON = (n: Cst) => JSON.stringify(n);
if (_editFast || process.argv.includes('edit-session')) {
  const { init, batches } = JSON.parse(_raw) as { init: string; batches: [number, number, string][][] };
  const doc = createDoc(init, { validate: !_editFast });
  for (const batch of batches) doc.edit(batch.map(([start, end, text]) => ({ start, end, text })));
  const a = doc.align();
  if (a) process.stderr.write(JSON.stringify(a) + '\\n');
  const root = doc.root();
  if (root === null) { process.stderr.write('parse error\\n'); process.exit(1); }
  process.stdout.write(_cstJSON(root));
} else if (process.argv.includes('tok-spans')) {
  // Parse-consumption spans via a builder reading the parser cursor (pos): a node begins at its
  // first child (a punctuation leaf too), an empty one at the cursor.
  type _Span = { name: string; s: number; e: number; kids: _Span[] };
  const _root = parseWith<_Span>(_raw, {
    leaf: (tokenType) => ({ name: tokenType, s: pos, e: pos + 1, kids: [] }),
    node: (rule, children) => ({ name: rule, s: children.length > 0 ? children[0]!.s : pos, e: pos, kids: children }),
  });
  if (_root === null) { process.stderr.write('parse error\\n'); process.exit(1); }
  for (const k of _root.kids) process.stdout.write(k.name + '\\t' + k.s + '\\t' + k.e + '\\n');
  process.stdout.write('total\\t0\\t' + pos + '\\n');
} else {
  const _root = parse(_raw);
  if (_root === null) { process.stderr.write('parse error\\n'); process.exit(1); }
  process.stdout.write(_cstJSON(_root));
}
`;
}

/** Emit TS parser; optional shape appends AST types + specialized parseAst. Without shape, byte-identical to tsTarget.emitParser(grammar). */
export function emitTs(grammar: Grammar, opts?: { shape?: ShapeSpec }): string {
  const ir = portableIR(grammar, FACTS);
  const ids = buildLexIdPlan(ir);
  const base = emitTsLibrary(ir, ids, tsTarget.shared);
  if (!opts?.shape) return dropUnreferenced(base);
  return dropUnreferenced(base + emitShapeAstAddon(ir, validateShapeOrThrow(grammar, opts.shape), ids));
}

// ── A shape-building parser's runtime (emit option `shape`, src/shape/shape-plan.ts) ──
// The child stack's slots also carry a TAG (_tg: the grammar node that left the slot, set by the
// step after it; -1 on anything else; -2 - m: an iteration marker) and, for a node, its ENGINE ARM
// (_ar). The engine methods the construct plans read (shape-plan.ts EXTERNS) read them; finS /
// finPS are finR / finP with the arm's construct plan in place of the builder's node. The values
// are the evaluator's (src/shape/shape2-eval.ts ShapeValue); a MISSING value (an arm the shape leaves
// out, or one the plan cannot build yet) fails only where it is read (`_need`).

// _keep's copy of a slot's variant and synthesized attributes.
const synKept = (plan: ShapePlan): number[] => plan.syn.flatMap((a, k) => (a.slotRead ? [k] : []));
const shapeKeepTs = (plan: ShapePlan): string => ` _h1[b] = _h1[c]; _tb[b] = _tb[c];${synKept(plan).map((k) => ` _sy[${k}]![b] = _sy[${k}]![c];`).join('')}`;
// finS / finPS: the value of the re-parsed attribute a slot was built under (one attribute: stored
// for every slot, read only off a spine rule's left).
const buStoreTs = (plan: ShapePlan): string => {
  const ks = [...new Set(plan.restarts.map((x) => x.k))];
  return ks.length === 0 ? '' : ks.length === 1 ? ` _bu[b] = _iv[${ks[0]}];` : ' { const k = _BK[id]!; if (k >= 0) _bu[b] = _iv[k]; }';
};
function shapeRuntimeTs(plan: ShapePlan): string {
  const K = plan.nodeKeys;
  // The value of arm id over slots b.._n (a variant arm's second variant in _alt), after its
  // synthesized attributes (_ys): printed in finS and finPS themselves (a call less per node).
  const construct = `  let v: any;${plan.syn.some((a) => a.fns.some((f) => f !== null)) ? `
  const sf = _SYF[id]!;
  if (sf !== null) sf(b, off, end);` : ''}
  _alt = undefined; _tbit = false;
  try { v = _C[id]!(b, off, end); } catch (e) { if (!(e instanceof _Missing)) throw e; v = e; }
  if (v instanceof _Missing) _alt = v;
  if (_built !== null) {
    let w = _VB[id]! >= 0 && _VD[id] ? _alt : v;
    const t = _WR[id]!;
    if (t !== null && _WD[id] && _tbit && !(w instanceof _Missing)) { try { w = t(w, off, end); } catch (e) { if (!(e instanceof _Missing)) throw e; w = e; } }
    _built(id, off, end, w instanceof _Missing ? new ShapeMissing(w.where, w.why) : w);
  }
`;
  return `export type ShapeNode = { [key: string]: ShapeValue };
export type ShapeValue = ShapeNode | ShapeValue[] | string | number | boolean | null | { record: Record<string, ShapeValue> };
/** A read of what the shape cannot give: an arm it leaves out ('unmapped') or one this parser's
 *  plan does not build yet ('unsupported'). */
export class ShapeMissing extends Error {
  where: string; why: string;
  constructor(where: string, why: string) { super(\`shape: \${why} arm \${where}\`); this.where = where; this.why = why; }
}
class _Missing { where: string; why: string; constructor(where: string, why: string) { this.where = where; this.why = why; } }
function _missing(where: string, why: string): any { return new _Missing(where, why); }
// A child read that is missing makes the reading arm's value missing too (finS catches it): only the
// root's read, parse(), throws, as the evaluator throws when a unit's evaluation reads one.
function _need(v: any): any { if (v instanceof _Missing) throw v; return v; }
let _nv: any;
function _throwM(v: any): never { throw v; }
// Inherited context attributes (an rd rule's: Step.inh sets them around its calls), their values
// now; _ipush sets one and returns what it was, _ipop restores it and passes the call's result on.
const _IV0: any[] = ${J(plan.inh.map((a) => a.dflt))};
let _iv: any[] = _IV0.slice();
function _ipush(k: number, v: any): any { const o = _iv[k]; _iv[k] = v; return o; }
function _ipop(k: number, o: any, r: boolean): boolean { _iv[k] = o; return r; }
function inhVar(k: number): any { return _need(_iv[k]); }
// One iteration of a threaded repetition: the state after it (over its slots, past the marker).
function _iterT(mt: number, f: () => boolean, next: (lo: number, hi: number) => any, k: number): boolean {
  const c = _n;
  if (!_iter(mt, f)) return false;
  try { _iv[k] = next(c + 1, _n); } catch (e) { if (!(e instanceof _Missing)) throw e; _iv[k] = e; }
  return true;
}
// Variants (shape-plan.ts): a variant arm's value under its attribute = true, beside the false one;
// per arm, the variant bit (-1: none) and whether the attribute's default is true.
let _alt: any = undefined;
let _h1: any[] = [];
const _VB: number[] = ${J(plan.variantBit)};
const _VD: boolean[] = ${J(plan.variantDefault)};
function altVal(x: any): void { _alt = x; }
function slotValV(i: number, m: number): any { const j = _VB[_ar[i]!]!; return j >= 0 && ((m >> j) & 1) !== 0 ? _h1[i] : _hs[i]; }
// Re-parse on demand (shape-plan.ts Restart): per arm the spine attribute its rule re-parses under
// (-1: none), per slot the value it was built under (_bu), per such rule its spine arms. _rsRun
// parses the left operand at b again from the invocation's mark p0 under v, up to the token at
// stop (_stop: the led loop breaks there). The counts: re-parses, and invocations with more than
// one (the bound: one per invocation in a valid program; the gates assert none above it).
const _BK: number[] = ${J(plan.arms.map((a) => plan.restarts.find((x) => x.rule === a.rule)?.k ?? -1))};
let _bu: any[] = [];
${plan.restarts.map((x) => `const _SPN_${x.rule}: boolean[] = ${J(plan.arms.map((a) => x.spine[a.id] === true))};`).join('\n')}
let _stop = -1, _rsCount = 0, _rsOver = 0;
export function shapeRestarts(): { restarts: number; overBound: number } { return { restarts: _rsCount, overBound: _rsOver }; }
function _rsRun(k: number, v: any, p0: number, b: number, stop: number, minBp: number, f: (m: number) => boolean): void {
  _n = b; back(p0);
  const o = _iv[k], s = _stop;
  _iv[k] = v; _stop = stop;
  const ok = f(minBp);
  _iv[k] = o; _stop = s;
  if (!ok || pos !== stop || _n !== b + 1) throw new Error('shape: the re-parse of a left operand (' + p0 + '..' + stop + ') did not end at the token of its reader');
  _rsCount++;
}
// Reader-applied tops (shape-plan.ts topForm): per arm the function building its top layer's node
// over its value (null: none) and whether the attribute's default is true; per slot the arm's
// condition under the attribute = true (_tb, set by topBit). A reader giving true reads the slot
// through the layer when its bit is set (slotValT, printed in place).
const _WR: (((x: any, off: number, end: number) => any) | null)[] = [${plan.tops.map((t) => t ?? 'null').join(', ')}];
const _WD: boolean[] = ${J(plan.topDefault)};
let _tbit = false;
let _tb: boolean[] = [];
function topBit(c: boolean): void { _tbit = c; }
function _topR(i: number, x: any): any {
  if (x instanceof _Missing) return x;
  try { return _WR[_ar[i]!]!(x, _sp[i * _SW]!, _sp[i * _SW + 1]!); } catch (e) { if (!(e instanceof _Missing)) throw e; return e; }
}
// Synthesized attributes: computed only by an arm with an equation, before its value (_SYF: per
// arm the function setting its own, _ys, read as selfSyn; an arm without one reads its default as a
// constant), and kept per slot (_sy) only for an attribute some arm reads off a child (slotSyn: the
// default when the child's arm has no equation, _SYE).
const _SYD: any[] = ${J(plan.syn.map((a) => a.dflt ?? null))};
const _ys: any[] = _SYD.slice();
const _sy: any[][] = _SYD.map(() => []);
const _SYE: boolean[][] = ${J(plan.syn.map((a) => a.fns.map((f) => f !== null)))};
function _syn1(f: (b: number, off: number, end: number) => any, b: number, off: number, end: number): any {
  try { return f(b, off, end); } catch (e) { if (!(e instanceof _Missing)) throw e; return e; }
}
${plan.arms.filter((x) => plan.syn.some((a) => a.fns[x.id] !== null)).map((x) => `function _syA${x.id}(b: number, off: number, end: number): void {${plan.syn.map((a, k) => (a.fns[x.id] ? ` _ys[${k}] = _syn1(${a.fns[x.id]}, b, off, end);` : '')).join('')} }`).join('\n')}
const _SYF: (((b: number, off: number, end: number) => void) | null)[] = [${plan.arms.map((x) => (plan.syn.some((a) => a.fns[x.id] !== null) ? `_syA${x.id}` : 'null')).join(', ')}];
function selfSyn(k: number): any { return _need(_ys[k]); }
function slotSyn(k: number, i: number): any { return _SYE[k]![_ar[i]!] ? _need(_sy[k]![i]) : _SYD[k]; }
function recGet(x: any, f: string): any { return x.record[f]; }
function vDropLast(x: any, c: boolean): any { return c && x.length > 0 ? x.slice(0, -1) : x; }
// A test seam: every value the construct plans build (losing candidates' too), with its engine
// arm (shapeArms[id]) and span; a missing one as its ShapeMissing.
let _built: ((id: number, off: number, end: number, v: any) => void) | null = null;
export function observeBuilt(f: ((id: number, off: number, end: number, v: any) => void) | null): void { _built = f; }
let _tg: number[] = [];
let _ar: number[] = [];
// The slot the step just left gets tag t.
function _tag(t: number): boolean { _tg[_n - 1] = t; return true; }
// The records of the arm being accepted (set at its accept site, read by its plans: slotRec).
${[...new Set(plan.recs.flat())].sort((a, b) => a - b).map((k) => `let _Q${k} = 0;`).join(' ')}
// One iteration of a marked body: when it matched, a zero-width marker (tag mt) goes before its
// slots (with the span and head of the first of them).
function _iter(mt: number, f: () => boolean): boolean {
  const c = _n;
  if (!f()) return false;
  _slot(null, 0, 0, 0, 0, 0, 0);
  for (let i = _n - 1; i > c; i--) { _hs[i] = _hs[i - 1]; _tg[i] = _tg[i - 1]; _ar[i] = _ar[i - 1]; _h1[i] = _h1[i - 1]; _tb[i] = _tb[i - 1];${synKept(plan).map((k) => ` _sy[${k}]![i] = _sy[${k}]![i - 1];`).join('')} }
  _sp.copyWithin((c + 1) * _SW, c * _SW, (_n - 1) * _SW);
  const s = c * _SW;
  if (_n - 1 > c) { _sp[s + 1] = _sp[s]!; } else { _sp[s] = 0; _sp[s + 1] = 0; _sp[s + 2] = pos; _sp[s + 3] = 0; _sp[s + 4] = 0; }
  _sp[s + 5] = 0;
  _hs[c] = null; _tg[c] = mt; _ar[c] = -1; _tb[c] = false;
  return true;
}
const _AN: string[] = ${J(plan.arms.map((a) => a.arm))};
export const shapeArms: { rule: string; arm: string; key: string }[] = ${J(plan.arms.map((a) => ({ rule: a.rule, arm: a.arm, key: a.key })))};
const _C: ((b: number, off: number, end: number) => any)[] = [${plan.arms.map((a) => `construct${a.id}`).join(', ')}];
// finR / finP with engine arm id's construct plan: its value over slots b.._n replaces them.
function finS(id: number, b: number, save: number): void {
  let off: number, end: number, ho: number, he: number;
  if (_n > b) { const s = b * _SW; off = _sp[s]!; end = _sp[(_n - 1) * _SW + 1]!; ho = _sp[s + 3]!; he = _sp[s + 4]!; }
  else { off = save < toks.length ? toks[save]!.off : 0; end = off; ho = off; he = off; }
${construct}  _n = b;
  _slot(v, 1, off, end, save, ho, he);
  _ar[b] = id; _h1[b] = _alt; _tb[b] = _tbit;${buStoreTs(plan)}${synKept(plan).map((k) => ` if (_SYE[${k}]![id]) _sy[${k}]![b] = _ys[${k}];`).join('')}
}
function finPS(id: number, b: number): void {
  let off = 0, end = 0, ts = pos, ho = 0, he = 0;
  if (_n > b) { const s = b * _SW; off = _sp[s]!; end = _sp[(_n - 1) * _SW + 1]!; ts = _sp[s + 2]!; ho = _sp[s + 3]!; he = _sp[s + 4]!; }
${construct}  _n = b;
  _slot(v, 1, off, end, ts, ho, he);
  _ar[b] = id; _h1[b] = _alt; _tb[b] = _tbit;${buStoreTs(plan)}${synKept(plan).map((k) => ` if (_SYE[${k}]![id]) _sy[${k}]![b] = _ys[${k}];`).join('')}
}
// The engine methods of the construct plans (src/shape/shape-plan.ts EXTERNS).
function slotTag(i: number): number { return _tg[i]!; }
function slotOff(i: number): number { return _sp[i * _SW]!; }
function slotEnd(i: number): number { return _sp[i * _SW + 1]!; }
function slotVal(i: number): any { return _hs[i]; }
function slotArmName(i: number): any { return _AN[_ar[i]!]; }
function slotTop(): number { return _n; }
function slotFind(lo: number, hi: number, t0: number, t1: number): number { for (let i = lo; i < hi; i++) { const t = _tg[i]!; if (t >= t0 && t <= t1) return i; } return -1; }
function slotFindLast(lo: number, hi: number, t0: number, t1: number): number { for (let i = hi - 1; i >= lo; i--) { const t = _tg[i]!; if (t >= t0 && t <= t1) return i; } return -1; }
function slotAt(i: number, lo: number, hi: number, t0: number, t1: number): number { if (i < lo || i >= hi) return -1; const t = _tg[i]!; return t >= t0 && t <= t1 ? i : -1; }
function namedEnd(lo: number, hi: number): number { for (let i = hi - 1; i >= lo; i--) { const t = _tg[i]!; if (t >= 0 && (t & 1) === 0) return _sp[i * _SW + 1]!; } return -1; }
function srcText(a: number, b: number): string { return _src.slice(a, b); }
// The offsets of the tokens of the kinds cookIdentSpan cooks with a backslash in this source
// (escScan, per parse), ascending: almost always none.
let _esc: number[] = [];
// The tokens of the kinds ks that contain a backslash: each backslash of the source is looked up
// in the token table (sorted by offset); a token's other backslashes are skipped.
function escScan(src: string, ts: Tok[], ks: number[]): number[] {
  const out: number[] = [];
  if (ks.length === 0) return out;
  for (let p = src.indexOf('\\\\'); p >= 0;) {
    let lo = 0, hi = ts.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ts[m]!.end <= p) lo = m + 1; else hi = m; }
    if (lo < ts.length && ts[lo]!.off <= p) { if (ks.includes(ts[lo]!.kid)) out.push(ts[lo]!.off); p = src.indexOf('\\\\', ts[lo]!.end); } else p = src.indexOf('\\\\', p + 1);
  }
  return out;
}
const _isNode = (x: any): boolean => x !== null && typeof x === 'object' && !Array.isArray(x) && ${J(K.kind)} in x;
function valStart(x: any, dflt: number): number { return _isNode(x) ? x[${J(K.start)}] : Array.isArray(x) && _isNode(x[0]) && _isNode(x[x.length - 1]) ? x[0][${J(K.start)}] : dflt; }
function valEnd(x: any, dflt: number): number { return _isNode(x) ? x[${J(K.end)}] : Array.isArray(x) && _isNode(x[0]) && _isNode(x[x.length - 1]) ? x[x.length - 1][${J(K.end)}] : dflt; }
// The cooking functions: src/shape/shape-cook.ts, the evaluator's own definitions.
type CookFn = string; type Scalar = string | number | boolean | null;
${cookTable.toString()}
const _COOK = cookTable();
${plan.cooks.map((c) => `const cook_${c} = _COOK[${J(c)}]!;`).join('\n')}
// The builder under the construct plans: every leaf is a slot (its span is what a plan reads); an
// interpolated template's node is the one the engine still builds with it (S1: not built).
const _shapeBuilder: Builder<any> = { leaf: () => 0, node: (rule) => _missing(rule, 'unsupported') };
`;
}
