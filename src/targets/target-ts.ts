// The TypeScript Target for parser-ir. Renders the language-agnostic ParserIR into a
// self-contained TS parser: a char-class/string/comment lexer, a backtracking recursive-
// descent core, a Pratt expression engine (prefix + binary precedence + mixfix call/member/
// index LEDs), and a CST→JSON printer over stdin. It is the reference rendering — its CST
// is checked byte-for-byte against the interpreter (createParser), so a divergence in the
// portable logic surfaces here before Go/Rust are compiled.
import { INDENT_ERRORS, INDENT_LEX_FN, IND_FROM, IND_TAIL, TOK_COMMENT, TOK_FLOW, hardLexTest } from '../ir/indent-family.ts';
import { beforeTest, emitCursorFamily, slashToks, slashTokTest } from '../ir/cursor-family.ts';
import { emitTrailFamily } from '../ir/trail-family.ts';
import { hasMend } from '../ir/mend-family.ts';
import { E_CUT } from '../ir/reject-family.ts';
import { allOf, lexReadsGoal, rowIdOf, tplSite, beats, bestMark, type Cand, type CandList, type NudCand, type NudState, type ParserIR, type RdRule, type RuleIR, type PrattRule, type Step, type LexTok, type NewlineCfg, type Guard, type LexFirstBytes, type LexIdPlan, type MarkForm, hasEntrySites, hasSites, endsLoops, slashReaders, SPAN_ROW_W, SITE_WORD_SHIFT, ENTRY_GID, DEPTH_QUANT, DEPTH_ROW_MASK, DEPTH_ROW_SHIFT, DEPTH_STICKY, type ShapeInhVal, type AssignTargetsIR } from '../ir/parser-ir.ts';
import { guardTests, MK_OPS, mkOpsOf, elementReadsEq, elementInnerName, innerInArm, elementTagAt, elementInertAt, EL_INERT, EL_NAME_AT, EL_ROOT_FRAME, EL_ROOT_RAW, EL_ROOT_STEP, tplCookedUsed, tplCookedHoles, hasFollowSteps, hasNudCuts, hasSharedStart, hasBoundedArms, hasBracketCells, hasSlashSkips, pickShell, prattTail, hasRebind, demandTwinCond, demandLids, DEFER_SHIFT, blockBody, elementBraceSteps, elementSkipsText, portableIR, buildLexDispatchPlan, lexTokFirstBytes, punctFirstBytes, buildLexIdPlan, buildLidPrefilter, lidOf, lidDeltaTable, ctxWordLids, ctxWordBits, ctxWord, kidOf, lidFlagTable, VALUE_FN, ESC_NOTE, tokenSetBits, prattOpTables, prefixCapTest, OP_ROW, prattOpRow, prattForms, binaryForms, stepExpr, stepStmts, ruleShell, prattShell, compLeadLids, buildArenaIdPlan, withReservedRules, type PortableFacts, type StepLowering, type RuleLowering, type DispatchLowering, type PrattLowering, type CommitLowering, looksFlat, looksOne, looksWanted } from '../ir/parser-ir.ts';
import { repairAtToken, type RecRows, entryIterOne, RM_DIAGS, hasTagRepairs, RM_ATT, RM_AMAX, RM_FAIL, RM_PROBE, RM_SP, nativeCases, shorterDispatch } from '../ir/recovery-family.ts';
import type { EmitOptions } from './target.ts';
import type { Grammar } from '../grammar/types.ts';
import { defineParserTarget, type SharedAlgorithms } from './define-parser-target.ts';
import { callsAskOff, callsOnly, hitTells, cfmCells, emitCandMemoFamily, hasFailMemo, keepsReach } from '../ir/candmemo-family.ts';
import { emitPlaceFamily, placePairs } from '../ir/place-family.ts';
import { inKey } from '../ir/kept.ts';
import { type CallTo, keptCall, keptCalls, keepsCallsAs, type KeptCalls } from '../ir/kept-calls.ts';
import { emitPickFamily, deepQuant, pickCells, pickEpochEnd } from '../ir/pick-family.ts';
import { ATOM, COMPARISON, findAnyName, isNum, isOpt, isRec, isRecList, isValList, isValTy, recName, type BinOp, type Lowering, type R, type Ty } from '../ir/algo-ir.ts';
import type { ShapePlan } from '../shape/shape-plan.ts';
import type { Checks } from '../shape/checks.ts';
import { cookTable } from '../shape/shape-cook.ts';
import { type TextUnits, unitLen } from '../grammar/text-units.ts';
import { dropUnreferenced } from './js-unreferenced.ts';
import { withFresh } from './ts-state.ts';

const relexCuts = (ir: ParserIR): boolean => tsTarget.shared.relexCuts(ir);

const J = (v: unknown) => JSON.stringify(v);
// The grammar's goals (ParserIR.goals; docs/GRAMMAR.md "Goals"): the Goal type and the goal word each names
// (_gw: the context word begins as its goalCtx bits), printed only for a grammar that declares goals (every
// other emission is unchanged).
function goalsTs(ir: ParserIR): string {
  const gs = ir.goals!;
  return `/** A goal the grammar declares: the context a parse begins in. No goal: the grammar's entry reading. */
export type Goal = ${gs.map((g) => J(g.name)).join(' | ')};
let _gw = 0;   // the running parse's goal word (parser-ir.ts ParserIR.goals)
function _goalWord(goal: Goal | undefined): number {
  switch (goal) { case undefined: return 0;${gs.map((g) => ` case ${J(g.name)}: return ${g.word};`).join('')} default: throw new Error(\`unknown goal '\${String(goal)}' (the grammar's goals: ${gs.map((g) => g.name).join(', ')})\`); }
}`;
}
const goalOptTs = (ir: ParserIR): string => (ir.goals ? ', opts?: { goal?: Goal }' : '');
// The entries a parse can begin at beside the grammar's (ParserIR.entries): `parse` and `parseWith` take one, and hold it in
// _entry while they run; every other parse of the module (a document's, total parsing's) begins at the grammar's entry.
const parseOptTs = (ir: ParserIR): string => (ir.entries ? `, opts?: { ${ir.goals ? 'goal?: Goal; ' : ''}entry?: Entry }` : goalOptTs(ir));
const parseCheckTs = (ir: ParserIR, fn: string): string => (ir.entries ? checkOptsTs(fn, [...goalNameTs(ir), 'entry']) : goalCheckTs(ir, fn));
const entrySetTs = (ir: ParserIR): string => (ir.entries ? '  _entry = _entryOf(opts?.entry);\n' : '');
const rootTs = (ir: ParserIR): string => (ir.entries ? 'parseRootW()' : `parse${ir.entry}W()`);
function entriesTs(ir: ParserIR): string {
  const names = [ir.entry, ...ir.entries!];
  return `
/** A rule parse and parseWith can begin at: the text is then one such rule. None named: ${ir.entry}, the grammar's entry. */
export type Entry = ${names.map((n) => J(n)).join(' | ')};
let _entry: Entry | undefined;   // the running parse's
function _entryOf(entry: Entry | undefined): Entry | undefined {
  if (entry !== undefined && ![${names.map((n) => J(n)).join(', ')}].includes(entry)) throw new Error(\`unknown entry '\${String(entry)}' (this parser's entries: ${names.join(', ')})\`);
  return entry;
}
function parseRootW(): boolean {
  switch (_entry) {
${ir.entries!.map((e) => `    case ${J(e)}: return parse${e}W();`).join('\n')}
    default: return parse${ir.entry}W();
  }
}
`;
}
// An entry's options, read by name: another name, or no object at all, is an error (types do not hold a caller in JavaScript).
const checkOptsTs = (fn: string, known: readonly string[]): string => `  if (opts) _opts('${fn}', opts, [${known.map((k) => `'${k}'`).join(', ')}]);\n`;
const goalCheckTs = (ir: ParserIR, fn: string): string => (ir.goals ? checkOptsTs(fn, ['goal']) : '');
const goalNameTs = (ir: ParserIR): string[] => (ir.goals ? ['goal'] : []);
const OPTS_TS = `function _opts(fn: string, opts: object, known: string[]): void {
  if (typeof opts !== 'object') throw new TypeError(\`\${fn}: the options are an object (known: \${known.join(', ')})\`);
  for (const k of Object.keys(opts)) if (!known.includes(k)) throw new TypeError(\`\${fn}: unknown option '\${k}' (known: \${known.join(', ')})\`);
}`;
const goalArgTs = (ir: ParserIR, goal: string): string => (ir.goals ? goal : '');
// TS strings are indexed by UTF-16 code unit: every offset and length printed here is in those units.
const UNITS: TextUnits = 'utf16';
const tlen = (text: string): number => unitLen(text, UNITS);

// How this target holds tokens: every read of one that the printed code makes is spelled here. A token VALUE is what
// peek() gives (or T.at, by index); `i` is the index it stands at. T reads the parse's list (`toks`), or the list named
// last; TL the list a lexer is making, whose last token stands at n() - 1.
const T = {
  // No token is 0: no kind, no literal, member of no set. A test for one of these needs no test for a token before it.
  none: (t: string): string => `${isTok(t)} === 0`,
  some: (t: string): string => `${isTok(t)} !== 0`,
  kid: (t: string): string => `(${isTok(t)} >> 3 & ${KID_MAX})`,
  lid: (t: string): string => `(${isTok(t)} >>> 14)`,
  nl: (t: string): string => `((${isTok(t)} & 1) !== 0)`,
  fl: (t: string): string => `(${isTok(t)} & ${TOK_COMMENT | TOK_FLOW})`,
  off: (_t: string, i: string): string => tokCell(i, 0),
  end: (_t: string, i: string): string => tokCell(i, 1),
  // The tokens the parse reads (a re-bind's capped operand reads fewer than the list holds); of a named list, its own.
  n: (list?: string): string => (list === undefined ? '_te' : `${list}.n`),
  at: (i: string, list?: string): string => tokCell(i, 2, list),
  of: (i: string, f: TokField, list?: string): string => (f === 'off' ? tokCell(i, 0, list) : f === 'end' ? tokCell(i, 1, list) : T[f](tokCell(i, 2, list))),
};
// The same in the lexer, whose list (its own `toks`, not the parse's) grows.
const TL = {
  n: (): string => 'toks.n',
  of: (i: string, f: TokField): string => T.of(i, f, 'toks'),
  last: (k: number, f: TokField): string => T.of(`toks.n - ${k}`, f, 'toks'),
  // the last token, as an algorithm's `tok` argument (Lowering.splitToks)
  top: (): string => [0, 1, 2].map((f) => tokCell('toks.n - 1', f, 'toks')).join(', '),
  push: (): string => `tok_push(toks, off, end, (pendingNl ? ${TOK_BIT | 1} : ${TOK_BIT}) | kid << 3 | lid << 14)`,
};
// A token's word in an algorithm's code, which types its tokens itself (algo-ir).
const tokW = (w: string): string => (TOK_VERIFY && !/ as Tok\)$/.test(w) ? `(${w} as Tok)` : w);
type TokField = 'off' | 'end' | 'kid' | 'lid' | 'nl' | 'fl';
// Token i's int f in the parse's array (_tk), or in a named list's. WHOLE: the parse's too, by a reader that looks behind a capped operand's
// end on purpose (the token an offset is at, the slash tokens of the text).
const WHOLE = '*';
function tokCell(i: string, f: number, list?: string): string {
  if (TOK_VERIFY) return ((c: string): string => (f === 2 ? `(${c} as Tok)` : c))(list === undefined ? `_tkAt(${i}, ${f})` : `_tkIn(${list === WHOLE ? 'toks' : list}, ${i}, ${f})`);
  if (list === WHOLE) list = undefined;
  const m = /^(.*?) ([+-]) (\d+)$/.exec(i), base = m === null ? i : m[1]!, at = (m === null ? 0 : 3 * Number(m[2]! + m[3]!)) + f;
  return `${list === undefined ? '_tk' : `${list}.a`}[${/^[\w.]+$/.test(base) ? base : `(${base})`} * 3${at === 0 ? '' : at > 0 ? ` + ${at}` : ` - ${-at}`}]`;
}
// Whether the emission checks each read of a token (`recovery: 'verify'`): past the list, or past a capped operand's end, the array has
// room or a token of before an edit, which no word tells from a token that is there.
let TOK_VERIFY = false;
// In the checked emission a token's word has a type of its own, and each read of one says so: an index, a tree handle or a function read as
// a token is an error of the type checker there. In every other emission `Tok` is a number and nothing is printed for it.
const isTok = (t: string): string => (TOK_VERIFY && !/ as Tok\)$/.test(t) ? `(${t} satisfies Tok)` : t);
// The token's word: nl (1), the indent lexer's flags (TOK_COMMENT, TOK_FLOW), the kind (10 bits), a bit every token has, the literal (18).
export const SMALL_TOKS = 1024;   // the tokens the array has room for that is kept between plain parses (12 KB)
const KID_MAX = 1023, LID_MAX = 0x3ffff, TOK_BIT = 8192;
// (the end of the token table)

// A longest-match candidate's Guard (parser-ir.ts guardTests) over the buffered token t. Guard.pairs in place:
// as a pairIn helper (Rust's spelling) the V8 block count rose (typescript.d.ts +0.21%, checker.ts +0.06%:
// each test one more function entry).
const guardCond = (g: Guard, t: string, keyed: boolean): string[] => guardTests(g, keyed, {
  inSet: (set) => `inSet(${set}, ${t})`, second: (set) => `secondIn(${set})`, nth: (n, set) => `nthIn(${n}, ${set})`, ctxWords: () => `inCtxWords(${t})`,
});
// `if (<conds>) <body>` as one statement (just the body when there is no condition).
const ifTs = (conds: string[], body: string) => (conds.length ? `  if (${conds.join(' && ')}) ${body}` : `  ${body}`);
// A candidate list's Dispatch over the buffered token t: arm(i, keyed) is candidate i's statement.
// nilable: t may be 0 (no token left), which no key matches.
const dispatchTsL = (t: string): DispatchLowering => ({
  sw: (by, cases) => `  switch ${T[by](t)} {\n${cases.map((c) => `  case ${c.key}:\n${c.arms.join('\n')}\n  break;`).join('\n')}\n  }`,
  nil: (sw) => sw,
});
// A Commit's switch (parser-ir.ts commitWalk) over the buffered token t.
const commitSwTs = (t: string): CommitLowering => ({
  sw: (by, cases, dflt) => `  switch ${T[by](t)} {\n${cases.map((c) => `  ${c.keys.map((k) => `case ${k}:`).join('')}${c.stmt ? `\n${c.stmt}` : ''}${c.ends ? '' : '\n  break;'}`).join('\n')}${dflt ? `\n  default:\n${dflt}` : ''}\n  }`,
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
// How a longest match's frames name the best's end (parser-ir.ts beats). A candidate that may read a slash
// (Cand.slash): its mark taken at its start (_cmk), its comparison settles it first (_bt / _btr: trail.algo.ts won)
// and its end undoes it unless taken (_bk: ended).
const BEST_TS = { best: 'bestPos', eq: '===' };
const beatsTs = (c: Cand) => (!c.slash ? beats(c, 'pos', BEST_TS) : c.ties ? `_btr(bestPos, pos === bestPos && ${c.i} < bi)` : '_bt(bestPos)');
const markTs = (c: Cand) => (c.slash ? '_cmk()' : '_n'), backTs = (c: Cand) => (c.slash ? '_bk' : 'back');
// Whether the grammar's errors name their exact place (ParserIR.guards): a candidate that wins gave nothing up, so its frame ends
// with unread, not back (cursor.algo.ts); a best that is dropped later is noted there (droppedTs).
let PLACE = false;
// The calls this parser keeps (kept-calls.ts), null: none. An id per call text, even where the call leaves a node: a call's key is its id
// above the six bits of a binding power (OP_ROW.bpMask), and callRun has a case per id.
let KEPT_TS: (KeptCalls & { runs: string[] }) | null = null;
const wentTs = (went: boolean, sp: string) => (went && KEPT_TS ? `wentBack(${sp}); ` : '');
// (the way back after an attempt: counted by what may have read a counted call)
const readTs = (went: boolean, sp: string) => `${went && KEPT_TS ? 'again' : 'unread'}(${sp});`;   // (where nothing was given up)
const goneTs = (went: boolean, sp: string) => `${went && KEPT_TS ? 'gone' : 'back'}(${sp});`;
const leaveTs = (went: boolean, by: string, sp: string) => (by === 'back' ? goneTs(went, sp) : `${wentTs(went, sp)}${by}(${sp});`);
const droppedTs = () => (PLACE ? ' if (bestPos > far) far = bestPos;' : '');
const biTs = (l: CandList) => (l.ties ? ', bi = -1' : '');
// How a step is printed: 'w' builds through the builder (onto the engine's child stack, see
// engineRuntime), 'r' only recognizes (ParserIR.forms: advances, builds nothing).
// 's': the RECORDING form of a rule that can make a row (reuse sites, Forms.siteRules): the building
// form but for the site calls, the calls of rules and shared steps that have a recording form, and the
// row table's length `_tn`, which each frame that undoes keeps in a local and puts back (a rule's
// frame `tn`; a branch, a commit, a full-mark body, a longest suffix `tm`). A document's parse runs
// it; the 'w' form and the engine's slots have no trace of sites.
type Mode = 'w' | 'r' | 's';
// ── The two frames of a construct that may have to undo what it tried ──
// Every one is printed by one of these, so what a frame costs in the output is decided here. The
// checkpoint (position; when building, the child stack's height; when recording, the row table's length, which an operator rule that
// refuses an operand leaves to its caller: parser-ir.ts cleanRules) and the undo back to it.
const ckptTs = (m: Mode) => `const sp = pos;${m !== 'r' ? ' const bk = _n;' : ''}${m === 's' ? ' const tm = _tn;' : ''}`;
const undoTs = (m: Mode) => `back(sp);${m !== 'r' ? ' _n = bk;' : ''}${m === 's' ? ' _tn = tm;' : ''}`;
// BRANCH frame: one branch of an ordered choice (`alt`): it returns true from the choice when the
// branch matched, and undoes it when it did not.
const branchTs = (cond: string, m: Mode, went = false) => `{ ${ckptTs(m)} if (${cond}) return true; ${wentTs(went && m !== 's', 'sp')}${undoTs(m)} }`;
// CANDIDATE frame: one candidate of a longest-match list tried from `save`: when it matched and
// beats the best so far, `win` records it; either way the position goes back to `save` for the
// next candidate. Recognized, it has no children, and only its end can win. Building, its children
// go onto the child stack above the best so far (slot `c`); `win` finishes them into one slot
// there and `_keep(b, c)` moves it down to the list's slot `b`, over the best it beat; one that
// loses drops back to `c`.
// A failure-memo site (parser-ir.ts planFailMemo; the building form only): the attempt runs unless its
// failure here is kept (cfmIn: -1, the extent folded), and its outcome is offered to the memo (cfmEnd): in place
// where the frame has the start in a local, else a function of its own (memoFnTs). `km`: the demand log's length at the start.
// The memo's run-time part is printed where a site or a re-bind (which closes it under a cap) reads it.
let SLASH_TS = false;   // the grammar has slash forms (a demand log)
// The recording form of a descent rule reads the failure memo too: a text may have many cut raw bodies (SharedAlgorithms.hasCut),
// and an element that needs no close tag is tried again behind each, 2^n without it.
let REC_MEMO_TS = false;
const memoCondTs = (site: number | null, cond: string, start: string, end = 'cfmEnd') => (site === null ? cond : `ml >= 0 && ${end}(${site}, ${start}, ${SLASH_TS ? 'km' : '0'}, ml, ${cond})`);
const memoOpenTs = (site: number | null) => (site === null ? '' : ` const ${SLASH_TS ? 'km = _lg.length, ' : ''}ml = cfmIn(${site});`);
const memoFnTs = (ids: LexIdPlan, site: number, cond: string) => `${lift(ids, `const s = pos;${memoOpenTs(site)} return ${memoCondTs(site, cond, 's')};`)}()`;
// The recording form's, in place: a function of its own would take a number the default emission's functions have (test/portable-lists.ts).
const memoRecTs = (site: number, cond: string) => `((_ml = cfmIn(${site})) >= 0 && cfmEnd(${site}, pos, ${SLASH_TS ? '_lg.length' : '0'}, _ml, ${cond}))`;
const candTs = (c: Cand, m: Mode, win: string) => m === 'r'
  ? PLACE ? `{ if (${c.cond} && pos > bestPos) { bestPos = pos; ${readTs(c.went, 'save')} } else ${goneTs(c.went, 'save')} }` : `{ if (${c.cond} && pos > bestPos) bestPos = pos; ${goneTs(c.went, 'save')} }`
  : m === 's'
  ? `{ const c = ${markTs(c)}, tn = _tn;${memoOpenTs(c.site)} if (${memoCondTs(c.site, c.cond, 'save')} && ${beatsTs(c)}) { _rowsDown(t0, tn); ${win} ${PLACE ? 'unread(save); } else { _n = c; _tn = tn; back(save); }' : `} else { _n = c; _tn = tn; } ${backTs(c)}(save);`} }`
  : `{ const c = ${markTs(c)};${memoOpenTs(c.site)} if (${memoCondTs(c.site, c.cond, 'save')} && ${beatsTs(c)}) { ${win} ${PLACE ? `${readTs(c.went, 'save')} } else { _n = c; ${goneTs(c.went, 'save')} }` : `} else _n = c; ${leaveTs(c.went, backTs(c), 'save')}`} }`;

/** Emit kid/lid lookup tables into generated lexer source. */
function renderIdTablesTS(ids: LexIdPlan, wordLid = false): string {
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
${wordLid ? `// The literal id of a named token: a word's, never a sign's (free text spelled like one).\nfunction word_lid(lid: number): number { return lid < _LID_KW ? 0 : lid; }\n` : ''}function tok_kind(t: Tok): string { return KIND_STR[${T.kid('t')}]!; }
`;
}

// The literal id of a token whose text is `text`, given the literals its kind can be
// (shared.tokenLiterals): 0 when it can be none.
const lidCallTs = (lits: string[], text: string): string => (lits.length === 0 ? '0' : `lid_of(${text})`);
// The same for a token of kind t, by the literal-id rule (lex-family.ts signLiterals): a sign's id is not its own.
const tokLidTs = (shared: SharedAlgorithms, ir: ParserIR, t: LexTok, ids: LexIdPlan, text: string): string => {
  const lits = ids.lids.slice(1), call = lidCallTs(shared.tokenLiterals(ir, t, lits), text);
  return call !== '0' && shared.signLiterals(ir, t, lits).length ? `word_lid(${call})` : call;
};

// The parser's token lists. A token is three ints of one Int32Array: off, end and the word (KID_MAX, LID_MAX, TOK_BIT).
const tokListTs = (ir: ParserIR, ids: LexIdPlan): string => {
  // (with the place of an error, placeMark has a second kind for every kind, and a literal past the last)
  const over = (what: string, n: number, max: number): void => { if (n > max) throw new Error(`${ir.grammarName}: the generated TypeScript parser holds at most ${max} ${what}${PLACE ? ' in a grammar whose errors name their exact place' : ''}, and this grammar has ${n}`); };
  over('kinds of token', ids.kids.length - 1, PLACE ? KID_MAX >> 1 : KID_MAX);
  over('literals', ids.lids.length - 1, PLACE ? LID_MAX - 1 : LID_MAX);
  return `// n tokens, each three ints of a: off, end and its word: nl (1), ${ir.indent ? `comment (${TOK_COMMENT}), multi-line flow (${TOK_FLOW}), ` : ''}kid << 3, ${TOK_BIT}, lid << 14.
// t: its text's length, or 0.
type Toks = { a: Int32Array; n: number; t: number };
type Tok = number${TOK_VERIFY ? ' & { readonly tok: true }' : ''};   // a token's word, or 0: none
${ir.indent ? `const _ts = new Int32Array(0);
function toks_new(_t: number): Toks { return { a: new Int32Array(0), n: 0, t: 0 }; }` : `// The array a plain parse starts with (one at a time: _door); verdict lets a larger one go.
const _ts = new Int32Array(${3 * SMALL_TOKS});
let _ta: Int32Array | null = null;
function toks_new(t: number): Toks {
  const a = _ta ?? new Int32Array(t === 0 ? 0 : 3 * Math.min(${SMALL_TOKS}, (t >> 2) + 8));
  _ta = null;
  return { a, n: 0, t };
}`}
function toks_slice(l: Toks, a: number, b: number): Toks { return { a: l.a.slice(3 * a, 3 * b), n: b - a, t: 0 }; }
function toks_room(l: Toks, n: number): void { const a = l.a; l.a = new Int32Array(3 * n); l.a.set(a); }
// Room for the rest of the text at the density so far + 1/8: at most 64 times the old.
function tok_push(l: Toks, off: number, end: number, w: number): void {
  const n = l.n++, j = 3 * n;
  if (j >= l.a.length) toks_room(l, l.t > off ? Math.min(64 * n, n + 64 + Math.ceil(n * (l.t - off) / off * 1.125)) : 2 * n + 8);
  l.a[j] = off; l.a[j + 1] = end; l.a[j + 2] = w;
}
function tok_set(l: Toks, i: number, off: number, end: number, w: number): void { const a = l.a, j = 3 * i; a[j] = off; a[j + 1] = end; a[j + 2] = w; }${TOK_VERIFY ? `
function _tkIn(l: Toks, i: number, f: number): number { if (!(i >= 0 && i < l.n)) throw new Error('token ' + i + ' of a list of ' + l.n + ' read'); return l.a[i * 3 + f]!; }` : ''}`;
};

// toks_splice writes in place only where the array has room left. A full one it copies first, so toks_join can hand it the head of another
// list's array (a view, as long as its tokens) without a copy of its own.

// A list of tokens as the public Token objects (tokenize, tokenizeTotal, a total document's tokens()): new ones, the caller's.
const tokensOutTs = (ir: ParserIR): string => `function toks_out(l: Toks, src: string): Token[] {
  return Array.from({ length: l.n }, (_, i) => { const t = ${T.at('i', 'l')}, off = ${T.of('i', 'off', 'l')}, end = ${T.of('i', 'end', 'l')}; return { kind: tok_kind(t), text: src.slice(off, end), off, end, nl: ${T.nl('t')}, kid: ${T.kid('t')}, lid: ${T.lid('t')}${ir.indent ? `, fl: ${T.fl('t')}` : ''} }; });
}`;

// Whether a skipped token's text holds a line terminator (LF, CR, U+2028, U+2029), read in place.
const TS_HAS_LINE_TERM = `function lexHasLineTerm(s: string, a: number, b: number): boolean {
  for (let i = a; i < b; i++) { const c = s.charCodeAt(i); if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) return true; }
  return false;
}
`;

// A lexer error (relex-family.ts LexErr): recorded, and the step ends the lex: pos is the end of
// input, so the loop exits.
const tsFail = (kind: string, off: string, end: string): string => `err = { kind: ${kind}, off: ${off}, end: ${end} }; pos = n; continue;`;
const TS_LEX_ERR = `type LexErr = { kind: number; off: number; end: number };
/** The error of a text the grammar does not derive. */
export type ParseError = SyntaxError & { offset: number };
function lexError(src: string, e: LexErr): ParseError {
  return synErr(e.off, e.kind === 0 ? 'Unexpected character at offset ' + e.off + ': \\'' + String.fromCodePoint(src.codePointAt(e.off)!) + '\\''
    : e.kind === 1 ? "Invalid identifier escape at offset " + e.off + ": '" + src.slice(e.off, e.end) + "'"
    : 'Unterminated template literal at offset ' + e.off);
}
function synErr(offset: number, message: string): ParseError { return Object.assign(new SyntaxError(message), { offset }); }
// The tokens of src; a lexer error throws.
function lex(src: string): Toks {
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
    ? (shared.mayHoldLineTerm(t) ? `if (lexHasLineTerm(src, pos, e)) pendingNl = true; ` : '')
    : `${stateful ? 'emit' : 'push'}(pos, e, ${kidOf(ids, t.name)}, ${tokLidTs(shared, ir, t, ids, 'src.slice(pos, e)')}); `;
  return `    if (total) { const e = ${shared.openScanner(t.name)}(src, pos); if (e >= 0) { err = { kind: 4, off: pos, end: e }; ${slashRecTs(ir, t.name)}${push}pos = e; continue; } }`;
}
// The goal word handed to the lexer, where it reads one (ParserIR.gates).
const gwTs = (ir: ParserIR, word: string): string => (lexReadsGoal(ir) ? `, ${word}` : '');
// A grammar with gated tokens: lexFrom and lexAll take the goal word after the text. (The other text rules on a lexer come before.)
function goalLexTs(ir: ParserIR, text: string): string {
  if (!lexReadsGoal(ir)) return text;
  const rules: [RegExp, string][] = [[/function lexFrom\(src: string, /, '$&gw: number, '], [/function lexAll\(src: string/, '$&, gw: number'], [/ lexFrom\(src, (?=0, false, )/, '$&gw, ']];
  for (const [at] of rules) if (!at.test(text)) throw new Error('ts: a lexer with gated tokens needs lexFrom and a lexAll that calls it (goalLexTs)');
  return rules.reduce((t, [at, to]) => t.replace(at, to), text);
}
// The record of a slash token (cursor.algo.ts slAt): its index, where the grammar's bracket checks ask
// them (hasSlashSkips) and the token is the regex token or a slash literal (ParserIR.slash).
const slashRecTs = (ir: ParserIR, name: string, lit = false): string => (hasSlashSkips(ir) && (lit ? ir.slash!.lits.includes(name) : name === ir.slash!.regex) ? `sl?.push(${TL.n()}); ` : '');
// The record of the bracket after `<Name>`: a signature's, or a tag's text the lexer guessed to be one (retag).
const sigRecTs = (ir: ParserIR, ids: LexIdPlan, p: string): string => (hasSlashSkips(ir) && ir.elements?.signature?.open === p
  ? `if (${beforeTest(slashToks(ir, ids).at(-1)!, { tok: (k, f) => (k === 1 && f === 'lid' ? 'prevLid' : TL.last(k, f)), eq: '===', room: `${TL.n()} > 2` })}) sl?.push(${TL.n()}); ` : '');
// Whether token i, in t, is a slash token (cursor-family.ts slashToks).
const slashToksTs = (ir: ParserIR, ids: LexIdPlan, guessFn: string): string => slashTokTest(ir, ids, { tok: (k, f) => (k === 0 ? T[f]('t') : T.of(`i - ${k}`, f, WHOLE)), eq: '===', room: 'i > 2', guess: `${guessFn}(_src, ${T.of('i', 'off', WHOLE)}) > 0` });
// A lexer that records the state after each token (SharedAlgorithms.metaAfter): lexFrom takes the list of metas before toks. Given one it
// goes on where it would have stopped at limit; the test is made there alone, so a lex without one runs no more than before.
function recordsTs(shared: SharedAlgorithms, ir: ParserIR, text: string): string {
  const m = shared.metaAfter(ir);
  if (m === null) return text;
  const args = m.args.map((a) => (a === 't' ? TL.top() : a === 'elEnded' ? `${TL.n()} === elEndAt` : a));
  const rules: [RegExp, string][] = [
    [/(function lexFrom\([^)]*)(?=toks: Toks, limit\?: number\))/, '$1metas: AlignMeta[] | null, '], [/( lexFrom\(src, [^\n]*)(?=toks\)\.err\];)/, '$1null, '],
    [/(pos < n && \(limit === undefined \|\| toks\.n - base < limit)\)/, `$1 || metas !== null && (metas.push(${m.fn}(${args.join(', ')})), limit++, true))`],
  ];
  for (const [at] of rules) if (text.match(new RegExp(at, 'g'))?.length !== 1) throw new Error('ts: a lexer that records metas needs one lexFrom with a limit, and a lexAll that calls it (recordsTs)');
  return rules.reduce((t, [at, to]) => t.replace(at, to), text);
}
// A grammar whose lexer records its slash tokens: lexFrom takes the list (before toks; a relex window
// passes none), and lexAll passes a new one, kept with the tokens it indexes (_sl, _slOf), which the engine reads (slAt, slLen).
function slashLexTs(ir: ParserIR, text: string): string {
  if (!hasSlashSkips(ir)) return text;
  const from = /(function lexFrom\([^)]*)toks: Toks, limit\?: number\)/;
  const all = /(function lexAll\(src: string\): \[Toks, LexErr \| null\] \{\n  const toks = toks_new\(src\.length\);\n)(  return \[toks, lexFrom\([^\n]*), toks\)\.err\];/;
  if (!from.test(text) || !all.test(text)) throw new Error('ts: a lexer with slash forms needs lexFrom and a lexAll that calls it (slashLexTs)');
  return `let _sl: number[] = [];\nlet _slOf: Toks | null = null;\n${text.replace(from, '$1sl: number[] | null, toks: Toks, limit?: number)').replace(all, '$1  _sl = []; _slOf = toks;\n$2, _sl, toks).err];')}`;
}

// One token at a dispatch site: the shared scanner says where it ends; the lexer records it.
function scanTok(ir: ParserIR, t: LexTok, shared: SharedAlgorithms, stateful: boolean, ids: LexIdPlan, rxTok: string | undefined, identLike: Set<string>, recovery: boolean): string {
  const name = t.name;
  // `emit(...)` threads the lexer state in stateful mode; a plain push otherwise. A skipped
  // token (comment) still records a newline it spans, so `sameLine` sees it; one that cannot hold
  // a line terminator (a line comment: lex-family.ts mayHoldLineTerm) is not read for one.
  const kid = kidOf(ids, name);
  const push = t.skip
    ? (shared.mayHoldLineTerm(t) ? `if (lexHasLineTerm(src, pos, e)) pendingNl = true; ` : '')
    : `${stateful ? 'emit' : 'push'}(pos, e, ${kid}, ${tokLidTs(shared, ir, t, ids, 'src.slice(pos, e)')}); `;
  // Identifier(-prefixed) token: fold a trailing non-ASCII ID_Continue run into the match
  // (caf|é → café), mirroring the interpreter's uniIdentContReY extension (lexer.ts).
  // (A root region extends none: its tag tokens take every unit beyond ASCII first, parser-ir.ts elementPlanOf.)
  const ext = identLike.has(name) && !ir.elements?.root ? 'e = lx_ext(src, e); ' : '';
  // An identifier whose escapes spell no IdentifierName is the lexer error -2 - e (lex-family.ts);
  // a total lex records it and delivers the identifier (its diagnostic: lexDiags).
  const escTotal = recovery ? `if (total) { e = -2 - e; err = { kind: 1, off: pos, end: e }; ${ext}${push}pos = e; continue; } ` : '';
  const escErr = shared.readsEscapes(ir, t) ? ` if (e < -1) { ${escTotal}${tsFail('1', 'pos', '-2 - e')} }` : '';
  const cut = recovery ? shared.quoteCut(ir, name) : null, cutE = cut === null ? '' : `if (total && (e < 0 || src.charCodeAt(e) > 32 && src.charCodeAt(e) !== ${cut.end})) { const z = ${cut.fn}(src, pos, e); if (z >= 0) { e = z; err = { kind: 4, off: pos, end: e }; } } `;
  const scan = `{ let e = ${shared.scanner(name)}(src, pos); ${cutE}if (e >= 0) { ${ext}${slashRecTs(ir, name)}${push}pos = e; continue; }${escErr} }`;
  // With slash forms the parser's demand at this offset, if any, decides instead (trail.algo.ts rxAt).
  const demanded = 'rxAt(pos, !prevIsValue())';
  const g = shared.tokenAsks(ir, t);
  if (g) return `    if (${[...(g.next !== null ? [`src.charCodeAt(pos + 1) === ${g.next}`] : []), ...(g.mask ? [`(gw & ${g.mask}) === ${g.val}`] : []), ...(g.first ? ['(pendingNl || !hasPrev)'] : [])].join(' && ')}) ${scan}`;
  return rxTok !== undefined && name === rxTok ? `    if (${ir.slash ? demanded : '!prevIsValue()'}) ${scan}` : `    ${scan}`;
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
    switchArms += [...new Set(arm.bytes.map((b) => heads.get(b) ?? ''))].join('');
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

// The lexer of a grammar with an element region (ElementPlan): the frame stack is the template
// stack, and the frame decisions are the shared family's (lex-family.ts elementFns); what is here
// is their placement in the dispatch loop and the token push.
function elementLexerTS(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, p: {
  recovery: boolean; scans: string; consts: string; rxStateFrom: string; nlWs: string; lexCodes: string[]; lexFirsts: (LexFirstBytes | null)[]; unexpected: string; tplEof: string;
  tplCloseTest: string; tplOpenTest: string; uniIdentFallbackTs: string;
}): string {
  const el = ir.elements!, rx = ir.regexCtx, tpl = ir.tpl, sig = el.signature, raw = elementTagAt(el), ia = elementInertAt(el), ir_ = !!el.root?.inert, dirs = !!el.directives;
  const operand = el.entry === 'operand', root = el.root;
  // A total lex ends a raw body at an unfinished close tag (lex-family.ts lexElCut): its last error. In a root region the element
  // ends there as its close tag ends it.
  const cut = p.recovery && shared.hasCut(ir), nameTs = `src, ${TL.of('i', 'off')}, ${TL.of('i', 'end')}`;
  // Asked with the text's end for a position, the raw functions walk nothing and still name the kind (but where a condition reads the body's start):
  // a total lex takes that. At the open tag it asks only whether the element's own close tag follows at once, and records no more as read.
  // (The strict lex's own statements stay whole, in their order: test/portable-lists.ts.)
  const cutPos = cut && root ? 'total ? n - 1 : fe' : 'fe', kindAt = el.rawText.some((r) => r.unless !== null) ? 'pos' : 'n';
  const cutLook = (kind: string): string => (cut ? `if (!total) laEnd = rl; else if (${kind} !== 0) laEnd = Math.max(laEnd, ${shared.elementFn('blanks')}(src, fe + ${tlen(el.tagOpen + el.closeMarker)} + ${TL.of('i', 'end')} - ${TL.of('i', 'off')}) + 1);` : 'laEnd = rl;'), cutPush = (test: string): string => (cut && root ? `${test} && (!total || ${shared.elementFn('cutAt')}(${nameTs}, fe))` : test);
  const rawBody = (which: 'raw' | 'rootRaw'): string => { const f = shared.elementFn(which), c = shared.elementFn('cut'), t = (s: string) => (cut ? `total ? ${s} : ` : '');
    return `const re = ${t(`${c}(${nameTs}, pos, laEnd)`)}${f}(${nameTs}, pos, laEnd); const rk = ${t(`(${f}(${nameTs}, ${kindAt}, 0), ${f}_r1)`)}${f}_r1; const rl = ${t(`${c}_r1`)}${f}_r2;${cutStep}`; };
  const cutStep = !cut ? '' : `
      if (total && ${shared.elementFn('cutAt')}(${nameTs}, re)) {
        err = { kind: 4, off: pos, end: re };${root?.raw ? `
        ${tsTake(['rw', '', '', ...(ir_ ? ['rb'] : [])], shared.elementFn('root'), `src, templateStack[0], 2, ${TL.of('i', 'kid')}, ${TL.of('i', 'off')}, ${TL.of('i', 'end')}, 0, 0, re, laEnd${ir_ ? ', inertRoot' : ''}`)} templateStack[0] = rw;${ir_ ? ' inertRoot = rb;' : ''}` : root?.inert ? `
        if (templateStack[0] >= ${EL_INERT}) { ${tsTake(['rw', 'rb'], shared.elementFn('inertEnd'), `templateStack[0], 2, ${TL.of('i', 'kid')}, 0, inertRoot`)} templateStack[0] = rw; inertRoot = rb; }` : ''}
      }`;
  if (operand && !rx) throw new Error('portable: an operand element entry needs the regex context (prevIsValue)');
  const L = tlen(el.tagOpen);
  // (a root region has no holes and is never entered from code)
  const consts = `${p.consts}const LID_EL_OPEN = ${lidOf(ids, el.tagOpen)};
const LID_EL_CLOSE = ${lidOf(ids, el.tagClose)};
${root ? `const LID_EL_MARK = ${lidOf(ids, el.closeMarker)};` : `const LID_HOLE_OPEN = ${lidOf(ids, el.holeOpen)};
const LID_HOLE_CLOSE = ${lidOf(ids, el.holeClose)};`}${elementReadsEq(el) ? `\nconst LID_EQ = ${lidOf(ids, '=')};` : ''}
`;
  // prevIsValue: in a tag nothing is a regex; the token that ended an element is a value.
  const prevIsValue = p.rxStateFrom.replace('function prevIsValue(): boolean {\n', `function prevIsValue(): boolean {
    if (${TL.n()} <= valueTo) return true;
`);
  // where an operand may start (an operand element entry): not after a value, nor after a member
  // accessor (regexContext.memberAccessTexts: a name follows it, so \`a?.<T>(x)\` opens no element)
  const operandStarts = operand ? `function operandStarts(): boolean { return !prevIsValue() && !(hasPrev && !!_mem[prevLid]); }
` : '';
  const rxParams = rx ? 'prevLid: number, prevKid: number, bpLid: number, hasPrev: boolean, hasPrev2: boolean, parenHead: boolean[], lastClose: boolean, lastBang: boolean, ' : '';
  const rxRet = rx ? 'prevLid: number; prevKid: number; hasPrev: boolean; bpLid: number; hasPrev2: boolean; parenHead: boolean[]; lastClose: boolean; lastBang: boolean; ' : '';
  const rxNames = rx ? 'prevLid, prevKid, hasPrev, bpLid, hasPrev2, parenHead, lastClose, lastBang, ' : '';
  const rxInit = rx ? '0, 0, 0, false, false, [], false, false, ' : '';
  // hot: whether the loop head has work (an element or raw frame on top of the frame stack), kept by
  // every change of the stack's top; elEndAt: the token
  // count after the token that ended an element (-1: none); valueTo: to which token count the
  // previous token is a value (in a tag: every; else the token that ended an element, while last).
  const hotState = `  let hot = false, elEndAt = elEnded ? ${TL.n()} : -1${rx ? ', valueTo = -1' : ''};
  function refresh(): void {
    const top = templateStack.length > 0 ? templateStack[templateStack.length - 1] : 0;
    hot = (top & 2) !== 0;
${rx ? `    valueTo = (top & 3) === 2 && (top & 12) !== 0${dirs ? ' && (top & 12) !== 12' : ''} ? 0x3fffffff : elEndAt;\n` : ''}  }
`;
  // a root region: the token at a tag's name position (the root frame's EL_NAME_AT bit) ends it,
  // unless it is a closeMarker; in an open tag a void name is of the void kind
  const nameAt = root ? `    const rf = templateStack[0];
    if (${root?.raw || root?.inert ? `(rf & ${EL_NAME_AT}) !== 0` : `rf >= ${EL_NAME_AT}`}) {
      if (kid !== 0 || lid !== LID_EL_MARK) {
        templateStack[0] = rf - ${EL_NAME_AT};
${root.voids ? `        if (kid === ${kidOf(ids, root.tagName)} && ((rf >> 2) & 3) === 1 && ${shared.elementFn('void')}(src, off, end)) kid = ${kidOf(ids, root.voids.token)};
` : ''}      }
    }
` : '';
  const emitFn = `  function emit(off: number, end: number, kid: number, lid: number): void {
${nameAt}${rx ? `    if (lid === LID_LPAREN) { const isMember = hasPrev2 && !!_mem[bpLid]; parenHead.push(!isMember && prevKid === KID_IDENT && !!_phK[prevLid]); }
    else if (lid === LID_RPAREN) { lastClose = parenHead.pop() ?? false; }
    if (_pav[lid]) lastBang = prevIsValue();
` : ''}    ${TL.push()}; pendingNl = false;${rx ? '\n    bpLid = prevLid; hasPrev2 = hasPrev; prevKid = kid; prevLid = lid; hasPrev = true;' : ''}
  }
`;
  // The entry from code, in the tagOpen unit's dispatch arm (outside element frames: inside one
  // the frame step lexes every tagOpen).
  const enter = `      templateStack.push(6); refresh(); bound = 0; emit(pos, pos + ${L}, 0, LID_EL_OPEN);${raw ? ` tagAt.push(${TL.n()} - 1);` : ''} tagAngle = 0; pos += ${L}; continue;\n`;
  // a tagOpen that opens no tag (tagStart) is the ordinary scan's
  // (in a directive head, code inside an element frame, a tagOpen opens no element; nor in a tag
  // where the grammar puts none: the ordinary scan lexes it there, grammar-analysis.ts tagOpenInTag)
  const opensTag = `src.startsWith(${J(el.tagOpen)}, pos)${el.tagStart ? ` && ${shared.elementFn('tagStart')}(src, pos + ${L})` : ''}${dirs || !el.tagOpenInTag ? ' && (templateStack.length === 0 || (templateStack[templateStack.length - 1] & 3) !== 2)' : ''}`;
  const entry = !operand ? `    if (${opensTag}) {\n${enter}    }\n`
    : !el.head ? `    if (${opensTag} && operandStarts()) {\n${enter}    }\n`
    : `    if (${opensTag} && operandStarts()) {
      ${tsTake(['op', 're'], shared.elementFn('opens'), 'src, pos')} if (re > laEnd) laEnd = re;
      if (op === 1${sig ? ' && tagAngle === 0 && rxAt(pos, true)' : ''}) {
${enter}      }
    }
`;
  // An element hole's closer at brace count 0 ends it (the closer is lexed inside the frame).
  const holeClose = `    if (templateStack.length > 0 && templateStack[templateStack.length - 1] === 1 && src.startsWith(${J(el.holeClose)}, pos)) {
      emit(pos, pos + ${tlen(el.holeClose)}, 0, LID_HOLE_CLOSE); templateStack.pop(); refresh(); if (hot) bound = 0; pos += ${tlen(el.holeClose)}; continue;
    }
`;
  const inName = elementInnerName(el, ids, TL.n(), (i, f) => TL.last(i, f));
  const inner = `    if (templateStack.length > 0 && (templateStack[templateStack.length - 1] & 3) === 2 && (templateStack[templateStack.length - 1] & 12) !== 0 && tagAngle === 0 && ${inName}) {
      ${tsTake(['ie', 'ik', 'il'], shared.elementFn('inner'), 'src, pos, laEnd')} laEnd = il;
      if (ie >= 0) { emit(pos, ie, ik, 0); pos = ie; continue; }
    }
`;
  const heads = new Map<number, string>();
  const headUnit = (t: string) => { const u = t.charCodeAt(0); return u < 128 && ![9, 10, 11, 12, 13, 32].includes(u) ? u : null; };
  let pre = '';
  const place = (lit: string, code: string) => { const u = headUnit(lit); if (u === null) pre += code; else heads.set(u, (heads.get(u) ?? '') + code); };
  if (!root) { place(el.tagOpen, entry); place(el.holeClose, holeClose); }
  for (const u of shared.elementInner(ir)) place(String.fromCharCode(u), inner);
  if (tpl) { place(tpl.interpClose, p.tplCloseTest); place(tpl.open, p.tplOpenTest); }
  const cascade = renderLexByteDispatchTS(p.lexCodes, p.lexFirsts, '    ', heads);
  // The text step: the frame of `<Name>` goes where its text is code, since its three tokens are the same in both readings;
  // a text a parameter list can begin in is recorded with the slash tokens (the parser may read it as code).
  // (a unit the frame has nothing for is the ordinary scan's at once)
  const plain = shared.elementPlain(ir);
  const frameStep = `    if (templateStack.length > 0 && (templateStack[templateStack.length - 1] & 3) === 2${plain ? ` && !${plain}(templateStack[templateStack.length - 1], src.charCodeAt(pos))` : ''}) {
      const fr = templateStack[templateStack.length - 1];
      ${tsTake(['fe', 'fk', 'fl', 'ft', 'fp', 'fa', 'fla', ...(ia ? ['fia'] : [])], shared.elementFn('frame'), `src, pos, fr, tagAngle, ${elementReadsEq(el) ? `${TL.n()} > 0 && ${TL.last(1, 'lid')} === LID_EQ, ` : ''}${inName !== null && !innerInArm(el) ? `${inName}, ` : ''}laEnd${ia ? ', inertAt' : ''}${dirs ? ', parenHead.length' : ''}`)}
      laEnd = fla;${ia ? ' inertAt = fia;' : ''}
      if (fe >= 0) {
${dirs ? `        // a directive opener: its frame (or a code block's hole) is pushed before its token
        if (fe === pos) { templateStack.push(fp);${raw ? ' if ((fp & 3) === 2) tagAt.push(-1);' : ''} refresh(); continue; }
` : ''}${elementSkipsText(ir) || el.tagBlank ? `        // a skipped text token (a comment in text)${el.tagBlank ? ' or a tag\'s whitespace' : ''}: no token
        if (fk < 0) { if (lexHasLineTerm(src, pos, fe)) pendingNl = true;${root ? ' templateStack[templateStack.length - 1] = ft;' : ''} pos = fe; continue; }
` : ''}${sig ? `        // text after \`<Name>\`: code where the guess or the parser's demand says so (REGIONS.md, typeParameters)
        if (fk === ${kidOf(ids, el.text!)} && ${TL.n()} > 2 && ${TL.last(1, 'lid')} === LID_EL_CLOSE) {
          ${tsTake(['gv', 'gr'], shared.elementFn('guess'), 'src, pos')} const n3 = ${TL.n()} - 3;
          if (${TL.of('n3 + 1', 'kid')} === ${kidOf(ids, ir.identToken!)} && ${TL.of('n3', 'lid')} === LID_EL_OPEN && (templateStack.length < 2 || (templateStack[templateStack.length - 2] & 3) !== 2)) {
            // (only here do the tokens depend on the read: an edit's relex may not see three tokens elsewhere)
            if (gr > laEnd) laEnd = gr;
            if (!rxAt(${TL.of('n3', 'off')}, gv < 2)) { templateStack.pop();${raw ? ' tagAt.pop();' : ''} refresh(); continue; }
          }
          ${hasSlashSkips(ir) ? `if (gv > 0) sl?.push(${TL.n()});` : ''}
        }
` : ''}        emit(pos, fe, fk, fl);
${raw ? `        // each element frame's current tag: the index of its tagOpen token (the name is the next)
        if (fl === LID_EL_OPEN) { if (fp === 6) tagAt.push(${TL.n()} - 1); else if (((fr >> 2) & 3) === 0) tagAt[tagAt.length - 1] = ${TL.n()} - 1; }
${dirs ? '        if (fp === 10) tagAt.push(-1);\n' : ''}` : ''}        if (ft < 0) { templateStack.pop();${raw ? ' tagAt.pop();' : ''}${dirs ? ' if (ft === -1)' : ''} elEndAt = ${TL.n()}; } else templateStack[templateStack.length - 1] = ft;
        if (fp !== 0) templateStack.push(fp);
${root?.inert && !root.raw ? `        // a tag of an inert element ended (the root word holds inert state): the open elements of the inert
        // subtree, from the tag's name token and the token before its tagClose (lexElInertEnd)
        if (fl === LID_EL_CLOSE && fr >= ${EL_INERT} && ((fr >> 2) & 3) !== 0) {
          const sb = (fr >> 2) & 3, i = tagAt[0] + sb, last = ${TL.n()} - 1;
          ${tsTake(['rw', 'rb'], shared.elementFn('inertEnd'), `templateStack[0], sb, i < last ? ${TL.of('i', 'kid')} : 0, ${TL.of('last - 1', 'lid')}, inertRoot`)}
          templateStack[0] = rw; inertRoot = rb;
        }
` : ''}${root?.raw ? `        // a root tag ended: the root's element count and the raw body it opens (lexElRoot); the
        // attribute condition walks the tag's tokens (lexElAttr)
        if (fl === LID_EL_CLOSE && ((fr >> 2) & 3) !== 0) {
          const sb = (fr >> 2) & 3, i = tagAt[0] + sb, last = ${TL.n()} - 1, nm = i < last;
          let st = 0;
${root.raw.some((r) => r.unless) ? `          if (nm && sb === 1 && ${root.inert ? `(fr & ${EL_INERT - 1})` : 'fr'} < ${EL_ROOT_STEP}) for (let j = i + 1; j <= last; j++) st = ${shared.elementFn('attr')}(src, st, ${TL.of('j', 'off')}, ${TL.of('j', 'end')}, ${TL.of('j - 1', 'end')}, ${TL.of('j', 'lid')});
` : ''}          ${tsTake(['rw', 'rp', 'rl', ...(ir_ ? ['rb'] : [])], shared.elementFn('root'), `src, templateStack[0], sb, nm ? ${TL.of('i', 'kid')} : 0, nm ? ${TL.of('i', 'off')} : 0, nm ? ${TL.of('i', 'end')} : 0, ${TL.of('last - 1', 'lid')}, st, ${cutPos}, laEnd${ir_ ? ', inertRoot' : ''}`)}
          templateStack[0] = rw; ${cutLook('rp')}${ir_ ? ' inertRoot = rb;' : ''} if (${cutPush('rp !== 0')}) templateStack.push(rp);
        }
` : el.rawText.length ? `        // an open tag ended: a raw-text name gives its body to a raw frame (kind 3), lexed next
        if (fl === LID_EL_CLOSE && ((fr >> 2) & 3) === 1 && tagAngle === 0) {
          const i = tagAt[tagAt.length - 1] + 1;
          if (i < ${TL.n()} - 1) { ${tsTake(['re', 'rk', 'rl'], shared.elementFn('raw'), `src, ${TL.of('i', 'off')}, ${TL.of('i', 'end')}, ${cutPos}, laEnd`)} ${cutLook('rk')} if (${cutPush('rk !== 0 && re > fe')}) templateStack.push(3); }
        }
` : ''}        refresh(); tagAngle = fa; pos = fe; continue;
      }
${root?.noSelf.length ? `      // in a raw-text open tag that ignores a self-close, the closeMarker before its tagClose is no token
      if (((fr >> 2) & 3) === 1) {
        const i = tagAt[tagAt.length - 1] + 1;
        if (i < ${TL.n()}) { const ne = ${shared.elementFn('noSelf')}(src, ${TL.of('i', 'off')}, ${TL.of('i', 'end')}, pos); if (ne >= 0) { pendingNl = false; pos = ne; continue; } }
      }
` : ''}    }
${el.rawText.length ? `    if (templateStack.length > 0 && templateStack[templateStack.length - 1] === 3) {
      const i = tagAt[tagAt.length - 1] + 1;
      ${rawBody('raw')}
      laEnd = rl; ${cut && !root ? 'if (re > pos) ' : ''}emit(pos, re, rk, 0); templateStack.pop(); refresh(); pos = re; continue;
    }
` : ''}${root?.raw ? `    if (templateStack.length > 0 && templateStack[templateStack.length - 1] === ${EL_ROOT_RAW}) {
      const i = tagAt[0] + 1;
      ${rawBody('rootRaw')}
      laEnd = rl; ${cut && !root ? 'if (re > pos) ' : ''}emit(pos, re, rk, 0); templateStack.pop(); refresh(); pos = re; continue;
    }
` : ''}`;
  // The plain rounds (code outside element frames) are the inner loop, whose only bound is
  // \`bound\`: the input's end while no element work is pending, so its condition is the plain
  // lexer's; one round (pos + 1) after the frame step lexed nothing; 0 once a round makes work (an
  // element entered or back on top). The work (hot, kept by every change of the frame stack's top) is the outer loop's, so no plain round tests it.
  const more = `pos < n && (limit === undefined || ${TL.n()} - base < limit)`;
  const loop = `  for (;;) {
    if (!(${more})) break;
    let bound = n;
    if (hot) {
${frameStep}    bound = pos + 1;
    }
  while (pos < bound && (limit === undefined || ${TL.n()} - base < limit)) {
    const c = src.charCodeAt(pos);
${p.nlWs}${pre}${cascade}
${p.uniIdentFallbackTs}${p.unexpected}
  }
  }`;
  return `${consts}${p.scans}function lexFrom(src: string, pos: number, pendingNl: boolean, ${rxParams}templateStack: number[], elEnded: boolean, tagAngle: number, laEnd: number, ${raw ? 'tagAt: number[], ' : ''}${ia ? 'inertAt: number, ' : ''}${ir_ ? 'inertRoot: number, ' : ''}toks: Toks, limit?: number): { pos: number; pendingNl: boolean; ${rxRet}templateStack: number[]; elEnded: boolean; tagAngle: number; laEnd: number${raw ? '; tagAt: number[]' : ''}${ia ? '; inertAt: number' : ''}${ir_ ? '; inertRoot: number' : ''}; err: LexErr | null } {
  const n = src.length;
  const base = ${TL.n()};
  let err: LexErr | null = null;
${prevIsValue}${operandStarts}${hotState}${emitFn}${root ? `  // the root frame, at the bottom of the stack: the file is its children
  if (templateStack.length === 0) { templateStack.push(${EL_ROOT_FRAME});${raw ? ' tagAt.push(-1);' : ''} }
` : ''}  refresh();
${loop}
${p.tplEof}  return { pos, pendingNl, ${rxNames}templateStack, elEnded: ${TL.n()} === elEndAt, tagAngle, laEnd${raw ? ', tagAt' : ''}${ia ? ', inertAt' : ''}${ir_ ? ', inertRoot' : ''}, err };
}
function lexAll(src: string): [Toks, LexErr | null] {
  const toks = toks_new(src.length);
  return [toks, lexFrom(src, 0, false, ${rxInit}[], false, 0, 0, ${raw ? '[], ' : ''}${ia ? '-1, ' : ''}${ir_ ? '-1, ' : ''}toks).err];
}`;
}

/** Emit a dense 0/1 number[] bit table (indexed by lid or kid). */
function tsFlagTable(name: string, flags: boolean[]): string {
  return `const ${name}: number[] = [${flags.map((b) => (b ? 1 : 0)).join(', ')}];`;
}

// Indent mode: the lexer is the shared family's (src/ir/indent-family.ts); here its ints become
// tokens. They are written to Cells, an array that grows (number[]'s pushes and growth were a fifth of a parse of YAML). It starts in a
// kept one of 64 tokens, since a new one costs more than the parse of a few lines gains; nothing keeps a Cells: indToks copies. A token's flags beyond nl are its own field (Tok.fl), read by the flag steps (tsSteps sameLine).
// recovery: lexAll takes `total` (default false: the strict entries lex as the default module does).
function indentLexerTS(ids: LexIdPlan, scans: string, recovery: boolean, window: boolean): string {
  // the window's lexer of a document (relex-family.ts indFromExtern)
  const from = (total: boolean): string => `
function ${IND_FROM}${total ? 'Total' : ''}(src: string, at: number[], lim: number): [Toks, number[], LexErr | null] {
  const r = ${INDENT_LEX_FN}(src, at, lim${recovery ? `, ${total}` : ''});
  const [toks, err] = indToks(r, at.length > 0 ? 1 : 0), sp = r.n - ${IND_TAIL.sp};
  return [toks, Array.from(r.a.subarray(lim < 0 ? sp : sp - r.a[sp]!, r.n)), err];
}`;
  return `${renderIdTablesTS(ids)}// The lexer's list for a text of length t: n ints of a, four a token. It grows by the density so far, at most 8 times.
type Cells = { a: Int32Array; n: number; t: number };
const _cs = new Int32Array(256);
function cells_new(t: number): Cells { return { a: _cs, n: 0, t }; }
function cells_room(l: Cells): void {
  const { a, n, t } = l, off = a[(n - 4) & -4]!;
  l.a = new Int32Array(off > 0 && off < t ? Math.min(8 * n, n + 256 + n * (t - off) / off * 1.125) : 2 * n);
  l.a.set(a);
}
function cell_push(l: Cells, v: number): void {
  if (l.n === l.a.length) cells_room(l);
  l.a[l.n++] = v;
}
function cells_push(l: Cells, off: number, end: number, kf: number, lid: number): void {
  if (l.n + 4 > l.a.length) cells_room(l);
  const { a, n } = l;
  a[n] = off; a[n + 1] = end; a[n + 2] = kf; a[n + 3] = lid; l.n += 4;
}
${scans}// The lexer's list as tokens (from its first token, or after the resumed one), and its error.
function indToks({ a: r, n: e }: Cells, from: number): [Toks, LexErr | null] {
  const n = Math.max(0, r[e - 1]! - from);
  const a = new Int32Array(3 * n), toks: Toks = { a, n, t: 0 };
  // (its third int has the word's low bits as they are: nl, the flags, the kind)
  for (let j = 0, i = 4 * from; j < 3 * n; j += 3, i += 4) { a[j] = r[i]!; a[j + 1] = r[i + 1]!; a[j + 2] = r[i + 2]! | ${TOK_BIT} | r[i + 3]! << 14; }
  const kind = r[e - 4]!;
  return [toks, kind < 0 ? null : { kind, off: r[e - 3]!, end: r[e - 2]! }];
}
function lexAll(src: string${recovery ? ', total = false' : ''}): [Toks, LexErr | null] { return indToks(${INDENT_LEX_FN}(src, [], -1${recovery ? ', total' : ''}), 0); }${window ? from(false) + (recovery ? from(true) : '') : ''}`;
}
// The messages of indent mode's lexer errors (indent-family.ts INDENT_ERRORS), before the token-stream lexer's.
const tsLexErr = (ir: ParserIR): string => (ir.indent ? TS_LEX_ERR.replace('synErr(e.off, ', `synErr(e.off, ${INDENT_ERRORS.map((x) => `e.kind === ${x.kind} ? ${J(x.head)}${x.quote ? ` + " '" + src.slice(e.off, e.end) + "'"` : ''} + ' at offset ' + e.off\n    : `).join('')}`) : TS_LEX_ERR).replace('lexAll(src)', `lexAll(src${gwTs(ir, '0')})`);

// The names of an identifier token beyond ASCII (uni-ident.ts): the lexers' tests, and the ones the shared functions call.
function nameHelpersTS(ir: ParserIR, shared: SharedAlgorithms): string {
  return (ir.identToken || shared.uniIdent(ir) ? `const LX_UNI_IDENT = /${ir.identClasses.start}${ir.identClasses.continue}*/uy;\n` : '') + (ir.identLike.length ? `const LX_UNI_CONT = /${ir.identClasses.continue}+/uy;
function ${shared.uniExt(ir) ?? 'lx_ext'}(src: string, e: number): number {
  if (e >= src.length || src.charCodeAt(e) < 0x80) return e;
  LX_UNI_CONT.lastIndex = e;
  const m = LX_UNI_CONT.exec(src);
  return m ? e + m[0].length : e;
}
${ir.indent ? '' : `// JavaScript has the classes natively (uni-ident.ts).
const LX_ID_START = /^${ir.identClasses.start}$/u, LX_ID_PART = /^${ir.identClasses.continue}$/u;
`}${ir.noteEscapes ? `// Whether a name this parse read has an escape (the scanner's note; parse() clears it).
let _esc = false;
function ${ESC_NOTE}(): void { _esc = true; }
` : ''}${shared.uniClass(ir) ? `function ${shared.uniClass(ir)}(cp: number): number {
  const ch = String.fromCodePoint(cp);
  return LX_ID_START.test(ch) ? 2 : LX_ID_PART.test(ch) ? 1 : 0;
}
` : ''}${shared.uniIdent(ir) ? `function ${shared.uniIdent(ir)}(s: string, p: number): number {
  LX_UNI_IDENT.lastIndex = p;
  const m = LX_UNI_IDENT.exec(s);
  return m ? p + m[0].length : -1;
}
` : ''}` : '');
}

function lexer(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, recovery: boolean): string {
  const scanFns = shared.lexScan(ir, recovery);
  const scans = scanFns ? scanFns + '\n' : '';
  if (ir.indent) return indentLexerTS(ids, nameHelpersTS(ir, shared) + scans, recovery, shared.relexTakes(ir));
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
  const notBefore = (p: string): string => { const c = shared.punctNotBefore(ir, p, 'src', `pos + ${tlen(p)}`); return c ? ` && !${c}` : ''; };
  const punctLine = (p: string) =>
    `    if (src.startsWith(${J(p)}, pos)${notBefore(p)}) { ${braceStep(p)}${slashRecTs(ir, p, true)}${sigRecTs(ir, ids, p)}${pushFn}(pos, pos + ${tlen(p)}, 0, ${lidOf(ids, p)}); pos += ${tlen(p)}; continue; }`;
  const { codes: lexCodes, firsts: lexFirsts } = buildLexCandidates(ir, shared, stateful, ids, rx?.regexToken, punctLine, recovery);
  const vt = rx ? shared.valueTables(ir, ids) : null;
  const valueTs = (kid: string, lid: string, member: string, lc: string, lb: string): string => shared.valueRule({ postfix: `_pav[${lid}] === 1`, lb, ident: `${kid} === KID_IDENT`, word: `_rxT[${lid}] === 1`, member, close: `${lid} === LID_RPAREN`, lc, kind: `_divK[${kid}] === 1`, text: `_divT[${lid}] === 1` });
  const rxBitTables = rx ? `${tsFlagTable('_divT', vt!.divT)}
${tsFlagTable('_divK', vt!.divK)}
${tsFlagTable('_rxT', vt!.rxT)}
${tsFlagTable('_phK', lidFlagTable(ids, rx.parenHeadKw))}
${tsFlagTable('_mem', lidFlagTable(ids, rx.memberAccess))}
${tsFlagTable('_pav', lidFlagTable(ids, rx.postfixAfterValue))}
const KID_IDENT = ${kidOf(ids, rx.identToken)};
const LID_LPAREN = ${lidOf(ids, '(')};
const LID_RPAREN = ${lidOf(ids, ')')};
${shared.relexAsksValue(ir, recovery) ? `// Whether a token is a value, after which a slash divides (kid, lid; bp: the literal id of the token before it, 0: none; lc, lb: what the lexer knew after it).
function ${VALUE_FN}(kid: number, lid: number, bp: number, lc: boolean, lb: boolean): boolean {
  return ${valueTs('kid', 'lid', '(_mem[bp] === 1)', 'lc', 'lb')};
}
` : ''}` : '';
  const tplLidConsts = tpl ? `const LID_BRACE_OPEN = ${lidOf(ids, tpl.braceOpen)};
const LID_INTERP_CLOSE = ${lidOf(ids, tpl.interpClose)};
` : '';
  const rxModuleConsts = `${rxBitTables}${tplLidConsts}`;
  // Per-feature pieces of the shared `emit`, so a grammar can have regex, templates, or both.
  const rxState = rx ? `  let prevLid = 0, prevKid = 0, bpLid = 0, hasPrev = false, hasPrev2 = false;
  const parenHead: boolean[] = [];
  let lastClose = false, lastBang = false;
  function prevIsValue(): boolean {
    return hasPrev && (${valueTs('prevKid', 'prevLid', '(hasPrev2 && _mem[bpLid] === 1)', 'lastClose', 'lastBang')});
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
    ${TL.push()}; pendingNl = false;${emitTail}
  }
` : '';
  const rxStateFrom = rx ? `  function prevIsValue(): boolean {
    return hasPrev && (${valueTs('prevKid', 'prevLid', '(hasPrev2 && _mem[bpLid] === 1)', 'lastClose', 'lastBang')});
  }
` : '';
  const emitRxOnly = rx ? `  function emit(off: number, end: number, kid: number, lid: number): void {
    if (lid === LID_LPAREN) { const isMember = hasPrev2 && !!_mem[bpLid]; parenHead.push(!isMember && prevKid === KID_IDENT && !!_phK[prevLid]); }
    else if (lid === LID_RPAREN) { lastClose = parenHead.pop() ?? false; }
    if (_pav[lid]) lastBang = prevIsValue();
    ${TL.push()}; pendingNl = false;
    bpLid = prevLid; hasPrev2 = hasPrev; prevKid = kid; prevLid = lid; hasPrev = true;
  }
` : '';
  const emitTplOnly = tpl ? `  function emit(off: number, end: number, kid: number, lid: number): void {
    if (templateStack.length > 0) { if (lid === LID_BRACE_OPEN) templateStack[templateStack.length - 1]++; else if (lid === LID_INTERP_CLOSE) templateStack[templateStack.length - 1]--; }
    ${TL.push()}; pendingNl = false;
  }
` : '';
  const emitRxTpl = (rx && tpl) ? `  function emit(off: number, end: number, kid: number, lid: number): void {
    if (lid === LID_LPAREN) { const isMember = hasPrev2 && !!_mem[bpLid]; parenHead.push(!isMember && prevKid === KID_IDENT && !!_phK[prevLid]); }
    else if (lid === LID_RPAREN) { lastClose = parenHead.pop() ?? false; }
    if (_pav[lid]) lastBang = prevIsValue();
    if (templateStack.length > 0) { if (lid === LID_BRACE_OPEN) templateStack[templateStack.length - 1]++; else if (lid === LID_INTERP_CLOSE) templateStack[templateStack.length - 1]--; }
    ${TL.push()}; pendingNl = false;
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
  const lxUniIdentConst = (nl ? newlineParts(nl, 'emit', ids).table : '') + (shared.readsSkippedLineTerms(ir) ? TS_HAS_LINE_TERM : '') + nameHelpersTS(ir, shared);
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
${pushHooks}    ${TL.push()}; pendingNl = false;
  };
`
    : `  const push = (off: number, end: number, kid: number, lid: number) => { ${TL.push()}; pendingNl = false; };\n`;
  const loopBody = `    const c = src.charCodeAt(pos);
    // JS line terminators LF/CR/LS/PS set newline-before, matching the interpreter (lexer.ts).
${nlWs}${tplDispatch}${cascade}
${uniIdentFallbackTs}${tsUnexpected(recovery, pushFn)}`;
  const wordLid = ir.tokens.some((t) => !t.skip && tokLidTs(shared, ir, t, ids, '').startsWith('word_lid'));
  if (el) return elementLexerTS(ir, ids, shared, { recovery, scans, consts: `${renderIdTablesTS(ids, wordLid)}${lxUniIdentConst}${rxModuleConsts}`, rxStateFrom, nlWs, lexCodes, lexFirsts, tplCloseTest, tplOpenTest, uniIdentFallbackTs, unexpected: tsUnexpected(recovery, 'emit'), tplEof: tplEof(true) });
  if (rxOnly) {
    return `${renderIdTablesTS(ids, wordLid)}${lxUniIdentConst}${rxModuleConsts}${scans}function lexFrom(src: string, pos: number, pendingNl: boolean, prevLid: number, prevKid: number, bpLid: number, hasPrev: boolean, hasPrev2: boolean, parenHead: boolean[], lastClose: boolean, lastBang: boolean, toks: Toks, limit?: number): { pos: number; pendingNl: boolean; prevLid: number; prevKid: number; hasPrev: boolean; bpLid: number; hasPrev2: boolean; parenHead: boolean[]; lastClose: boolean; lastBang: boolean; err: LexErr | null } {
  const n = src.length;
  const base = ${TL.n()};
  let err: LexErr | null = null;
${rxStateFrom}${emitRxOnly}  while (pos < n && (limit === undefined || ${TL.n()} - base < limit)) {
${loopBody}
  }
  return { pos, pendingNl, prevLid, prevKid, hasPrev, bpLid, hasPrev2, parenHead, lastClose, lastBang, err };
}
function lexAll(src: string): [Toks, LexErr | null] {
  const toks = toks_new(src.length);
  return [toks, lexFrom(src, 0, false, 0, 0, 0, false, false, [], false, false, toks).err];
}`;
  }
  if (tplOnly) {
    return `${renderIdTablesTS(ids, wordLid)}${lxUniIdentConst}${rxModuleConsts}${scans}function lexFrom(src: string, pos: number, pendingNl: boolean, templateStack: number[], toks: Toks, limit?: number): { pos: number; pendingNl: boolean; templateStack: number[]; err: LexErr | null } {
  const n = src.length;
  const base = ${TL.n()};
  let err: LexErr | null = null;
${emitTplOnly}  while (pos < n && (limit === undefined || ${TL.n()} - base < limit)) {
${loopBody}
  }
${tplEof(false)}  return { pos, pendingNl, templateStack, err };
}
function lexAll(src: string): [Toks, LexErr | null] {
  const toks = toks_new(src.length);
  return [toks, lexFrom(src, 0, false, [], toks).err];
}`;
  }
  if (rxTpl) {
    return `${renderIdTablesTS(ids, wordLid)}${lxUniIdentConst}${rxModuleConsts}${scans}function lexFrom(src: string, pos: number, pendingNl: boolean, prevLid: number, prevKid: number, bpLid: number, hasPrev: boolean, hasPrev2: boolean, parenHead: boolean[], lastClose: boolean, lastBang: boolean, templateStack: number[], toks: Toks, limit?: number): { pos: number; pendingNl: boolean; prevLid: number; prevKid: number; hasPrev: boolean; bpLid: number; hasPrev2: boolean; parenHead: boolean[]; lastClose: boolean; lastBang: boolean; templateStack: number[]; err: LexErr | null } {
  const n = src.length;
  const base = ${TL.n()};
  let err: LexErr | null = null;
${rxStateFrom}${emitRxTpl}  while (pos < n && (limit === undefined || ${TL.n()} - base < limit)) {
${loopBody}
  }
${tplEof(false)}  return { pos, pendingNl, prevLid, prevKid, hasPrev, bpLid, hasPrev2, parenHead, lastClose, lastBang, templateStack, err };
}
function lexAll(src: string): [Toks, LexErr | null] {
  const toks = toks_new(src.length);
  return [toks, lexFrom(src, 0, false, 0, 0, 0, false, false, [], false, false, [], toks).err];
}`;
  }
  if (rxOrTpl) {
    return `${renderIdTablesTS(ids, wordLid)}${lxUniIdentConst}${rxModuleConsts}${scans}function lexAll(src: string): [Toks, LexErr | null] {
  const toks = toks_new(src.length);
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
    return `${renderIdTablesTS(ids, wordLid)}${lxUniIdentConst}${scans}function lexFrom(src: string, pos: number, pendingNl: boolean, flowDepth: number, toks: Toks, limit?: number): { pos: number; pendingNl: boolean; flowDepth: number; err: LexErr | null } {
  const n = src.length;
  const base = ${TL.n()};
  let err: LexErr | null = null;
${nlStateFrom}${pushFnDef}  while (pos < n && (limit === undefined || ${TL.n()} - base < limit)) {
${loopBody}
  }
  return { pos, pendingNl, flowDepth, err };
}
function lexAll(src: string): [Toks, LexErr | null] {
  const toks = toks_new(src.length);
  return [toks, lexFrom(src, 0, false, 0, toks).err];
}`;
  }
  return `${renderIdTablesTS(ids, wordLid)}${lxUniIdentConst}${scans}function lexFrom(src: string, pos: number, pendingNl: boolean, toks: Toks, limit?: number): { pos: number; pendingNl: boolean; err: LexErr | null } {
  const n = src.length;
  const base = ${TL.n()};
  let err: LexErr | null = null;
${pushFnDef}  while (pos < n && (limit === undefined || ${TL.n()} - base < limit)) {
${loopBody}
  }
  return { pos, pendingNl, err };
}
function lexAll(src: string): [Toks, LexErr | null] {
  const toks = toks_new(src.length);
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
const SUFFIX: Record<Mode, string> = { w: 'W', r: 'R', s: 'S' };
// The shape being emitted (emit option `shape`, src/shape/shape-plan.ts), for the length of one
// emitParser call; null: the CST builder, and every printed byte as without the option.
let SHAPE: ShapePlan | null = null;
// Whether the library being printed has reuse sites (parser-ir.ts SitePlan). A shape build prints
// none: a row holds a slot's span and handle, not its tag, arity and synthesized attributes, and
// _iter inserts a slot under the ones above it.
let SITES = false;
// An entry group (SitePlan.entry): the sites are the iterations of the entry repetition, and the
// entry rule alone has a recording form. Nested sites or an entry group, never both.
let ENTRY_SITES = false;
// An entry group whose iteration can leave other than one slot (EntryGroup.multi: plan B): head rows and slot rows.
let ENTRY_MULTI = false;
// The entry group's rows are the table's only rows (no nested site): the flat front end (a search on token end, rows adopted in runs).
let FLAT_SITES = false;
// Rows are keyed by the context word (SitePlan.word).
let SITE_WORD = false;
// The grammar declares goals (ParserIR.goals): a parse begins in its goal's word, so the entry group's rows are keyed
// by that word, and a test for the entry group reads a key's row id alone (entryRid).
let GOALS = false;
const entryRid = (key: string): string => (GOALS ? `(${key}! & ${(1 << SITE_WORD_SHIFT) - 1})` : key);
// The engine keeps the refused-template-piece register (a total parser of a grammar with a `cooked` template) and rows nest.
let SITE_TF = false;
// The parser has total parsing (EmitOptions.recovery): _repairs is true while a broken text is recovered (recovery-family.ts).
let TOTAL = false;
// The recovering parse of a total document records and adopts too (docs/REGIONS.md "Reuse in a broken text"): a recovery
// build of a grammar with nested sites. (A grammar with an entry group alone keeps a flat table: its recovering parse
// records nothing, as before: owed there.)
let REC_ROWS = false;
// A total document keeps a broken text's whole tree over an edit that leaves its tokens as they were (relex-family.ts relexHeld).
let STAY = false;
// A total document reads parse()'s verdict of a broken text from its first wrong token on (relex-family.ts relexStrict).
let STRICT_PART = false;
// The recording forms of a grammar with slash forms, whose sites take the extent they put aside back
// (trail.algo.ts HELD EXTENTS). The parser that has them reads the log's length in place (as SITE_CELL_TS): every frame that
// measures reads it twice.
let HOLD = false;
// The function of the entry repetition's body in its recording form (the entry group's site calls it; so does enIter).
let ENTRY_ITER = '';
// The statements of the same iteration as enIter runs it, where they are others (StepLowering.iter, alone).
let ENTRY_ALONE = '';
// The rules that can read a slash (slashReaders).
let SLASH_RULES: ReadonlySet<string> = new Set();
let ENTRY_RULE = '';
let SITE_PRATT = new Set<string>();
// A call of an operator rule from a recording form: what stands below it records in an edit's parse only. (At a document's opening those rows cost
// 2 to 6 % of it where the whole file is one wrapped function, and most are never asked for; the first edit in a statement makes them.)
let OPEN_ROWS = false;   // EmitOptions.openRows
const onEditTs = (plain: string, rec: string): string => (OPEN_ROWS ? rec : `(_ob === null ? ${plain} : ${rec})`);
let SITE_FORMS: { rules: Set<string>; shared: boolean[] } = { rules: new Set(), shared: [] };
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
/** A shape-building parser's argument of matchTemplateW: the arm that builds the template with holes (-1: none reads it). */
const tplArgTs = (tpl: number | undefined): string => (SHAPE ? `, ${tpl ?? -1}` : '');
// won: a group's arms (parser-ir.ts AltShare), of which _won names the one that matched.
const finRTs = (rule: string, key: string, b: string, save: string, won?: number[]): string => (SHAPE && won ? `finS(${SHAPE.armId(rule, 'alt0')} + _won, ${b}, ${save})` : SHAPE ? `${recsTs(SHAPE.armId(rule, key))}finS(${SHAPE.armId(rule, key)}, ${b}, ${save})` : `finR(${J(rule)}, ${b}, ${save})`);
const finPTs = (rule: string, key: string, b: string): string => (SHAPE ? `${recsTs(SHAPE.armId(rule, key))}finPS(${SHAPE.armId(rule, key)}, ${b})` : `finP(${J(rule)}, ${b})`);
function tsSteps(ids: LexIdPlan, m0: Mode, entry = false): StepLowering {
  // The entry rule's recording form of an entry group: the building form, its own repetition's body a site.
  if (entry) {
    // (with nested sites the iteration's own calls are the recording forms: its rows hold theirs)
    const W = tsSteps(ids, FLAT_SITES ? 'w' : 's');
    return { ...W, inner: () => W, iter: (body, gid, alone) => {
      const f = ENTRY_ITER = /^([A-Za-z_$][\w$]*)\(\)$/.exec(body)?.[1] ?? lift(ids, `return ${body};`);
      if (alone !== body) ENTRY_ALONE = `const lm = _lg.length; return ${alone};`;
      return `_site(${f}, ${gid}${FLAT_SITES ? '' : ', true'})`;
    }, ...(HOLD ? { undone: (name, call) => (SLASH_RULES.has(name) ? `(${call} || lgBack(lm))` : call) } : {}) };
  }
  // Recording ('s') is the building form 'w' in everything but what `rec` selects below.
  const rec = m0 === 's', m: 'w' | 'r' = rec ? 'w' : m0;
  const S = SUFFIX[m];
  // A body as a function: a body that is one call of a function without arguments is that function
  // (no wrapper around it: a wrapper is a call more per attempt), any other is lifted.
  const bare = /^([A-Za-z_$][\w$]*)\(\)$/;
  const fn = (cond: string) => bare.exec(cond)?.[1] ?? lift(ids, `return ${cond};`);
  // A marked body in recording form: the combinator undoes the child stack when the body fails; the
  // body itself puts the table's length back (the combinators are the building form's).
  const fnM = (cond: string, mk: MarkForm) => (rec && mk === 'full' ? lift(ids, `const tm = _tn; if (${cond}) return true; _tn = tm; return false;`) : fn(cond));
  // (a body that holds no counted call: its frame counts nothing, as the other targets' frames of this mark)
  const leaves = (mk: MarkForm): string => (KEPT_TS && mk === 'leaves' ? 'L' : '');
  const L: StepLowering = {
    ids, form: { own: '_form', high: '(_form & -4)', acc: '_accF' }, builds: m === 'w', ...(rec ? { records: SITE_FORMS } : {}),
    inner: () => L,
    shared: (id, r) => `sub${id}${r ? 'S' : S}()`,
    lit: (lid) => `matchLit${S}(${lid})`,
    comp: (lid) => `_matchComp(${lid})`,
    tok: (kid) => `matchTok${S}(${kid})`,
    // Recognized, an interpolated template runs its building matcher and its node is dropped.
    template: (hole, site, tpl) => (m === 'r' ? `_drop(_n, matchTemplateW(${site}, parse${hole}W${tplArgTs(tpl)}))` : `matchTemplateW(${site}, parse${hole}W${tplArgTs(tpl)})`),
    ...(m === 'w' && (!rec || REC_MEMO_TS) ? { fmemo: (id: number, cond: string) => (rec ? memoRecTs(id, cond) : memoFnTs(ids, id, cond)) } : {}),
    level: rec ? (call) => levelTs(call) : levelTs,
    ...(KEPT_TS && !rec ? { went: KEPT_TS.counted.list } : {}),
    rule: (name, r) => (r && SITE_PRATT.has(name) ? onEditTs(`parse${name}W()`, `parse${name}S()`) : `parse${name}${r ? 'S' : S}()`),
    // A reuse site (the recording form): the old row adopted, or the rule's recording form called and its node's row made.
    ...(rec ? { site: (name: string, rid: number, run?: boolean) => `_site(parse${name}S, ${rid}, ${run === true})` } : {}),
    acc: (call, mask) => `(${call} && _accK(${mask}))`,
    accSep: () => '_accS()',
    // A demand twin's Pratt child (DemandIR): the position is read before the call (arguments run left to right).
    dfix: (call) => `_dfix(pos, ${call})`,
    // (what a match of no token left: a shape's markers of a `sep`'s empty items)
    moved: (cond) => `${lift(ids, SHAPE && m === 'w' ? `const q = pos, c = _n; if (!(${cond})) return false; if (pos > q) return true; _n = c; return false;` : `const q = pos; return (${cond}) && pos > q;`)}()`,
    some: (cond, more) => `${lift(ids, SHAPE && m === 'w' ? `const q = pos, c = _n; if (!(${cond})) return false; if (pos > q) return ${more}; _n = c; return true;` : `const q = pos; return (${cond}) && (pos === q || ${more});`)}()`,
    assignTarget: (mask, since) => (PLACE ? `((_form & ${mask}) !== 0 || untake(${since}))` : `(_form & ${mask}) !== 0`),
    accRun: (cond, f) => `_accEnd(_accSwap(${f.init}), ${cond}, ${f.low}, ${f.last})`,
    // Recognized, a Pratt rule runs its building form and its node is dropped (ParserIR.forms).
    ruleBp: (name, bp) => (m === 'r' ? `_drop(_n, ${name}_bpW(${bp}))` : rec && SITE_FORMS.rules.has(name) ? onEditTs(`${name}_bpW(${bp})`, `${name}_bpS(${bp})`) : `${name}_bpW(${bp})`),
    // A clean body (Step.clean) is attempted without a mark (starC / sepByC; an opt's attempt is the body
    // itself). A body that fails with leaves only (MarkForm 'leaves') takes the full mark: this target's
    // mark is already the position and the stack height (`_n`, its scratch list); it has no builder checkpoint.
    star: (body, g, mk) => `star${g === null ? '' : 'In'}${mk === 'none' ? 'C' : S}${leaves(mk)}(${g === null ? '' : `${g}, `}${fnM(body, mk)})`,
    opt: (body, mk, guarded) => (mk !== 'none' ? `opt${S}${leaves(mk)}(${fnM(body, mk)})` : guarded ? `${body} || true` : `(${body} || true)`),
    sep: (elem, delim, mk) => `sepBy${mk === 'none' ? 'C' : ''}${S}${leaves(mk)}(${fnM(elem, mk)}, ${delim})`,
    altlit: (lids) => `altLit${S}(${liftConst(ids, `[${lids.join(', ')}]`)})`,
    look: (id) => `look${id}()`,
    ahead: (set, is) => `ahead(${set}, ${is})`,
    second: (set) => `secondIn(${set})`,
    ctxWord: () => 'ctxWord()',
    sameLine: (flag) => `${lift(ids, flag === undefined ? `const t = peek(); return ${T.some('t')} && !${T.nl('t')};` : `const t = peek(); return ${T.some('t')} && (${T.fl('t')} & ${flag}) === 0;`)}()`,
    adjacent: () => 'adjacent()',
    follow: (open, close, set) => `follow(${open}, ${close}, ${set})`,
    retag: (sig, open) => `retag(${sig}, ${open})`,
    recode: (text, open, close) => `recode(${text}, ${open}, ${close})`,
    passed: () => 'cfmPassed()',
    cutAt: (x) => `cutAt(${x})`,
    when: (mask, val) => `((_ctx & ${mask}) === ${val})`,
    goalWhen: (mask, val) => `((_gw & ${mask}) === ${val})`,
    mk: (cond) => `const _m = _mk; const _r = (${cond}); _mk = _m; return _r;`,
    mkTest: (op) => `_mk${op[0]!.toUpperCase()}${op.slice(1)}()`,
    inPlace: (_kind, stmts) => `${lift(ids, stmts)}()`,
    ret: (cond) => `return ${cond};`,
    ctx: (keep, set, cond) => `const _c = _ctx; _ctx = ${ctxWord(keep, set, '_c')}; const _r = (${cond}); _ctx = _c; return _r;`,
    // A branch that fails clean (Step.clean) has nothing to undo: no frame.
    branch: (cond, clean, went) => (clean ? `{ if (${cond}) return true; }` : branchTs(cond, m0, went)),
    tokenIs: (by, id, choice) => `${T[by](choice ? '_ft' : 't')} === ${id}`,
    peekChoice: 'const _ft = peek(); ',
    guarded: (test, branch) => `if ${test} ${branch}`,
    choice: (tries, total) => `${tries.join(' ')}${total ? '' : ' return false;'}`,
    // A shared prefix's suffixes (parser-ir.ts AltShare): the best's children stay at c; a branch
    // that beats it is moved down over them, one that does not is dropped.
    longest: (branches, went) => m === 'w'
      ? rec
      // Recording: the winner's rows move down over the rows of the suffix it beat, as its slots do (tested on the rows themselves).
      ? `const p = pos, c = _n, ct = _tn; let e = -1; ${branches.map((b) => `{ const d = _n, tm = _tn; if (${b} && pos > e) { if (d !== c) { _hs.copyWithin(c, d, _n); _sp.copyWithin(c * _SW, d * _SW, _n * _SW); _n = c + _n - d; } _rowsDown(ct, tm); e = pos;${PLACE ? ' unread(p);' : ''} } else { _n = d; _tn = tm;${PLACE ? ' back(p); }' : ' } back(p);'} }`).join(' ')} if (e < 0) return false; pos = e; return true;`
      : `const p = pos, c = _n; let e = -1; ${branches.map((b, i) => `{ const d = _n; if (${b} && pos > e) { if (d !== c) { _hs.copyWithin(c, d, _n); _sp.copyWithin(c * _SW, d * _SW, _n * _SW); _n = c + _n - d; } e = pos; ${PLACE ? `${readTs(went[i]!, 'p')} } else { _n = d; ${goneTs(went[i]!, 'p')} }` : `} else _n = d; ${goneTs(went[i]!, 'p')}`} }`).join(' ')} if (e < 0) return false; pos = e; return true;`
      : `const p = pos; let e = -1; ${branches.map((b, i) => (PLACE ? `if (${b} && pos > e) { e = pos; ${readTs(went[i]!, 'p')} } else ${goneTs(went[i]!, 'p')}` : `if (${b} && pos > e) e = pos; ${goneTs(went[i]!, 'p')}`)).join(' ')} if (e < 0) return false; pos = e; return true;`,
    predictive: (arms) => `const t = peek(); ${arms.map((a) => `if ${a.test} ${a.branch}`).join(' else ')} return false;`,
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
      const won = (x: string) => (s.won !== undefined ? `(${x} && (_won = ${s.won}, true))` : x);
      if (s.mark === undefined) return won(rec(tagged));
      return won(rec(s.thread ? `_iterT(${s.mark}, ${fn(tagged)}, ${s.thread.next}, ${s.thread.k})` : `_iter(${s.mark}, ${fn(tagged)})`));
    } } : {}),
  };
  return L;
}
const stepCond = (s: Step, ids: LexIdPlan, m: Mode): string => stepExpr(s, tsSteps(ids, m));
// The low bits of a form (FORM_LOW), in a grammar with target contexts; the form itself otherwise.
const lowTs = (ir: { assignTargets?: AssignTargetsIR }, f: string): string => (ir.assignTargets ? `(${f} & 3)` : f);

// ParserIR.lookaheads, one function each, in recognize form (ParserIR.forms): whether the body
// matches here; it undoes the position (a Pratt rule it runs leaves nothing behind: its node is
// dropped).
function lookFns(ir: ParserIR, ids: LexIdPlan): string {
  // (with the place: what a lookahead read nobody took, so it notes nothing (unread) and puts `far` back, but where it says what is
  // wanted and refuses: how far it matched counts then)
  const undo = (body: Step[], id: number): string => { const w = looksWanted(ir, id) && !looksOne(body); return !PLACE ? undoTs('r') : `${w ? 'if (!m) { back(sp); return m; } ' : ''}${looksFlat(body) ? '' : 'far = f; '}unread(sp);`; };
  const held = (body: Step[]): boolean => keepsReach(ir) && !looksFlat(body);
  return ir.lookaheads.map((body, id) => `function look${id}(): boolean { ${ckptTs('r')}${PLACE && !looksFlat(body) ? ' const f = far;' : ''}${held(body) ? ' looking++;' : ''} const m = ${allOf(body.map((x) => stepCond(x, ids, 'r')))};${held(body) ? ' looking--;' : ''} ${wentTs(KEPT_TS?.counted.list(body) ?? false, 'sp')}${undo(body, id)} return m; }\n`).join('');
}

// ParserIR.shared, one function per form it is printed in (ParserIR.forms): the step, run against
// the caller's children (building: the child stack; recognized, none). It undoes nothing: a failed
// step leaves what it advanced and appended for the construct around its site to undo, as the
// inlined step did.
function sharedFns(ir: ParserIR, ids: LexIdPlan, m: Mode): string {
  const has = m === 'r' ? ir.forms.recognizeShared : ir.forms.buildShared;   // 's': the building ones that have a recording form
  return ir.shared.map((s, id) => (has[id] && (m !== 's' || SITE_FORMS.shared[id]) ? `function sub${id}${SUFFIX[m]}(): boolean { ${stepStmts(s, tsSteps(ids, m))} }\n` : '')).join('');
}

// A rule in recognize form (ParserIR.forms): whether it matches here, advancing past it. An rd
// rule has rdRuleW's control flow building nothing: its longest match compares end positions only
// (a tie only chooses which node, and none is built). A Pratt rule runs its building form and
// drops the node.
function ruleR(r: RdRule | PrattRule, ir: ParserIR, ids: LexIdPlan): string {
  if (r.kind === 'pratt') return `function parse${r.name}R(): boolean { return _drop(_n, parse${r.name}W()); }`;
  const k = ir.memo?.findIndex((x) => x === r.name) ?? -1;
  if (k < 0) return ruleShell(r, ir, ids, tsRules(r, ids, 'r'));
  // A kept rule (ParserIR.memo): its recognizer runs through _memo.
  return `function parse${r.name}R(): boolean { return _memo(${k}, parse${r.name}Run); }\n${ruleShell(r, ir, ids, tsRules(r, ids, 'r', `parse${r.name}Run`))}`;
}
// A rule's pick function (parser-ir.ts pickShell), over its recognize form: -2 no pair live, else
// the winner of its candidates (-1: none), the live frame entered (the caller leaves it: _pkDepth).
function pickTs(r: RdRule, ids: LexIdPlan): string {
  return pickShell(r, ids, tsRules(r, ids, 'r'), {
    fn: (lines) => `function pick${r.name}(): number {\n${lines.join('\n')}\n}`,
    open: '  const save = pos;\n  let bestPos = save, pi = -1;\n  const _ft = peek();',
    live: (alts) => `  if (${T.none('_ft')} || !(${alts.map((c) => (c.length ? `(${c.join(' && ')})` : 'true')).join(' || ')})) return -2;\n  _pickIn();`,
    cand: (i, cond, went) => `{ if (${cond} && (pos > bestPos || pos === bestPos && ${i} < pi)) { bestPos = pos; pi = ${i}; ${PLACE ? `${readTs(went, 'save')} } else ${goneTs(went, 'save')}` : `} ${goneTs(went, 'save')}`} }`,
    close: '  return pi;',
  });
}
// Recognize, then build (parser-ir.ts markPicks): the cells of the kept ends of the rules in ParserIR.memo
// (pick.algo.ts), the token list they were found over, the epoch and the live frames' depth (_pickIn).
function memoRuntimeTs(ir: ParserIR): string {
  const n = ir.memo?.length ?? 0;
  if (n === 0) return '';
  const w = pickCells(ir);
  return `let _mm = new Int32Array(0);
let _mmToks: Toks = toks;${hasRebind(ir) ? '\nlet _mmN = -1;   // the count the matches were found over (a capped operand: fewer; a re-lex: none)' : ''}
let pkEpoch = 0, _pkDepth = 0;
function _pickIn(): void { if (_pkDepth++ === 0 || _mmToks !== toks${hasRebind(ir) ? ' || _mmN !== _te' : ''}) { _mmToks = toks;${hasRebind(ir) ? ' _mmN = _te;' : ''} if (pkEpoch === ${pickEpochEnd(ir)}) { _mm.fill(0); pkEpoch = 0; } pkEpoch++; } }
function mmGet(at: number): number { return _mm[at]!; }
function mmPut(at: number, v: number): void { _mm[at] = v; }${inKey(ir, 'picks', 'word') ? '\nfunction mmCtx(): number { return _ctx; }' : ''}
${emitPickFamily(tsLowering, ir)}
function _memo(k: number, run: () => boolean): boolean {
  if (_pkDepth === 0 || _mmToks !== toks${hasRebind(ir) ? ' || _mmN !== _te' : ''}) return run();
  const at = (pos * ${n} + k) * ${w};
  if (at >= _mm.length) { const g = new Int32Array((${T.n()} + 1) * ${n * w}); g.set(_mm); _mm = g; }
  const h = pickHit(at);
  if (h >= 0) return h > 0;
  const ml = maxLook, b = pickLend();
  maxLook = 0;
  const ok = run();
  pickKeep(at, ok, ml, b);
  return ok;
}
`;
}

/** An rd rule in building form, over the child stack. It returns whether it matched;
 *  matched, its node is the one slot it left on the stack (at the height `b` it found), else the
 *  stack is back at `b`. */
function rdRuleW(r: RdRule, ir: ParserIR, ids: LexIdPlan, m: 'w' | 's' = 'w'): string {
  return ruleShell(r, ir, ids, tsRules(r, ids, m));
}

// The TS spelling of an rd rule's shell (parser-ir.ts, ruleShell) in form m: building ('w')
// keeps the child stack's height `b` beside the position and finishes the node (finR); a candidate
// that wins is moved down to `b` over the best it beat (candTs).
function tsRules(r: RdRule, ids: LexIdPlan, m: Mode, fnName = `parse${r.name}${SUFFIX[m]}`): RuleLowering {
  const w = m !== 'r', rec = m === 's';
  // A rule of the target closure (RdRule.altForm) returns its winning arm's form in _form.
  const setForm = (form: string | null) => (form === null ? '' : ` _form = ${form};`);
  return {
    steps: tsSteps(ids, m, rec && ENTRY_SITES && r.name === ENTRY_RULE),
    fn: (lines) => `function ${fnName}(): boolean {\n${lines.join('\n')}\n}`,
    ind: '  ',
    noTokens: `${T.n()} === 0`,
    ifThen: (test, then) => `if (${test}) ${then}`,
    accept: (i, form) => (w ? `{ ${finRTs(r.twinOf ?? r.name, `alt${i}`, 'b', 'save')};${setForm(form)} return true; }` : 'return true;'),
    open: (clean) => (w ? `  const save = pos, b = _n${rec && !clean ? ', tn = _tn' : ''};` : '  const save = pos;'),
    peekOrFail: `  const t = peek(); if (${T.none('t')}) return false;`,
    armJoin: ' ',
    fail: (clean, went) => (w ? (clean ? '  return false;' : `  ${goneTs(went, 'save')} _n = b;${rec ? ' _tn = tn;' : ''}\n  return false;`) : `  ${goneTs(went, 'save')}\n  return false;`),
    // Recording: t0 is the table's length at the frame's open; a winner's rows move down over the rows of the best it beat (candTs).
    openBest: (l) => (w ? `  const save = pos, b = _n${rec ? ', t0 = _tn' : ''};\n  let bestPos = save${biTs(l)}${l.forms ? ', bfm = 0' : ''};` : '  const save = pos;\n  let bestPos = save;'),
    peekOpt: '  const _ft = peek();',
    memo: m === 'w' || (rec && REC_MEMO_TS),
    cand: (c, form) => candTs(c, m, `${finRTs(r.twinOf ?? r.name, `alt${c.i}`, 'c', 'save', c.won)}; _keep(b, c); bestPos = pos;${bestMark(c)}${form === null ? '' : ` bfm = ${form};`}`),
    guard: (g, keyed, stmt) => { const c = guardCond(g, '_ft', keyed); return ifTs(c.length && !keyed && !c.some((x) => /^(inSet|inCtxWords|secondIn|nthIn)\(/.test(x)) ? [T.some('_ft'), ...c] : c, stmt); },
    dispatch: dispatchTsL('_ft'),
    closeBest: (forms) => w ? `  pos = bestPos;${forms ? '\n  _form = bfm;' : ''}\n  return _n !== b;` : '  pos = bestPos;\n  return bestPos > save;',
    commitPeek: '  const _ft = peek();',
    guardConds: (g) => guardCond(g, '_ft', false),
    committed: (conds, body) => commitTs(conds, body, 'return false;'),
    commit: ({ i, cond, undo, nullable, site, went, won }, form) => (w
      ? `{ const s = pos, b = _n${rec && undo ? ', tm = _tn' : ''};${memoOpenTs(site)} if (${memoCondTs(site, cond, 's')}${nullable ? ' && pos > s' : ''}) { ${finRTs(r.twinOf ?? r.name, `alt${i}`, 'b', 's', won)};${setForm(form)} return true; }${undo ? ` ${goneTs(went, 's')} _n = b;${rec ? ' _tn = tm;' : ''}` : ''} }`
      : `{ ${undo ? 'const s = pos; ' : ''}if (${cond}${nullable ? ' && pos > s' : ''}) return true;${undo ? ` ${goneTs(went, 's')}` : ''} }`),
    commitFail: '{ return false; }',
    commitSw: commitSwTs('_ft'),
    pick: w ? {
      frame: (cases, walk) => `  const pi = pick${r.name}();\n  if (pi !== -2) {\n  switch (pi) {\n${cases.map((c) => `  case ${c.i}: ${c.stmt} break;`).join('\n')}\n  }\n  _pkDepth--;\n  } else {\n${walk}\n  }`,
    } : null,
  };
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
  const off = gated.map((p) => `(${T.lid('t')} === ${p.lid} && (_ctx & ${p.when!.mask}) !== ${p.when!.val})`).join(' || ');
  return gated.length ? `(${off} ? undefined : ${r.name}_PRE[${T.lid('t')}])` : `${r.name}_PRE[${T.lid('t')}]`;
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
// A NUD that matched nothing: the state its frame leaves when no arm won (prattRuleW's nudClose).
const NUD_FAIL_TS = '{ return nudNone(); }';
function prattRuleW(r: PrattRule, ir: ParserIR, ids: LexIdPlan, m: 'w' | 's' = 'w'): string {
  // (rec: the recording form: the row table's length kept where an attempt is undone and the parse goes on, or where a rule that fails clean
  // fails. Where an operator refuses its operand it is left to the callers: parser-ir.ts cleanRules.)
  const rec = m === 's', X = rec ? 'S' : 'W', keepT = rec ? ' const tn = _tn;' : '', undoT = rec ? ' _tn = tn;' : '', down = rec ? '_rowsDown(t0, tn); ' : '', dropT = rec ? '{ _n = c; _tn = tn; }' : '_n = c;';
  // (a parse that records rows keeps no call: candmemo.algo.ts cfmOn)
  const tplLv: typeof tplLvTs = rec ? (on, _r, _k, _s, call) => lvTs(on, call) : tplLvTs;
  // Slash forms (trail.algo.ts): a rule that reaches a read hooks its NUD candidates (candTs) and puts
  // the log back when its NUD fails.
  const sl = slashReaders(ir)?.rules.has(r.name) ?? false;
  // The postfix and binary nodes' forms (parser-ir prattForms); lf masks the low bits.
  const F = prattForms(r, ir, ids);
  const lf = (f: string) => lowTs(ir, f);
  // The operators a target context reads are a ternary chain behind the table's test bit.
  const B = binaryForms(F, {
    is: (flag) => `(info & ${flag}) !== 0`, clear: (mask) => `(info & ${mask}) === 0`, strict: TOTAL ? '!_repairs' : null, low: lf, left: 'form', right: '_form', eq: '===', ne: '!==',
    test: F.test === 'left' ? `(${F.leftOps.map((o) => `opLid === ${o.lid} ? ${o.ctx ? `(form & ${o.ctx}) !== ${o.ctx}` : 'false'} : `).join('')}${lf('form')} !== 0)`
      : `(${lf('form')} !== 0 || (form & ${F.defer}) !== 0 && !${r.name}_demand(opLid, form, p0, pos))`,
    keep: `((info & ${OP_ROW.test}) !== 0 ? ${F.keep.map((o) => `opLid === ${o.lid} ? form & ${o.acc} : `).join('')}0 : 0)`,
    dem: `((info & ${OP_ROW.test}) !== 0 && (${F.dem.map((l) => `opLid === ${l}`).join(' || ')}) ? ${F.demForm} : 1)`,
    skip: `(info >>> ${OP_ROW.skipShift} & 2)`,
  });
  const preCap = prefixCapTest(r, 'minBp', 'pbp');
  // A NUD arm that won: its node at slot c finished (`fin`), _keep moves it over the best it beat.
  const won = (c: NudCand, fin: string) => `${fin}; _keep(b, c); bestPos = pos;${bestMark(c)} bf = ${c.form}; bt = ${c.tail}; bc = ${c.capped};`;
  const seqFin = (c: NudCand) => finRTs(r.name, `nud${c.i}`, 'c', 'save'), leafFin = (c: NudCand) => finPTs(r.name, `nud${c.i}`, 'c');
  // A committed arm's state (NudState), set as it returns.
  const setNud = (s: NudState) => `${s.capKept ? '' : ` _capped = ${s.capped};`} _form = ${s.form}; _tail = ${s.tail};`;
  const L: PrattLowering = {
    steps: tsSteps(ids, m),
    bare: tsSteps(ids, 'w'),
    ifAll: ifTs,
    kidIs: (k) => `${T.kid('t')} === ${k}`,
    lidIs: (l) => `${T.lid('t')} === ${l}`,
    capBelow: (bp) => `minBp < ${bp}`,
    nudGuard: (g, keyed) => guardCond(g, 't', keyed),
    capped: '_capped',
    best: BEST_TS,
    reachable: (o, c) => `(bestPos <= save + 1 || !closesBefore(${o}, ${c}, bestPos))`,
    leafEnd: 'save + 1',
    nudLeaf: (c) => `{ const c = _n; leafSlotW(tok_kind(t), t); pos++; ${won(c, leafFin(c))} ${PLACE ? 'pos = save;' : 'back(save);'} }`,
    tplCooked: `tplCooked(${ir.tpl ? tlen(ir.tpl.open) : 0})`,
    nudTpl: (c, hole, ck, w) => `  if (${T.kid('t')} === ${kidOf(ids, '$templateHead')}) { const c = ${markTs(c)}; ${w === null ? '' : `const _c = _ctx; _ctx = ${ctxWord(w.keep, w.set, '_c')}; const _m = ${tplLv(r.lv?.nudTpl, hole, ck ? 'cooked' : 'template', c.site!, `matchTemplateW(${c.site}, parse${hole}W${tplArgTs(SHAPE?.nudTemplates.get(SHAPE.armId(r.name, `nud${c.i}`)))}${ck ? ', true' : ''})`)}; _ctx = _c; `}if (${w === null ? tplLv(r.lv?.nudTpl, hole, ck ? 'cooked' : 'template', c.site!, `matchTemplateW(${c.site}, parse${hole}W${tplArgTs(SHAPE?.nudTemplates.get(SHAPE.armId(r.name, `nud${c.i}`)))}${ck ? ', true' : ''})`) : '_m'} && ${beatsTs(c)}) { ${won(c, leafFin(c))} } else _n = c; ${leaveTs(c.went, backTs(c), 'save')} }`,
    nudSeq: (c) => candTs(c, m, won(c, seqFin(c))),
    // (first at its key: its slot c is the list's b, as a committed arm's; parser-ir.ts cutsFirst)
    // (with the trail: the committed arm that matched is settled and kept, its mark popped: won(true, ..))
    nudCut: (c) => `{ const c = ${markTs(c)}, pc = cutHit; cutHit = false;${keepT}${memoOpenTs(c.site)} const ok = ${memoCondTs(c.site, c.cond, 'save', 'cfmEndCut')}; const h = cutHit; cutHit = pc;
    if (h) { if (ok) { ${c.slash ? 'won(true, bestPos, _mks.pop()!); ' : ''}${seqFin(c)};${setNud(c)} return true; }${droppedTs()} ${leaveTs(c.went, backTs(c), 'save')} _n = b;${rec ? ' _tn = t0;' : ''} return nudNone(); }
    if (ok && ${beatsTs(c)}) { ${won(c, seqFin(c))}${PLACE ? ` ${readTs(c.went, 'save')} } else { _n = c;${undoT} ${goneTs(c.went, 'save')} }` : ` } else ${dropT} ${leaveTs(c.went, backTs(c), 'save')}`} }`,
    prefixForm: `${r.name}_PRE_FORM[${T.lid('t')}]!`,
    prefix: (c, commit) => { const back = leaveTs(c.went, commit ? 'back' : backTs(c), 'save'); return `${commit ? '' : '  '}{ const pbp = ${preLookupTs(r, ids)};
    if (pbp !== undefined${preCap && ` && ${preCap}`}) {
      ${commit ? 'const save = pos, b = _n;' : `const c = ${markTs(c)};${keepT}`}
      leafSlotW('$operator', t);
      pos++;
      if (${lvTs(r.lv?.prefix, rsCall(r.name, 'operand', `${r.name}_bp${X}(pbp)`), rec ? undefined : { kind: 'power', rule: r.name, recognized: false, bp: 'pbp' })}) {
        if (${lf('_form')} !== 0 && ${r.name}_PRE_TGT.has(${T.lid('t')})) {${commit ? '' : droppedTs()} ${back} _n = b; _capped = false; return false; }
        ${commit ? `${finPTs(r.name, `nud${c.i}`, 'b')}; _form = ${c.form}; _tail = ${c.tail}; _capped = ${c.capped}; return true;`
        : `if (${beatsTs(c)}) { ${down}${won(c, leafFin(c))} } else ${dropT}`}
      }${commit ? '' : ` else ${dropT}`}
      ${back}${commit ? ' _n = b;' : ''}
    } }`; },
    dispatch: dispatchTsL('t'),
    // A committed arm (parser-ir.ts Commit) leaves what the frame's close would: its node (the
    // one slot at b), form, tail and capped flag; failing, no node and the frame's empty state.
    committed: (conds, body, returns) => commitTs(conds, body, NUD_FAIL_TS, returns),
    commitLeaf: (i, s) => `{ const b = _n; leafSlotW(tok_kind(t), t); pos++; ${finPTs(r.name, `nud${i}`, 'b')}; _form = ${s.form}; _tail = ${s.tail}; return true; }`,
    commitSeq: (c) => `{ const s = pos, b = _n;${c.undo ? keepT : ''}${memoOpenTs(c.site)} if (${memoCondTs(c.site, c.cond, 's')}${c.nullable ? ' && pos > s' : ''}) { ${finRTs(r.name, `nud${c.i}`, 'b', 's')};${setNud(c)} return true; }${c.undo ? ` ${goneTs(c.went, 's')} _n = b;${undoT}` : ''} }`,
    commitFail: NUD_FAIL_TS,
    nudEnd: '}',
    commitSw: commitSwTs('t'),
    // (at the heads: what the commit switch's own case would save here is not measured; the Go target: +0.6% of a parse)
    demand: { inSwitch: false, nud: (test, bp) => `  if ((${test}) && demand(1)) return ${r.name}_nud${X}(${bp ? 'minBp' : ''});`, led: (kid) => `    if (${T.kid('t')} === ${kid} && demand(0)) continue;` },
    led: {
      tailOpen: '!tailClosed',
      lbpAbove: (lbp) => `${lbp} > minBp`,
      sameLine: `!${T.nl('t')}`,
      notLeftLeaf: (words) => `!${liftConst(ids, J(words))}.includes(headLeafTextW(b))`,
      when: (mask, val) => `(_ctx & ${mask}) === ${val}`,
      ifAll: (parts) => (parts.length ? `if (${parts.join(' && ')}) ` : ''),
    },
    ledArm: (i, cond, form, closes, exit, _clean, capsFromTail, site, went) => {
      // Matched: the node over the left operand; capped by its trailing operand, it returns at once (as `binary`).
      const ok = `${finPTs(r.name, `led${i}`, 'b')};${capsFromTail ? ` if (_capped) { _form = ${form}; return true; }` : ''} form = ${form};${closes ? ' tailClosed = true;' : ''} continue ledLoop;`;
      return `{${rsOf(r.name) ? `\n      ${rsCheck(r.name, J(rsOf(r.name)!.leds[i] ?? false), 'pos')}` : ''}
      const ledSave = pos;${keepT}${memoOpenTs(site)}
      if (${memoCondTs(site, cond, 'ledSave')}) { ${ok} }
      ${goneTs(went, 'ledSave')} _n = b + 1;${undoT}${exit ? ' break ledLoop;' : ''}
    }`;
    },
    alike: { open: (guarded) => (guarded ? 'let sl = -1; ' : `const sl = ${SLASH_TS ? '_lg.length' : '0'}; `), note: `sl = ${SLASH_TS ? '_lg.length' : '0'}; `, retry: 'cfmRetry(sl)' },
    rebind: (p) => `${p.open} && rbLed(${rbSite(ids, [p.open, p.operand, p.sep, p.rest])}, ${p.sepLid}, 0)`,
    opRow: `    const row = ${r.name}_ROW[${T.lid('t')}]!;`,
    // on the row's dense led index (cases 1..k)
    ledSwitch: (cases) => `    switch (row >>> ${OP_ROW.ledShift}) {
${cases.map((c) => `      case ${c.idx}:\n${c.arms.map((a) => `      ${a}`).join('\n')}${c.leaves ? '' : '\n        break;'}`).join('\n')}
    }`,
    postfixToks: (kids) => `    switch ${T.kid('t')} {
${kids.map((k) => `      case ${k}:
        if (!tailClosed) { leafSlotW(tok_kind(t), t); pos++; ${finPTs(r.name, F.postTok(k).key, 'b')}; form = ${F.postTok(k).form}; continue ledLoop; }
        break;`).join('\n')}
    }`,
    postfixTpl: (hole, site) => `
    if (!tailClosed && ${T.kid('t')} === ${kidOf(ids, '$templateHead')}) { if (${tplLv(r.lv?.postfixTpl, hole, 'template', site, `matchTemplateW(${site}, parse${hole}W${tplArgTs(SHAPE?.nudTemplates.get(SHAPE.armId(r.name, F.tpl.key)))})`)}) { ${finPTs(r.name, F.tpl.key, 'b')}; form = ${F.tpl.form}; continue ledLoop; } }`,
    // a postfix lbp of 0 is no postfix operator (minBp >= 0)
    postfixOp: `    if ((row & ${OP_ROW.bpMask << OP_ROW.postShift}) !== 0 && (row >>> ${OP_ROW.postShift} & ${OP_ROW.bpMask}) > minBp && !tailClosed${r.postfixSameLine ? ` && !${T.nl('t')}` : ''}) {
      if (${lf('form')} !== 0 && (row & ${OP_ROW.postTgt}) !== 0) { _n = b; return false; }
      leafSlotW('$operator', t); pos++; ${finPTs(r.name, 'postop', 'b')}; tailClosed = true; form = ${F.post}; continue;
    }`,
    noBinary: `    break;
  }`,
    // the composite read (_opLid) only at a lead lid (the row's lead bit); an lbp of 0 is no operator
    binary: `${ids.gtComps.length === 0 ? `    const opLid = ${T.lid('t')}, info = row; _opN = 1; _opEnd = ${T.end('t', 'pos')};` : `    let opLid = ${T.lid('t')}, info = row;
    if ((row & ${OP_ROW.lead}) !== 0) { opLid = _opLid(t); info = ${r.name}_ROW[opLid]!; } else { _opN = 1; _opEnd = ${T.end('t', 'pos')}; }`}
    if ((info & ${OP_ROW.bpMask}) <= minBp) break;
    if (${B.refuse}) { _n = b; return false; }
    const ledSave = pos;${keepT}
    opLeafW(t, opLid);
    pos += _opN;${rsOf(r.name) ? `
    { const lv = ${(() => { const bn = rsOf(r.name)!.bin; return 'fn' in bn ? `${bn.fn}(b, 0, 0)` : J(bn.c); })()}; ${rsCheck(r.name, 'lv', 'ledSave').replace(/\}$/, ' _opLid(t); opLeafW(t, opLid); pos += _opN; }')} }` : ''}
    if (!${lvBinTs(r.lv?.binary, 'info', rsCall(r.name, 'right', `${r.name}_bp${X}(info >>> ${OP_ROW.rbpShift} & ${OP_ROW.bpMask})`), rec ? undefined : { kind: 'power', rule: r.name, recognized: false, bp: `(info >>> ${OP_ROW.rbpShift} & ${OP_ROW.bpMask})` })}) { back(ledSave); _n = b + 1;${undoT}${B.once ? ` if (${B.once}) { _capped = true; _form = form; return true; }` : ''} break; }${B.refuseRight ? `
    if (${B.refuseRight}) { ${goneTs(!rec, 'ledSave')} _n = b; return false; }` : ''}
    ${finPTs(r.name, 'bin', 'b')};
    if (_capped) { _form = ${B.form}; return true; }
    form = ${B.form};${prattTail(r) === 'none' ? '' : ' tailClosed = true;'}
  }`,
    entry: (bp) => `${rec ? '' : tsPrattOpTables(r, ids)}
function parse${r.name}${X}(): boolean {
  return ${r.name}_bp${X}(${bp ? '0' : ''});
}`,
    bpOpen: (label, nudBp, bp, tail) => `function ${r.name}_bp${X}(${bp ? 'minBp: number' : ''}): boolean {
  const b = _n${sl ? ', m = _lg.length' : ''};${rsOf(r.name) ? ' const p0 = pos; let nr = 0;' : F.dem.length ? ' const p0 = pos;' : ''}
  if (!${r.name}_nud${X}(${nudBp ? 'minBp' : ''})) ${sl ? '{ if (_lg.length > m) undo(m); return false; }' : 'return false;'}
  let form = _form;
  if (_capped) return true;   // an assignment-level arrow admits no led${tail === 'none' ? '' : `
  ${tail === 'reassigned' ? 'let' : 'const'} tailClosed = _tail;`}
  ${label ? 'ledLoop: ' : ''}for (;;) {
    const t = peek();
    if (${T.none('t')}) break;${rsOf(r.name) ? '\n    if (pos === _stop) break;' : ''}`,
    bpClose: `${rsOf(r.name) ? `  ${rsCheck(r.name, `_iv[${rsOf(r.name)!.k}]`, 'pos')}\n` : ''}  _capped = false;
  _form = form;
  return true;
}`,
    nudEnter: (bp) => `function ${r.name}_nud${X}(${bp ? 'minBp: number' : ''}): boolean {
  _capped = false;
  const t = peek();
  if (${T.none('t')}) return false;`,
    nudOpen: (l) => `  const save = pos, b = _n${rec ? ', t0 = _tn' : ''};
  let bestPos = save${biTs(l)}, bf = 0, bt = false, bc = false;`,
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
// The mixfix operand re-bind (rebind-family.ts, the one `rbLed`): each led that has one is a site,
// its four steps (connector, operand, L2, the rest) the cases of `rbStep`. The engine's part: a mark
// is the position and the child stack's height, the cap `toks` sliced and put back (linear, on the
// failure path only), rbLed's memo an Int32Array of 5 ints per (token, site), grown when a cell is
// first written (on the failure path only), zeros where nothing is kept.
const RB_SITES = new WeakMap<LexIdPlan, string[][]>();
function rbSite(ids: LexIdPlan, steps: string[]): number {
  let m = RB_SITES.get(ids);
  if (m === undefined) RB_SITES.set(ids, (m = []));
  m.push(steps);
  return m.length - 1;
}
// A mark as its four cells (no arena here: the last two are 0, and only the re-bind reads them), and the
// parse put back to them (rebind.algo.ts; the recovery interpreter's marks).
const markCellsTs = (rebind: boolean): string => `let rbMark_r1 = 0${rebind ? ', rbMark_r2 = 0, rbMark_r3 = 0' : ''};
function rbMark(): number { rbMark_r1 = _n; return pos; }
function rbReset(p: number, s: number, _c: number, _e: number): void { back(p); _n = s; }
`;
function rebindRuntimeTs(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, recovery: boolean): string {
  if (!hasRebind(ir)) return '';
  const sites = RB_SITES.get(ids) ?? [];
  return `
${markCellsTs(true)}function rbPos(): number { return pos; }
function rbTokLid(i: number): number { return ${T.of('i', 'lid')}; }
${ir.slash ? `let _cc = -1;
const rbOff = tkOff;
function rbAt(o: number): number { let a = 0, b = ${T.n()}; while (a < b) { const m = (a + b) >> 1; if (${T.of('m', 'off')} < o) a = m + 1; else b = m; } return a; }
function capCut(): void { _te = toks.n; if (_cc >= 0) _te = rbAt(_cc); }
` : ''}function rbCapped(led: number, i: number, d: number): boolean { const ${ir.slash ? 'c = _cc' : 'e = _te'};${ir.slash ? ' _cc = rbOff(i);' : ''} _te = i; const ok = rbStep(led, 1, d); ${ir.slash ? '_cc = c; capCut();' : '_te = e;'} return ok; }
let rbmDepth = 0, rbmEpoch = 0, rbmCap = 0;
let _rbm = new Int32Array(0);
function rbmGet(led: number, i: number, f: number): number { const at = (i * ${sites.length} + led) * 5 + f; return at < _rbm.length ? _rbm[at]! : 0; }
function rbmPut(led: number, i: number, f: number, v: number): void {
  const at = (i * ${sites.length} + led) * 5 + f;
  if (at >= _rbm.length) { const g = new Int32Array(Math.max(at + 1, _rbm.length * 2, ${sites.length * 5 * 64})); g.set(_rbm); _rbm = g; }
  _rbm[at] = v;
}
function rbmClear(): void { _rbm.fill(0); }
function rbCtx(): number { return _ctx; }
function rbStep(led: number, k: number, _d: number): boolean {
  switch (led * 4 + k) {
${sites.flatMap((st, i) => st.map((c, k) => `    case ${i * 4 + k}: return ${c};`)).join('\n')}
  }
  return false;
}
${shared.rebindFamily(ir, 'free')}
${shared.rebindFamily(ir, 'methods', undefined, recovery)}`;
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
${D.rd.map((r) => rdRuleW(r, ir, ids)).join('\n')}
${shared.reparseFamily(KEPT_TS !== null)}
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
// The nested engine's _adopt (reuse sites in PRE-order; the long form of its emitted comments):
// COUNTING (siteEnd: how many rows the edit adopted). A row taken may still be dropped (a longest
// match's loser, a failed body: an undo puts _tn back), so siteEnd counts the runs in the final table
// (reuse-family.ts siteCommit).
// THE REST OF THE TEXT (rest): an entry-group row after the edit when no old row from r on was
// shifted in this edit (siteShift marked rows only below _rMarked, the end of the furthest shifted
// block). The new tokens from here are the old ones from row r and an iteration's parse depends on
// nothing before its first token, so the rest of the parse repeats the old one: every row from r on
// is taken untested, none carrying a mark of this edit. (It was "no row shifted yet in this edit": a nested
// row after the edit inside the edited statement, shifted first, sent every later statement through
// siteShift one by one.)
// The nesting limit (parser-ir.ts DepthPlan): every counted call site enters a level around its call
// (levelTs). The count is a BUDGET, the levels left before the slow path: one decrement and a sign test in, one
// increment out (the limit and the depth as two variables cost a load, a compare and a store more per
// level: scratch/depthlimit NOTES, Rust -O asm). _room: levels past the budget the limit still allows
// (a document's sites hand the budget out in DEPTH_QUANT steps to bound each row's reach, _site);
// _deepAt: the token where the first entry past the limit began (-1: none), after which every entry
// fails (the budget is DEPTH_STICKY below anything it could be).
function depthRuntimeTs(ir: ParserIR, conf: boolean): string {
  return `let _bud = ${ir.depth.limit}, _room = 0, _deepAt = -1;${conf ? '\nlet _conf = 0;   // 1: _deepAt is a slash read in two forms (lgConflict)' : ''}
// A level's end: the call's result, the level given back.
function _lv(r: boolean): boolean { _bud++; return r; }
// The slow path: the budget ran out (w levels entered). Within the limit: more budget (a document's
// site), true. Past it: nothing entered, the token noted, false (and every later entry fails).
function _deep(w: number): boolean {
  if (_bud + _room >= 0) {${ir.calls ? ' if (cfmOn === 1) return true;' : ''} const k = _room < ${deepQuant(ir)} ? _room : ${deepQuant(ir)}; _bud += k; _room -= k; return true; }
  _bud += w;
  if (_deepAt < 0) { _deepAt = pos; _bud -= ${DEPTH_STICKY}; }
  return false;
}
// A parse's start: depth 0, nothing past the limit.
function _depReset(): void { _bud = ${ir.depth.limit}; _room = 0; _deepAt = -1;${conf ? ' _conf = 0;' : ''}${ir.calls ? ' cfmOn = 2;' : ''} }
`;
}
// A counted call site (parser-ir.ts DepthPlan) as one level: the budget taken before the call (the
// slow path _deep when it ran out; past the limit the call is not made), given back after it.
const levelTs = (call: string, to?: CallTo): string => { const k = to === undefined ? null : keyTs(to); return k === null ? `((--_bud >= 0 || _deep(1)) && _lv(${call}))` : `(--_bud >= 0 ? _lv(${call}) : cfmCall(${k}))`; };
const lvTs = (on: true | undefined, call: string, to?: CallTo): string => (on ? levelTs(call, to) : call);
const tplLvTs = (on: true | undefined, rule: string, kind: 'template' | 'cooked', site: number, call: string): string => lvTs(on, call, { kind, rule, recognized: false, bp: 0, site });
// A binary operator's right operand: a level only where the operator row's lv bit is set (binRhsCounted).
const lvBinTs = (on: true | undefined, info: string, call: string, to?: CallTo): string => (on ? `((${info} & ${OP_ROW.lv}) === 0 ? ${call} : ${levelTs(call, to)})` : call);
// The key of a kept call (KEPT_TS), null: not kept.
function keyTs(to: CallTo): string | null {
  const k = keptCall(KEPT_TS, to);
  if (k === null) return null;
  const { kind, rule, recognized, site } = k.run, bp = `k & ${OP_ROW.bpMask}`;
  const built = kind === 'rule' ? `parse${rule}W()` : kind === 'power' ? `${rule}_bpW(${bp})` : `matchTemplateW(${site}, parse${rule}W${kind === 'cooked' ? ', true' : ''})`;
  KEPT_TS!.runs[k.id] = !recognized ? built : kind === 'rule' ? `parse${rule}R()` : `_drop(_n, ${built})`;
  return typeof to.bp === 'number' ? `${k.key + to.bp}` : `${k.key} + ${to.bp}`;
}
// What candmemo.algo.ts KEPT CALLS asks of the target. A slot of the child stack is a handle and its row.
function keptRuntimeTs(ir: ParserIR): string {
  const K = KEPT_TS;
  if (K === null) return '';
  const pratt = ir.rules.some((r) => r.kind === 'pratt'), S = Math.log2(OP_ROW.bpMask + 1);
  // (a line of its own: what drops the functions nothing calls reads them by their first lines)
  return `
function gone(sp: number): void { wentBack(sp); back(sp); }
${PLACE ? 'function again(sp: number): void { wentBack(sp); unread(sp); }\n' : ''}// kept-calls.ts: nodes by record.
function callRun(k: number): boolean {
  switch (k >>> ${S}) {
${K.runs.flatMap((x, id) => (x === undefined ? [] : [`    case ${id}: return ${x};`])).join('\n')}
  }
  return false;
}
let _kh: { h: any; s: Int32Array }[] = [];
function callKeep(r: number, ok: boolean): number {
  if (ok && (cfmRGet(r, 1)${ir.failMemo.n ? ` - ${ir.failMemo.n}` : ''} >>> ${S} & 1) === 0) _kh[r] = { h: _hs[_n - 1], s: _sp.slice((_n - 1) * _SW, _n * _SW) };
  return (ok ? 1 : 0)${pratt ? ' | (_capped ? 2 : 0) | _form << 2' : ''};
}
function callTake(r: number, f: number): boolean {
${pratt ? '  _capped = (f & 2) !== 0; _form = f >> 2;\n' : ''}  if ((f & 1) === 0) return false;
  const x = _kh[r];
  if (x !== undefined) { const s = x.s; _slot(x.h, s[5]!, s[0]!, s[1]!, s[2]!, s[3]!, s[4]!); }
  return true;
}
function callDrop(): void { if (_kh.length > 0) _kh = []; }
`;
}
function engineRuntime(ir: ParserIR, ids: LexIdPlan): string {
  const recF = (r: RuleIR): string[] => (SITES && (FLAT_SITES ? r.name === ENTRY_RULE : SITE_FORMS.rules.has(r.name)) ? [r.kind === 'pratt' ? prattRuleW(r, ir, ids, 's') : rdRuleW(r, ir, ids, 's')] : []);
  const ruleFns = [...ir.rules.filter((r) => ir.forms.buildRules.includes(r.name)).flatMap((r) => [r.kind === 'pratt' ? prattRuleW(r, ir, ids) : rdRuleW(r, ir, ids), ...recF(r)]),
    ...ir.rules.filter((r) => ir.forms.recognizeRules.includes(r.name)).map((r) => ruleR(r, ir, ids)),
    ...ir.rules.filter((r): r is RdRule => r.kind === 'rd' && r.pick !== undefined && ir.forms.buildRules.includes(r.name)).map((r) => pickTs(r, ids))].join('\n\n');
  const ck = tplCookedUsed(ir), W = goneTs(true, 'save');
  const matchTemplateW = ir.tpl ? `// interp: the rule that parses each \`\${…}\` hole — the one the matching reference declares.${ck ? `
// ck: each piece must have a cooked value (a \`cooked\` reference: tplCooked).` : ''}
// Matched, the template node is one slot at the height it found; else the stack is back there.
// site: the template's failure-memo site (parser-ir.ts tplSite).
function matchTemplateW(site: number, interp: () => boolean${SHAPE ? ', tpl: number' : ''}${ck ? ', ck = false' : ''}): boolean {
  const s = pos; const ${SLASH_TS ? 'km = _lg.length, ' : ''}ml = cfmIn(site); return ml >= 0 && cfmEnd(site, s, ${SLASH_TS ? 'km' : '0'}, ml, templateW(interp${SHAPE ? ', tpl' : ''}${ck ? ', ck' : ''}));
}
function templateW(interp: () => boolean${SHAPE ? ', tpl: number' : ''}${ck ? ', ck: boolean' : ''}): boolean {
  const t = peek();
  if (${T.none('t')} || ${T.kid('t')} !== ${kidOf(ids, '$templateHead')}${ck ? ` || ck && !tplCooked(${tlen(ir.tpl!.open)})` : ''}) return false;
  const save = pos, c = _n;
  leafSlotW('$templateHead', t); pos++;
  for (;;) {
    ${ir.tpl?.holeCtx ? `const _hc = _ctx; _ctx = ${ctxWord(ir.tpl.holeCtx.keep, ir.tpl.holeCtx.set, '_hc')}; const _ok = interp(); _ctx = _hc;
    if (!_ok) { ${W} _n = c; return false; }` : `if (!interp()) { ${W} _n = c; return false; }`}
    const next = peek();
    if (${T.none('next')}) { ${W} _n = c; return false; }
${ck ? `    if (ck && (${T.kid('next')} === ${kidOf(ids, '$templateMiddle')} || ${T.kid('next')} === ${kidOf(ids, '$templateTail')}) && !tplCooked(${tlen(ir.tpl!.interpClose)})) { ${W} _n = c; return false; }
` : ''}    if (${T.kid('next')} === ${kidOf(ids, '$templateMiddle')}) { leafSlotW('$templateMiddle', next); pos++; continue; }
    if (${T.kid('next')} === ${kidOf(ids, '$templateTail')}) { leafSlotW('$templateTail', next); pos++; break; }
    ${W} _n = c; return false;
  }
  ${SHAPE ? "if (tpl < 0) finR('$template', c, save); else finS(tpl, c, save);" : "finR('$template', c, save);"}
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
  /** Optional incremental shift. Missing → Doc.edit degenerates to fresh parseWith. */${SITES ? `
  // With reuse sites it moves h's subtree IN PLACE: every node handle the builder returned inside it
  // denotes the moved node afterwards; the handle it returns replaces h.` : ''}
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
  const off = save < ${T.n()} ? ${T.of('save', 'off')} : 0;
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
${SITES ? `// ── Reuse sites (parser-ir.ts SitePlan): the row table (reuse-family.ts), the engine's side ──
// A node a site made has a row: its tokens, the tokens its parse read, its slot's span, its handle.
// Rows are made only by the recording forms ('s'), which the Doc's strict parses run (_rec): parse /
// parseWith and the recovering engine run the building forms. _tn is the table's length: a
// recording-form frame that undoes puts it back, so the rows are those of the site nodes on the
// child stack and under it.
let _rec = false;
let _tn = 0;
const _NOROWS: Int32Array = new Int32Array(0);
let _tb = _NOROWS;                   // the table of the parse running, ${SPAN_ROW_W} ints per row
let _th: any[] = [];                 // its rows' handles
let _ob: Int32Array | null = null;   // the document's table before the edit (null: nothing to adopt)
let _oh: any[] = [];                 // its handles
let _rPrefix = 0, _rSuf = 0, _rTd = 0, _rBd = 0;   // the edit: the tokens kept before it, the first new token after it, the token and text deltas
let _rEnd = false;   // an unlisted run was moved (siteHold)
${FLAT_SITES ? '' : `// The old rows that start before the edit (reuse-family.ts siteZone: rows [0, _rGa), absolute; the rows
// after it relative to the end), what a row the parse makes from _rSufTok on is relative to (_rSd tokens,
// _rSb bytes), the blocks of old rows this edit shifted (_sIv, siteShift).
let _rGa = 0, _rSufTok = 1 << 30, _rSd = 0, _rSb = 0;
// (a typed list with its length: no allocation per edit; grown, rarely)
let _sIv: Int32Array = new Int32Array(512), _sIvN = 0;
function siteIvCut(n: number): void { _sIvN = 2 * n; }
function _ivIns(i: number, lo: number, hi: number): void {
  if (_sIvN + 2 > _sIv.length) { const b = new Int32Array(_sIv.length * 2); b.set(_sIv); _sIv = b; }
  _sIv.copyWithin(2 * i + 2, 2 * i, _sIvN); _sIv[2 * i] = lo; _sIv[2 * i + 1] = hi; _sIvN += 2;
}
`}${REC_ROWS ? `// _rb: the re-binds open in a document's recovering parse (no recording form is called under one).
let _rb = 0;
${ENTRY_SITES ? `// The recovering parse of a document runs (_rcv), and the old table is a recovered tree's (_obRec). An
// attempt may be undone and its rows adopted again, and a recovered tree's top rows are not all entry
// rows that partition the tokens: an entry run then needs every test, and no row is final where it is
// adopted (the final table is counted once, after the parse).
let _rcv = false, _obRec = false;
` : ''}` : ''}function siteRoom(rows: number): void {
  const need = rows * ${SPAN_ROW_W};
  if (need > _tb.length) { const a = new Int32Array(Math.max(need, _tb.length * 2, ${FLAT_SITES ? '1024' : '_ob === null || _tb.length === 0 ? 1024 : Math.min(_ob.length, need * 8)'})); a.set(_tb); _tb = a; }
}${FLAT_SITES ? '' : `
// (an edit's own rows are few, or about as many as the document has: grown a second time, it has room for as many, but for no more than eight
// times the rows it is grown for: siteEnd lets a larger one go, and one that every edit grew and let go would cost each its whole length)`}
${FLAT_SITES ? `function siteTake(from: number, at: number, rows: number): void { _tb.set(_ob!.subarray(from * ${SPAN_ROW_W}, (from + rows) * ${SPAN_ROW_W}), at * ${SPAN_ROW_W}); }
` : ''}${FLAT_SITES ? '' : `// Rows mid.. (to the table's end) move down to lo, over the rows lo..mid-1 of a candidate they beat
// (a longest match drops the beaten candidate's slots; the table stays the rows of the live slots).
function _rowsDown(lo: number, mid: number): void {
  if (mid === lo) return;
  const hi = _tn;
  if (hi > mid) { siteMove(lo, mid, hi); _th.copyWithin(lo, mid, hi); }
  _tn = lo + hi - mid;
}
`}${FLAT_SITES ? `// A run of old rows from r taken as the iterations from the position (siteRun: how many): the
// rows copied as one block, their slots pushed, the position after the last. After the edit the
// builder moves each handle, and the run is the rest of the text (it ends at the last token). An entry row has no sub-rows, is
// adopted at most once in an edit and is never dropped again (the entry repetition never goes
// back over an iteration), so no row is marked: _ra counts the adopted ones.
let _ra = 0;
function _adopt(r: number, rid: number): void {
  const count = siteRun(_oh.length, r, pos, rid, _rPrefix), suf = pos >= _rPrefix, tn = _tn, end = tn + count;
  const moved = suf && (_rTd !== 0 || _rBd !== 0);
  if (moved) _rEnd = true;
  siteTakeRun(r, tn, count, suf ? _rTd : 0, suf ? _rBd : 0);
  let look = maxLook, n = _n, s = n * _SW${ENTRY_MULTI ? ', ra = _ra' : ''};
  if (s + count * _SW > _sp.length) { const a = new Int32Array(Math.max(s + count * _SW, _sp.length * 2)); a.set(_sp); _sp = a; }
  // (the tables as locals: one loop over the run, no call in it but the builder's shift)
  const tb = _tb, sp = _sp, hs = _hs, th = _th, oh = _oh;
  for (let i = tn, q = tn * ${SPAN_ROW_W}, o = r; i < end; i++, q += ${SPAN_ROW_W}, o++${ENTRY_MULTI ? '' : ', s += _SW'}) {
    const kind = tb[q + 5]! & 3;${ENTRY_MULTI ? `
    if (tb[q + 2]! > look) look = tb[q + 2]!;
    // (a head row: its slots are the slot rows before it; a slot row is no node of the count)
    if (tb[q + 4] !== 0) ra++;
    if (kind === 3) { th[i] = null; continue; }` : ''}
    let h = oh[o];
    // (the stack's top published first: the CST builder's shift walks on the child stack above it)
    if (moved && kind !== 0) { _n = n; h = kind === 1 ? _builder.shift!(h, _rBd, _rTd) : (h as any[]).map((x) => _builder.shift!(x, _rBd, _rTd)); }
    th[i] = h;${ENTRY_MULTI ? '' : `
    if (tb[q + 2]! > look) look = tb[q + 2]!;`}
    hs[n++] = h;
    sp[s] = tb[q + 6]!; sp[s + 1] = tb[q + 7]!; sp[s + 2] = tb[q]!; sp[s + 3] = tb[q + 8]!; sp[s + 4] = tb[q + 9]!; sp[s + 5] = kind;${ENTRY_MULTI ? `
    s += _SW;` : ''}
  }
  _n = n;
  maxLook = look;
  _tn = end; _ra ${ENTRY_MULTI ? '= ra' : '+= count'};
  pos = _tb[end * ${SPAN_ROW_W} - ${SPAN_ROW_W - 1}]!;
}
` : `// The document's table changed in place (reuse-family.ts siteCommit), its handles with it.
function siteOldRoom(rows: number): void {
  const need = rows * ${SPAN_ROW_W};
  if (need > _ob!.length) { const a = new Int32Array(Math.max(need, _ob!.length * 2)); a.set(_ob!); _ob = a; }
  while (_oh.length < rows) _oh.push(null);
}
function siteOldMove(from: number, to: number, rows: number): void {
  _ob!.copyWithin(to * ${SPAN_ROW_W}, from * ${SPAN_ROW_W}, (from + rows) * ${SPAN_ROW_W});
  const oh = _oh;
  if (to < from) for (let i = 0; i < rows; i++) oh[to + i] = oh[from + i]; else for (let i = rows; --i >= 0;) oh[to + i] = oh[from + i];
}
function siteKeep(i: number, at: number, n: number): void {
  const tb = _tb, ob = _ob!, q = i * ${SPAN_ROW_W}, o = at * ${SPAN_ROW_W}, w = n * ${SPAN_ROW_W};
  if (n > 8) ob.set(tb.subarray(q, q + w), o); else for (let k = 0; k < w; k++) ob[o + k] = tb[q + k]!;
  for (let k = 0; k < n; k++) _oh[at + k] = _th[i + k];
}
function siteOldEnd(rows: number): void { _oh.length = rows; }
// Old row r taken as the node at the position, and with it (run: the site is a repetition's whole
// body) the rows of the iterations after it for as long as the site would adopt each: the next row
// (pre-order: the row after r's sub-rows) starts where the one before ends, has the site's key and
// passes the tests of siteSeek. The rows are one slot of the parse's table (siteTakeRows), each block's
// own slot is pushed, the position after the last. After the edit the builder moves each handle (siteShift: once
// per edit; a row it refuses ends the run, and is parsed when it is the first).
// (After the edit a row's positions are relative to the end, reuse-family.ts: a span read from one adds _rSd / _rSb.)${ENTRY_SITES ? `
// An entry run needs no test per iteration where no row of it was shifted (the Go target's siteAdopt says
// why): before the edit it ends at the first iteration whose parse read past the prefix; rest: an entry row
// after the edit, no old row from r on shifted (_rMarked): all rows from r taken. The run is listed as one block
// (siteShift): the parse can still be refused, past the nesting limit, and the recovering parse then adopts these rows again.
let _rMarked = 0;` : ''}
// _rHint: the old row after the last block adopted (siteSeek starts there).
let _rHint = 0;
function _adopt(r: number, rid: number, run: boolean${REC_ROWS ? ', lim = 0x7fffffff, set = -1' : ''}): boolean {
  // (a run before the edit stays in the rows that start before it, _rGa; after it the rows are relative to the end)
  const ob = _ob!, suf = pos >= _rSuf, rows = suf ? _oh.length : _rGa, moved = suf && (_rTd !== 0 || _rBd !== 0);
  const dt = suf ? _rSd : 0, db = suf ? _rSb : 0;${ENTRY_SITES ? `
  ${REC_ROWS ? 'const plain = !_rcv && !_obRec;\n  ' : ''}const rest = ${REC_ROWS ? 'plain && ' : ''}suf && ${entryRid('rid')} === ${ENTRY_GID} && _rMarked <= r;` : ''}
  // (the nesting limit: a row is adopted where its call's reach, its bound in the flags, fits the levels
  // left, R; then the levels handed out here cover it, as its parse would have taken them: _site. The
  // bound is compared as the flags hold it, hq << 2: hq * DEPTH_QUANT > R exactly when hq << 2 > R >> ${DEPTH_ROW_SHIFT})
  const rq = (_bud + _room) >> ${DEPTH_ROW_SHIFT};
  let e = r, end = 0, hm = 0;
  ${ENTRY_SITES ? `if (${REC_ROWS ? 'plain && ' : ''}${entryRid('rid')} === ${ENTRY_GID} && !suf) { do e += ob[e * ${SPAN_ROW_W} + 3]!; while (e < rows && ob[e * ${SPAN_ROW_W} + 2]! <= _rPrefix); } else if (rest) e = rows; else ` : ''}for (;;) {
    const o = e * ${SPAN_ROW_W};
    if (e !== r && (e >= rows || ob[o] !== end || ob[o + 4] !== rid || (!suf && ob[o + 2]! > _rPrefix))) break;
    const hq = ob[o + 5]! & ${DEPTH_ROW_MASK};
    if (hq > rq) break;
    if (hq > hm) hm = hq;${REC_ROWS ? `
    // (a block run of the recovering parse, enRun: the row's look ends more than 2 tokens before the
    // bar lim, and its first token is in the repetition's guard set)
    if (lim !== 0x7fffffff || set >= 0) {
      const dl = dt;
      if (ob[o + 2]! + dl + 2 >= lim) break;
      if (set >= 0) { const t = ${T.at('ob[o]! + dl')}; if (!enInSet(set, ${T.lid('t')}, ${T.kid('t')})) break; }
    }` : ''}
    if (moved) {
      const how = siteShift(e);
      if (how < 0) break;
      const kind = ob[o + 5]! & 3;
      if (how > 0 && kind !== 0) _oh[e] = kind === 1 ? _builder.shift!(_oh[e], _rBd, _rTd) : (_oh[e] as any[]).map((x) => _builder.shift!(x, _rBd, _rTd));${ENTRY_SITES ? `
      if (how > 0 && e + ob[o + 3]! > _rMarked) _rMarked = e + ob[o + 3]!;` : ''}
    }
    end = ob[o + 1]!; e += ob[o + 3]!;
    if (!run) break;
  }
  if (e === r) return false;
  if ((hm <<= ${DEPTH_ROW_SHIFT}) > _bud) { _room -= hm - _bud; _bud = hm; }
  const tn = _tn, count = e - r;
  siteTakeRows(r, tn, count);
  _th[tn] = null;
  // (the tables as locals; a slot for each row that is not a sub-row)
  let look = maxLook, n = _n, sl = n * _SW, last = pos;${ENTRY_SITES ? `
  const shiftTop = rest && moved;
  if (shiftTop) { _rEnd = true; _ivIns(_sIvN >> 1, r, e); _rMarked = e; }` : ''}
  if (sl + count * _SW > _sp.length) { const a = new Int32Array(Math.max(sl + count * _SW, _sp.length * 2)); a.set(_sp); _sp = a; }
  const oh = _oh, sp = _sp, hs = _hs;
  for (let i = r, q = r * ${SPAN_ROW_W}; i < e; q = i * ${SPAN_ROW_W}) {
    const kind = ob[q + 5]! & 3;
    let h = oh[i];${ENTRY_SITES ? `
    // (the stack's top published first: the CST builder's shift walks on the child stack above it)
    if (shiftTop && kind !== 0) { _n = n; oh[i] = h = kind === 1 ? _builder.shift!(h, _rBd, _rTd) : (h as any[]).map((x) => _builder.shift!(x, _rBd, _rTd)); }` : ''}
    if (ob[q + 2]! + dt > look) look = ob[q + 2]! + dt;
    hs[n++] = h;
    sp[sl] = ob[q + 6]! + db; sp[sl + 1] = ob[q + 7]! + db; sp[sl + 2] = ob[q]! + dt; sp[sl + 3] = ob[q + 8]! + db; sp[sl + 4] = ob[q + 9]! + db; sp[sl + 5] = kind;
    sl += _SW;
    last = ob[q + 1]! + dt;
    i += ob[q + 3]!;
  }
  _n = n;
  pos = last;
  maxLook = look;
  _tn = tn + 1;
  _rHint = e;
  return true;
}
`}// A site's call F of row id rid (a rule's recording form; in an entry group one iteration of the
// entry repetition): the old row that starts here adopted, else the call, its node's row made.
function _site(F: () => boolean, ${SITE_WORD ? 'rid0' : 'rid'}: number${FLAT_SITES ? '' : ', run: boolean'}): boolean {${SITE_WORD ? `
  // The row's key: the row id and the context word the node is parsed under (its parse reads it).
  const rid = rid0 | _ctx << ${SITE_WORD_SHIFT};` : ''}
  if (_ob !== null) {${FLAT_SITES ? `
    // The old row that starts here is adopted with the run of rows after it (siteRun).
    const r = siteSeek(_oh.length, pos, rid, _rPrefix, _rSuf, _rTd);
    if (r >= 0) { _adopt(r, rid); return true; }` : `
    const r = siteSeek(_oh.length, pos, rid, _rPrefix, _rSuf, _rHint);
    if (r >= 0 && _adopt(r, rid, run)) return true;`}
  }
  const s0 = pos, n0 = _n, tn0 = _tn, svM = maxLook, svP = peekEnd${HOLD ? ', sm = _lg.length' : ''};
  lookReset();
  // The nesting limit: the call gets the levels left, R, handed out in DEPTH_QUANT steps (_deep), so
  // the budget it ends with bounds the levels it reached: its row's reach, hq steps (the row's flags).
  // The levels handed out here then cover the call's, for the site around this one.
  const b0 = _bud, R = _bud + _room;
  if (_deepAt < 0) { const nb = R < ${DEPTH_QUANT} ? R : ${DEPTH_QUANT}; _bud = nb; _room = R - nb; }${FLAT_SITES ? '' : `
  // (the node's row is slot tn0: taken now, filled below; the rows its parse makes follow it.
  // dup: the site call around this one started at this token: no row, siteSeek could not find it.
  // An open slot holds s0 absolute (siteRow writes the row as the table holds it at close), a closed
  // row its start as the table holds it: the row before is read as a start (a relative one, < 0, plus
  // the token count))
  // (z >> 31 is -1 for a relative start, 0 for an absolute one: no branch on the zone)
  let z = 0;
  const dup = tn0 > 0 && (z = _tb[(tn0 - 1) * ${SPAN_ROW_W}]!) + (_rSd & (z >> 31)) === s0;
  if (!dup) { siteRoom(tn0 + 1); _tb[tn0 * ${SPAN_ROW_W}] = s0; _tn = tn0 + 1; }`}
  const ok = F();
  let hq = 0;
  if (_deepAt < 0) { const h = _bud; hq = (h + ${DEPTH_QUANT - 1}) >> ${Math.log2(DEPTH_QUANT)}; const nb = b0 > h ? b0 : h; _bud = nb; _room = R - nb; }
  const ext = Math.max(pos, lookEnd());
  // An empty node has no row: nothing of it could be adopted.${SITE_TF ? `
  // Nor has a node whose parse noted a refused template piece (the register _tf at or past its first
  // token) that is the farthest token it examined (ext <= _tf + 1). The register is a farthest-failure
  // record (an undone attempt's piece stays noted; it only rises) that rejectDiag reads only where
  // nothing past the piece was examined; a run that adopts the row writes no register but takes the
  // row's look, so where the node examined past the piece, the register the row's parse wrote can
  // never decide a diagnostic and the row stands (docs/REGIONS.md, the refused-piece rule).` : ''}
  ${FLAT_SITES ? '' : `if (dup) { if (!(ok && pos > s0${SITE_TF ? ' && (_tf < s0 || _tf + 1 < ext)' : ''} && _n === n0 + 1 && _sp[n0 * _SW + 5] === 1)) _tn = tn0; } else `}if (ok && pos > s0${SITE_TF ? ' && (_tf < s0 || _tf + 1 < ext)' : ''}) {${ENTRY_MULTI ? `
    const k = _n - n0;
    // An iteration that left k != 1 slots: k slot rows (row id 0), then its head row (kind 3, size k + 1).
    if (k !== 1) {
      for (let j = 0; j < k; j++) { const sj = (n0 + j) * _SW; siteRow(tn0 + j, _sp[sj + 2]!, pos, ext, 1, _sp[sj]!, _sp[sj + 1]!, _sp[sj + 3]!, _sp[sj + 4]!, 0, _sp[sj + 5]! | hq << 2); _th[tn0 + j] = _hs[n0 + j]; }
      // (its span: its slots'; none without one: nothing reads a head row's span)
      const off = k > 0 ? _sp[n0 * _SW]! : 0, end = k > 0 ? _sp[(_n - 1) * _SW + 1]! : 0;
      siteRow(tn0 + k, s0, pos, ext, k + 1, off, end, off, end, rid, 3 | hq << 2);
      _th[tn0 + k] = null;
      _tn = tn0 + k + 1;
      maxLook = Math.max(svM, svP, ext);
      return ok;
    }` : `
    if (_n !== n0 + 1) throw new Error('reuse site: the rule left ' + (_n - n0) + ' slots, not one');`}
    const sl = n0 * _SW, kind = _sp[sl + 5]!;${FLAT_SITES ? `
    // A node the builder dropped or spliced keeps no sub-rows: its row is adopted whole (the
    // builder's shift moves a one-handle subtree in place, nothing else).
    const tn = kind === 1 ? _tn : tn0;
    siteRow(tn, s0, pos, ext, tn - tn0 + 1, _sp[sl]!, _sp[sl + 1]!, _sp[sl + 3]!, _sp[sl + 4]!, rid, kind | hq << 2);
    _th[tn] = _hs[n0];
    _tn = tn + 1;
  }` : `
    // A node the builder dropped or spliced keeps no sub-rows: its row is adopted whole (the
    // builder's shift moves a one-handle subtree in place, nothing else).
    if (kind !== 1) _tn = tn0 + 1;
    siteRow(tn0, s0, pos, ext, _tn - tn0, _sp[sl]!, _sp[sl + 1]!, _sp[sl + 3]!, _sp[sl + 4]!, rid, kind | hq << 2);
    _th[tn0] = _hs[n0];
  } else _tn = tn0;`}
  maxLook = ${HOLD ? '_lg.length > sm ? Math.max(lookMap(sm, Math.max(svM, svP)), ext) : ' : ''}Math.max(svM, svP, ext);
  return ok;
}
` : ''}// A leaf the builder keeps, as a slot (a dropped one leaves none: a step's literal or token).
function leafW(ttype: string, t: Tok): void {
  const off = ${T.off('t', 'pos')}, end = ${T.end('t', 'pos')}, h = _builder.leaf(ttype, ${T.kid('t')}, ${T.lid('t')}, off, end);
  if (h !== null) _slot(h, 1, off, end, pos, off, end);
}
// A leaf whose span counts whether or not the builder keeps it (a Pratt operand or operator, a template part).
function leafSlotW(ttype: string, t: Tok): void {
  const off = ${T.off('t', 'pos')}, end = ${T.end('t', 'pos')}, h = _builder.leaf(ttype, ${T.kid('t')}, ${T.lid('t')}, off, end);
  _slot(h, h === null ? 0 : 1, off, end, pos, off, end);
}
// A binary operator leaf: the composite _opLid just read (lid, _opN tokens, ending at _opEnd).
function opLeafW(t: Tok, lid: number): void {
  const off = ${T.off('t', 'pos')}, h = _builder.leaf('$operator', ${T.kid('t')}, lid, off, _opEnd);
  _slot(h, h === null ? 0 : 1, off, _opEnd, pos, off, _opEnd);
}
function headLeafTextW(b: number): string { return _src.slice(_sp[b * _SW + 3], _sp[b * _SW + 4]); }
// A literal is a \`$keyword\` leaf when it is a word (the lids from _LID_KW on), else \`$punct\`.
function matchLitW(lid: number): boolean {
  const t = peek();
  if (${T.lid('t')} !== lid) return false;
  leafW(lid >= _LID_KW ? '$keyword' : '$punct', t); pos++;
  return true;
}
function matchTokW(kid: number): boolean {
  const t = peek();
  if (${T.kid('t')} !== kid) return false;
  leafW(KIND_STR[kid]!, t); pos++;
  return true;
}
function starW(once: () => boolean): boolean {
  for (;;) { const sp = pos, bk = _n; if (!once()) { ${goneTs(true, 'sp')} _n = bk; break; } }
  return true;
}
function starInW(k: number, once: () => boolean): boolean {
  while (ahead(k, true)) { const sp = pos, bk = _n; if (!once()) { ${goneTs(true, 'sp')} _n = bk; break; } }
  return true;
}
// A clean body (Step.clean) leaves no trace when it fails: no mark, nothing to undo.
function starC(once: () => boolean): boolean { while (once()); return true; }
function starInC(k: number, once: () => boolean): boolean { while (ahead(k, true) && once()); return true; }
function sepByCW(elem: () => boolean, delimLid: number): boolean { if (elem()) while (matchLitW(delimLid) && elem()); return true; }
function optW(body: () => boolean): boolean {
  const sp = pos, bk = _n; if (!body()) { ${goneTs(true, 'sp')} _n = bk; } return true;
}
function sepByW(elem: () => boolean, delimLid: number): boolean {
  // Match interpreter matchSep: restore on elem failure (zero elems OK; trailing delim keeps delim).
  const sp0 = pos, bk0 = _n;
  if (!elem()) { ${goneTs(true, 'sp0')} _n = bk0; return true; }
  for (;;) {
    // A failed delimiter match changes nothing: no mark before it.
    if (!matchLitW(delimLid)) break;
    const sp2 = pos, bk2 = _n;
    if (!elem()) { ${goneTs(true, 'sp2')} _n = bk2; break; }
  }
  return true;
}
${KEPT_TS ? `function starWL(once: () => boolean): boolean {
  for (;;) { const sp = pos, bk = _n; if (!once()) { back(sp); _n = bk; break; } }
  return true;
}
function starInWL(k: number, once: () => boolean): boolean {
  while (ahead(k, true)) { const sp = pos, bk = _n; if (!once()) { back(sp); _n = bk; break; } }
  return true;
}
function optWL(body: () => boolean): boolean {
  const sp = pos, bk = _n; if (!body()) { back(sp); _n = bk; } return true;
}
function sepByWL(elem: () => boolean, delimLid: number): boolean {
  const sp0 = pos, bk0 = _n;
  if (!elem()) { back(sp0); _n = bk0; return true; }
  for (;;) {
    if (!matchLitW(delimLid)) break;
    const sp2 = pos, bk2 = _n;
    if (!elem()) { back(sp2); _n = bk2; break; }
  }
  return true;
}
` : ''}function altLitW(lids: number[]): boolean {
  for (const lid of lids) if (matchLitW(lid)) return true;
  return false;
}
// A recognized Pratt rule (ParserIR.forms) runs its building form: its node, if any, is dropped
// from the stack back to height b.
function _drop(b: number, ok: boolean): boolean { _n = b; return ok; }
// The recognize forms (ParserIR.forms): the same tokens examined, nothing built (matchLitR /
// matchTokR: cursor.algo.ts).
function starR(once: () => boolean): boolean {
  for (;;) { const sp = pos; if (!once()) { ${goneTs(true, 'sp')} break; } }
  return true;
}
function starInR(k: number, once: () => boolean): boolean {
  while (ahead(k, true)) { const sp = pos; if (!once()) { ${goneTs(true, 'sp')} break; } }
  return true;
}
function optR(body: () => boolean): boolean {
  const sp = pos; if (!body()) ${goneTs(true, 'sp')} return true;
}
function sepByCR(elem: () => boolean, delimLid: number): boolean { if (elem()) while (matchLitR(delimLid) && elem()); return true; }
function sepByR(elem: () => boolean, delimLid: number): boolean {
  const sp0 = pos;
  if (!elem()) { ${goneTs(true, 'sp0')} return true; }
  for (;;) {
    // A failed delimiter match changes nothing: no mark before it.
    if (!matchLitR(delimLid)) break;
    const sp2 = pos;
    if (!elem()) { ${goneTs(true, 'sp2')} break; }
  }
  return true;
}
function altLitR(lids: number[]): boolean {
  for (const lid of lids) if (matchLitR(lid)) return true;
  return false;
}
${matchTemplateW}${lookFns(ir, ids)}${sharedFns(ir, ids, 'w')}${sharedFns(ir, ids, 'r')}${SITES ? sharedFns(ir, ids, 's') : ''}${depthRuntimeTs(ir, !!ir.slash)}${ruleFns}

/** The default builder: the CST (plain Node / Leaf objects); parse() is parseWith(src, cstBuilder). */
export const cstBuilder: Builder<Cst> = {
  leaf(tokenType, _kid, _lid, off, end) {
    return { tokenType, offset: off, end };
  },
  node(rule, children, off, end) {
    return { rule, children, offset: off, end };
  },${SITES ? `
  shift(h, byteDelta, tokDelta) {
    shiftSubtree(h, byteDelta, tokDelta);
    return h;
  },` : ''}
};
`;
}

/** The library's entry points over the engine: parse, parseWith, and the incremental Doc. */
// createDoc().edit: a lexer error in the relex is the text's own (the relexed stream equals a fresh
// lex: relex-family.ts), so the text is rejected. The Doc then keeps the last text that lexed, with its tokens
// and tree, for the next edit (relexHolds), or with slash forms no token stream (the next edit relexes it all).
function docRuntime(ir: ParserIR, recovery: boolean): string {
  const sites = SITES, H = tsTarget.shared.relexHolds(ir), takes = tsTarget.shared.relexTakes(ir), stop = H && ir.slash !== undefined;
  const drop = `root = null;${sites ? ' st.tb = null; st.th = [];' : ''}`;
  return `// The one handle slot i holds, when it holds exactly one (a root; a reused top-level entry).
function _soleOk(i: number): boolean { const k = _sp[i * _SW + 5]; return k === 1 || k === 2 && (_hs[i] as any[]).length === 1; }
function _sole(i: number): any { return _sp[i * _SW + 5] === 1 ? _hs[i] : (_hs[i] as any[])[0]; }
// The entry rule over toks from token 0 with builder: its root handle, or null (no match, input
// left over, or a root the builder dropped or spliced into several handles).
${sites ? `let _rowsKept = 0;   // the table's length after the last accepted recording parse (the root slot's rows${FLAT_SITES ? '' : ', as slots: siteTakeRows'})
// A document's table: its rows (null: no tree to adopt from) and their handles.
// n, ln: the token count and text length its rows after its edit are relative to (its text's).
// p, s: how many tokens that text shares with the document's lists at the start and at the end.
type SiteDoc = { tb: Int32Array | null; th: any[]; spare: Int32Array; n: number; ln: number; p: number; s: number${REC_ROWS && ENTRY_SITES ? '; rec: boolean' : ''} };${REC_ROWS && ENTRY_SITES ? `
// (rec: the table is a recovered tree's, a total document's: _obRec)` : ''}
// Before a document's strict parse: it records a table, and adopts from the document's (old) for
// the edit given by the tokens kept before it, the first new token after it and its deltas.
function siteBegin(st: SiteDoc, old: boolean, prefix: number, sufStart: number, tokDelta: number, byteDelta: number, ${FLAT_SITES ? '_newN: number, _newLen: number' : 'newN: number, newLen: number'}): void {
  _rec = true;
  if (!old) { st.tb = null; st.th = []; }
  _ob = st.tb; _oh = st.th;
  _rPrefix = prefix; _rSuf = sufStart; _rTd = tokDelta; _rBd = byteDelta; _rEnd = false;${FLAT_SITES ? '' : `
  _rSufTok = 1 << 30; _rSd = newN; _rSb = newLen; _sIvN = 0;
  if (_ob !== null) {
    const rows = _oh.length, oldN = newN - tokDelta;
    siteZone(rows, prefix, sufStart - tokDelta, oldN, newLen - byteDelta);
    _rGa = siteAt(rows, prefix, oldN); _rSufTok = sufStart;
  }`}
  // (the parse fills the document's spare table: an edit allocates none; siteEnd gives it back)
  _tb = st.spare; st.spare = _NOROWS; _th = [];${FLAT_SITES ? ' _ra = 0;' : ` _rHint = 0;${ENTRY_SITES ? ' _rMarked = 0;' : ''}`}${REC_ROWS ? `
  _rb = 0;${ENTRY_SITES ? ' _rcv = false; _obRec = st.rec;' : ''}` : ''}
}
// After it: an accepted parse's table becomes the document's (the nodes the edit reused are
// returned); a rejected one leaves the document none.
function siteEnd(st: SiteDoc, accepted: boolean): number {
  let reused = 0;
  if (accepted) {
${FLAT_SITES ? '' : `    st.n = _rSd; st.ln = _rSb;`}${FLAT_SITES ? `    st.n = ${T.n()}; st.ln = _src.length;` : ''} st.p = st.s = st.n;${REC_ROWS && ENTRY_SITES ? ' st.rec = false;' : ''}
    ${FLAT_SITES ? `_th.length = _rowsKept;
    // (the table it replaces is the next parse's to fill)
    if (st.tb !== null) st.spare = st.tb;
    st.tb = _tb; st.th = _th; reused = _ra;` : `// (the document's table, changed in place; the parse's is the next one's to fill)
    if (st.tb !== null) { _ob = st.tb; _oh = st.th; reused = siteCommit(_rowsKept); }
    // (one the first edit in a long expression filled, and the next ones do not need, is let go)
    if (reused > 0) { st.tb = _ob; st.spare = _tb.length > ${SPAN_ROW_W * 8} * (_rowsKept + 64) ? _NOROWS : _tb; }
    else { if (st.tb !== null) st.spare = st.tb; st.tb = _tb; st.th = _th; _th.length = _rowsKept; }`}${ir.slash ? `
    if (_mt !== null) { st.spare = _tb; st.tb = null; st.th = []; }` : ''}
  } else { st.spare = _tb; st.tb = null; st.th = []; }
  _rec = false; _ob = null; _oh = []; _tb = _NOROWS; _th = [];
  return reused;
}
// After a strict document's rejected parse: the document keeps its table, the handles moved (_sIv) moved back; false: it cannot.
function siteHold(st: SiteDoc): boolean {
  if (st.tb === null || _rEnd) { siteEnd(st, false); return false; }${FLAT_SITES ? '' : `
  for (let i = 0; i < _sIvN; i += 2) {
    const e = _sIv[i]!, kind = st.tb[e * ${SPAN_ROW_W} + 5]! & 3;
    if (kind !== 0) st.th[e] = kind === 1 ? _builder.shift!(st.th[e], -_rBd, -_rTd) : (st.th[e] as any[]).map((x) => _builder.shift!(x, -_rBd, -_rTd));
  }`}
  st.spare = _tb;
  _rec = false; _ob = null; _oh = []; _tb = _NOROWS; _th = [];
  return true;
}
` : ''}${recovery || PLACE ? `let _eok = false;   // the last runW: its entry rule matched${recovery ? ' (rejectOf)' : ''}
` : ''}let _ok = false;
function runW<H>(builder: Builder<H>): H | null {
  pos = 0;${PLACE ? ' far = 0;' : ''}${keepsReach(ir) ? ' _fn = 0; looking = 0;' : ''}${ir.slash ? `\n  _lg.length = 0; _mks.length = 0; _mt = null; lgTaken = false;${recovery ? ' if (_ks.length + _kp.length > 0) kpEnd();' : ''}` : ''}
  lookReset();
  _depReset();${hasBracketCells(ir) ? ' bmOpen();' : ''}${hasSlashSkips(ir) ? ' slLo = slHi = slRan = 0;' : ''}${hasFailMemo(ir) ? ' cfmOpen();' : ''}${ir.calls ? ` ${sites ? 'if (!_rec) ' : ''}cfmMay();` : ''}${recovery && tplCookedUsed(ir) ? '\n  _tf = -1;' : ''}
  _builder = builder;
  _n = 0;
  ${sites ? `_tn = 0;
  // A document's strict parse (_rec) runs the recording forms; parse / parseWith the building ones.
  // (past the nesting limit the parse is rejected, whatever the entry rule matched)
  const ok = (${recovery || PLACE ? '_eok = ' : ''}_rec ? parse${ir.entry}S() : ${rootTs(ir)}) && pos === ${T.n()} && _deepAt < 0;` : `const ok = ${recovery || PLACE ? `(_eok = ${rootTs(ir)})` : rootTs(ir)} && pos === ${T.n()} && _deepAt < 0;`}
  _ok = ok;
  const sole = ok && _soleOk(0);
  const root = sole ? _sole(0) as H : null;${sites ? `
  _rowsKept = root !== null && _rec ? _tn : 0;` : ''}
  _hs.fill(null);   // the stack keeps no handle of this parse alive${ir.calls ? '\n  if (cfmOn === 1) cfmDrop();' : ''}${ir.slash ? `${relexCuts(ir) ? `\n  if (cutOff(_lxK)) { _cutOpen = _cutAsk || Math.max(pos, lookEnd()) >= ${T.n()}; _cutAsk = false; }` : ''}
  settle(0, 0); _lxE = null; if (_lxBad) { _lxBad = false; _lxE = _mt === null && _lxK !== null ? _lxK : lexAll(_src${gwTs(ir, '_gw')})[1];${TRAIL_VERIFY ? ` ${relexCuts(ir) ? 'if (cutOff(_lxE)) cutCheck(); else ' : ''}if (JSON.stringify(_lxE) !== JSON.stringify(lexAll(_src${gwTs(ir, '_gw')})[1])) throw new Error('a kept lexer error is not the one its text gives');` : ''} }
  _lxK = null;
  _lg.length = 0;${recovery ? ' if (_ks.length + _kp.length > 0) kpEnd();' : ''}   // (the lexer reads the log only during a parse)
  if (_lxE !== null) { _ok = false; return null; }` : ''}
  // Accepting or rejecting is the parser's verdict, never the builder's: an accepted parse whose
  // builder kept no single node for the root (the entry rule) breaks the builder contract.
  if (ok && !sole) throw new Error('the builder kept no node for the root rule of an accepted parse (a Builder must return one for the entry rule)');
  return root;
}

function verdict<T>(root: T | null): T {
  try {
    if (_ok) return root as T;${ir.slash ? '\n    if (_lxE !== null) throw lexError(_src, _lxE);' : ''}
    const [at, why] = rejectAt(_src, toks, ${PLACE ? '_at' : 'pos'}, _deepAt${ir.slash ? ', _conf' : ''}${PLACE ? ', _rest' : ''});
    throw synErr(at, 'Parse error at offset ' + at + ': ' + why);
  } finally { if (toks.a.length > ${3 * SMALL_TOKS}) { toks.a = _tk = _ts; toks.n = _te = 0; } }
}
/**
 * parseWith: the grammar's parser driven by \`builder\`.
 * Handles are opaque — the parser never reads offset/end/tok* from H.
 * Builder must be pure; backtracking drops handles without notifying the builder. What it throws is the caller's to catch: the
 * next parse starts afresh, and a document reads its text again when it is next asked. A callback that calls a parse or a document
 * of this module gets an error: one text at a time.
 */
export function parseWith<H>(src: string, builder: Builder<H>${parseOptTs(ir)}): H {
${parseCheckTs(ir, 'parseWith')}  return verdict(_door(${goalArgTs(ir, 'opts?.goal, ')}() => {
${entrySetTs(ir)}  _src = src;${ir.indent ? '' : ' _ta = _ts;'}
  setToks(${ir.slash ? 'lexP' : 'lex'}(src));
  return ${PLACE ? '_placed(runW(builder))' : 'runW(builder)'};
  }));
}

/** Parse with builder over a document's own tokens (the lexer's, kept across edits: relex-family.ts); the caller sets _src. */
function parseWithToks<H>(tk: Toks, builder: Builder<H>): H | null {
  setToks(tk);
  return runW(builder);
}
/**
 * createDoc: an incremental document parsed with \`builder\` (default cstBuilder). An edit relexes
 * a window and, when the builder can shift, reuses the ${sites ? 'nodes made at reuse sites' : 'top-level entries'} the edit cannot affect.
 * align().reused counts the nodes taken over; it is no longer right where one of them holds more than
 * 16,777,215 others (the tree is).
 * validate: align() also reports whether the token stream (and, with cstBuilder, the tree) equals
 * a fresh parse's, and with cstBuilder the recorded entries are checked against the old tree.
 */
export function createDoc<H = Node>(src: string, opts?: { validate?: boolean; builder?: Builder<H>${ir.goals ? '; goal?: Goal' : ''} }): { text(): string; root(): H | null; align(): Align | null; lexError(): ParseError | null; edit(edits: Edit[]): H | null } {
${checkOptsTs('createDoc', ['validate', 'builder', ...goalNameTs(ir)])}  const builder = opts?.builder ?? (cstBuilder as unknown as Builder<H>);
  const isCst = builder === (cstBuilder as unknown as Builder<H>);
  const validate = opts?.validate === true;${ir.goals ? `
  const goal = opts?.goal;   // every parse of the text, edits included, begins in it` : ''}${sites ? `
  // Reuse sites: the document's table, kept while the text parses and the builder can shift.
  const recording = typeof builder.shift === 'function';
  const st: SiteDoc = { tb: null, th: [], spare: _NOROWS, n: 0, ln: 0, p: 0, s: 0${REC_ROWS && ENTRY_SITES ? ', rec: false' : ''} };` : ''}
  let text = src;
  // The document's tokens (tk: the lexer's, which the parser reads) and the lexer state after each (prevToks, one meta per token),
  // both made by the scan and by the relex of an edit (relex-family.ts).
  let [prevToks, tk, lexErr${hasSlashSkips(ir) ? ', sl' : ''}] = scanMetaToks(src${gwTs(ir, '_goalWord(goal)')});${hasSlashSkips(ir) ? ' _sl = sl; _slOf = tk;' : ''}${tsTarget.shared.relexTakes(ir) ? `
  // the long readers of the relex (relex-family.ts relexLookSplice), kept with the token lists
  let look: number[] = [];` : ''}${tsTarget.shared.relexHolds(ir) ? `
  // stuck: the text does not lex; the lists are the last text's that did (base), whose range [at, to) it replaces (relexHolds).
  let stuck = lexErr !== null, base = src, at = 0, to = 0;` : ''}
  let align: Align | null = null;
  // live: root is the text's tree (else the table's, kept: siteHold). torn: the builder threw: the document has no tree of its
  // text, which the next read or edit makes, from the text alone.
  let root: H | null = null, live = false, torn = false;
  // The parse of the text over list, prefix and suffix of it the table's text's too; the nodes reused.
  const reparse = (list: Toks, prefix: number, suffix: number): number => {
    let reused = 0;
    torn = true; align = null;${ir.slash ? '\n    if (list === tk && lexErr === null) { _gm = prevToks; _gl = look; }' : ''}${sites ? `
    if (recording) siteBegin(st, st.tb !== null, prefix, list.n - suffix, list.n - st.n, text.length - st.ln, list.n, text.length);` : ''}
    _src = text;
    const next = parseWithToks(list, builder);${ir.slash ? ' lexErr = _lxE;' : ''}
    live = next !== null;${sites ? `
    if (live) { root = next; if (recording) reused = siteEnd(st, true); }
    else if (!recording || !siteHold(st)) root = null;` : `
    root = next;`}
    torn = false;
    return reused;
  };
  // A text that does not lex: the state an edit to it leaves (no tokens, no tree; the next edit
  // relexes it all), so the Doc reaches every later text an edit makes (edited ≡ fresh).${ir.slash ? `
  const bad = lexErr !== null;
  _door(${ir.goals ? 'goal, ' : ''}() => { _lxBad = bad; _lxK = lexErr; reparse(tk, 0, 0); });
  if (bad) { prevToks = []; tk = toks_new(0); }` : `
  if (lexErr !== null) { prevToks = []; tk = toks_new(0); }
  else _door(${ir.goals ? 'goal, ' : ''}() => reparse(tk, 0, 0));`}
  const now = (): void => { if (torn) edit([{ start: 0, end: 0, text: '' }]); };
  const edit = (edits: Edit[]): H | null => _door(${ir.goals ? 'goal, ' : ''}() => {
      if (torn) { prevToks = []; tk = toks_new(0);${tsTarget.shared.relexTakes(ir) ? ' look = [];' : ''}${tsTarget.shared.relexHolds(ir) ? ' stuck = true; base = text; at = to = 0;' : ''}${sites ? ' st.tb = null; st.th = [];' : ''} root = null; live = false; }
${stop ? `      let lim = ${sites ? `recording && st.tb !== null && (stuck || edits.length === 1) ? (live ? ${tsTarget.shared.cutTokens()} : ${-tsTarget.shared.cutTokens()}) : 0` : '0'};
      for (;;) {
` : ''}      ${tsTarget.shared.relexHolds(ir) ? `const oldText = stuck ? base : text, oldN = prevToks.length;
      let todo = edits;
      if (stuck) {
        const next = joinEdits(base, [{ start: at, end: to, text: text.slice(at, to + text.length - base.length) }, ...edits], 0), a = joinEdits_r1;
        todo = [{ start: a, end: joinEdits_r2, text: next.slice(a, joinEdits_r3) }];
      }` : 'const oldText = text, oldN = prevToks.length;'}
      // A lexer error (the generator's docRuntime): the text's own. A malformed edit throws
      // (checkEdits) before anything changes; the relex then changes the two lists in place, and
      // gives the alignment (alignOk: with validate, that it is the computed one).
      const [nextText, nextToks, nextTk, ${takes ? 'nextLook, ' : ''}relexed, prefix, suffix, alignOk, nextErr${stop ? ', lexed, kept' : ''}] = ${tsTarget.shared.relexEdits(ir, { text: 'oldText', toks: 'prevToks', tkRead: 'tk', tk: 'tk', look: 'look', edits: H ? 'todo' : 'edits', check: 'validate', lim: 'lim', goal: '_gw' })};
      text = nextErr === null ? nextText : applyEdits(${H ? 'text' : 'oldText'}, edits);
      prevToks = nextToks;
      tk = nextTk;${hasSlashSkips(ir) ? ' _slOf = null;' : ''}${takes ? `
      look = nextLook;` : ''}
      lexErr = nextErr;
      const bad = nextErr !== null, core = bad ? { oldN, newN: 0, prefix: 0, suffix: 0, relexed: 0 } : { oldN, newN: ${T.n('tk')}, prefix, suffix, relexed };${H ? '\n      stuck = bad;' : ''}
      ${ir.slash ? 'let' : 'const'} list = tk;
      if (bad) {
        ${H ? `base = nextText; at = prefix; to = suffix;
        // (stopped after an edit: what the table's text shares is unknown)
        if (relexed > 0) { ${drop} }` : `prevToks = []; tk = toks_new(0);${takes ? ' look = [];' : ''} ${drop}`}
        ${ir.slash ? `// (the parse of the tokens before the error may demand a slash form)
        ${stop ? 'list = toks_join(tk, kept, lexed);' : `list = scanMetaToks(text${gwTs(ir, '_gw')})[1];`} _lxBad = true; _lxK = nextErr;` : 'live = false; torn = false;'}
      }${sites ? ` else {
        st.p = Math.min(st.p, prefix); st.s = Math.min(st.s, suffix, st.n - st.p, ${T.n('tk')} - st.p);
      }${FLAT_SITES ? `
      if (validate && isCst && recording && st.tb !== null && root !== null) assertEntriesVsNodes(st, root as unknown as Node);` : ENTRY_SITES ? `
      if (validate && isCst && recording && st.tb !== null && root !== null) assertRowsVsNodes(st, root as unknown as Node);` : ''}` : ''}
      // The parse that adopts is the parse: what it rejects is rejected (no second parse).
      const reused = ${ir.slash ? '' : 'bad ? 0 : '}reparse(list${sites ? (ir.slash ? `, bad ? ${stop ? 'Math.min(st.p, kept)' : '0'} : st.p, bad ? 0 : st.s` : ', st.p, st.s') : ', 0, 0'});${stop ? '\n      if (_cutOpen) { _cutOpen = false; edits = []; lim = 0; continue; }' : ''}
      align = { ...core, reused: bad ? 0 : reused };
      if (validate) {
        _busy = false;
        // (streamEq also holds the alignment's check: the relex's own against the computed one)
        try { align.streamEq = ${stop ? `alignOk && checkStreamEq(text, prevToks, list, nextErr${gwTs(ir, '_gw')})` : `bad || (alignOk && checkStreamEq(text, prevToks, tk${gwTs(ir, '_gw')}))`}; } catch { align.streamEq = false; }
        // treeEq: the tree against a fresh parse's, with cstBuilder only; any other builder's
        // handles are opaque, so it reports null (rust SUPPORTS_TREE_EQ=false).
        align.treeEq = isCst ? checkTreeEq(text, (live ? root : null) as unknown as Node | null${ir.goals ? ', goal' : ''}) : null;
      }
      return live ? root : null;${stop ? '\n      }' : ''}
  });
  return {
    text(): string { return text; },
    root(): H | null { now(); return live ? root : null; },
    align(): Align | null { return align; },
    // the lexer error of the current text (null when it lexes): the Doc then has no tree
    lexError(): ParseError | null { now(); ${stop ? 'if (cutOff(lexErr)) lexErr = windowRelexStep(base, prevToks, tk, look, text, at, to, text.slice(at, to + text.length - base.length), false, 0, true' + gwTs(ir, '_goalWord(goal)') + ')[7]; ' : ''}return lexErr === null ? null : lexError(text, lexErr); },
    edit,
  };
}
`;
}

// The Doc's token metadata, the relex family and the edit-time checks.
function docEditBlock(ir: ParserIR, shared: SharedAlgorithms, recovery: boolean): string {
  const relexFamily = `\n// ---- relex family: generated from src/ir/relex-family.ts (shared by the TS / Go / Rust targets) ----\n${shared.relexFamily(ir)}\n`;
  const reuseFamily = `\n// ---- reuse family: generated from src/ir/reuse-family.ts (shared by the TS / Go / Rust targets) ----\n${SITES ? `\n${shared.siteFamily(ir)}` : ''}\n`;
  // validate with cstBuilder: the tree against a fresh parse's, and (reusing entries) the recorded
  // entries against the old tree.
  const reuseFns = `
function cstJSON(n: Cst): string {
  return JSON.stringify(n);
}
function checkTreeEq(text: string, root: Node | null${ir.goals ? ', goal: Goal | undefined' : ''}): boolean {
  try {
    const fresh = parse(text${ir.goals ? ', { goal }' : ''});
    if (root === null || fresh === null) return root === fresh;
    return cstJSON(root) === cstJSON(fresh as Cst);
  } catch { return root === null; }
}
${SITES && !FLAT_SITES && (REC_ROWS || ENTRY_SITES) ? `// rowsAbs: a copy of a table's rows with every position absolute (validate; reuse-family.ts: a row whose
// start is negative holds its positions relative to the end, n tokens and ln bytes). It checks that the
// absolute rows come before the relative ones (siteSeek's unsigned search relies on it).
function rowsAbs(tb: Int32Array, rows: number, n: number, ln: number): Int32Array {
  const out = tb.slice(0, rows * ${SPAN_ROW_W});
  let rel = false;
  for (let o = 0; o < out.length; o += ${SPAN_ROW_W}) {
    if (out[o]! >= 0) { if (rel) throw new Error(\`row \${o / ${SPAN_ROW_W}}: an absolute row after a relative one\`); continue; }
    rel = true; out[o] += n; out[o + 1] += n; out[o + 2] += n; for (let f = 6; f < 10; f++) out[o + f] += ln;
  }
  return out;
}
` : ''}${SITES ? `// An adopted subtree moved in place. A loop, not a recursion: a tree is as deep as its text makes it (\`1+1+…+1\` is
// a left-nested chain built by a loop). Two loops, as src/ir/arena.algo.ts's arShift (not that one: this target's
// tree is objects, not an arena): the inner one goes along the children it is in (kids, i) and steps down into a
// child with children without leaving it, pushing (kids, i) on the child stack _hs above its top _n only when
// children remain after that child (two entries per level at most); the outer one takes a pushed pair back. The
// stack is the parse's memory, reused (a shift runs inside a parse, whose _hs.fill clears it; a caller that fills
// slots above _n publishes its top first).
function shiftSubtree(n: Cst, byteDelta: number, _tokDelta: number): void {
  n.offset += byteDelta;
  n.end += byteDelta;
  const top = (n as Node).children as Cst[] | undefined;
  if (top === undefined) return;
  let kids: Cst[] = top, i = 0, t = _n;
  for (;;) {
    while (i < kids.length) {
      const c = kids[i++]!;
      c.offset += byteDelta;
      c.end += byteDelta;
      const k = (c as Node).children as Cst[] | undefined;
      if (k !== undefined) {
        if (i < kids.length) { _hs[t] = kids; _hs[t + 1] = i; t += 2; }
        kids = k;
        i = 0;
      }
    }
    if (t === _n) return;
    t -= 2;
    kids = _hs[t];
    i = _hs[t + 1];
  }
}
` : ''}${REC_ROWS ? `// validate, any table (a recovered tree's, a grammar's without an entry group): the rows in pre-order, a top row not
// before the end of the one before it, a row's sub-rows (the rows after it) inside it, a one-handle row's node in the
// tree with the row's span, and a node under one row only unless the
// other row is open around it.
function assertRows(st: SiteDoc, root: Node): void {
  const rows = st.th.length, tb = rowsAbs(st.tb!, rows, st.n, st.ln);
  const inTree = new Set<unknown>(), stack: Cst[] = [root];
  while (stack.length > 0) { const x = stack.pop()!; inTree.add(x); if ('children' in x) for (const c of x.children) stack.push(c); }
  const seen = new Map<unknown, number>(), open: number[] = [];
  let prevEnd = 0;
  for (let i = 0, o = 0; i < rows; i++, o += ${SPAN_ROW_W}) {
    const kind = tb[o + 5]! & 3, size = tb[o + 3]!;
    while (open.length > 0 && i >= open[open.length - 1]! + tb[open[open.length - 1]! * ${SPAN_ROW_W} + 3]!) open.pop();
    if (tb[o]! >= tb[o + 1]! || tb[o + 2]! < tb[o + 1]!) throw new Error('tokens row ' + i);
    if (size < 1 || i + size > rows || (kind !== 1 && size !== 1)) throw new Error('size row ' + i);
    if (kind === 1) {
      const nd = st.th[i] as Node;
      if (!inTree.has(nd)) throw new Error('row ' + i + ': its node is not in the tree');
      if (tb[o + 6] !== nd.offset || tb[o + 7] !== nd.end) throw new Error('span row ' + i);
      if (seen.has(nd) && !open.includes(seen.get(nd)!)) throw new Error('row ' + i + ': its node has a row already, not around it');
      seen.set(nd, i);
    }
    if (open.length > 0) {
      const q = open[open.length - 1]!, qo = q * ${SPAN_ROW_W};
      if (tb[o]! < tb[qo]! || tb[o + 1]! > tb[qo + 1]! || tb[o + 2]! > tb[qo + 2]! || i + size > q + tb[qo + 3]!) throw new Error('sub-row ' + i + ' outside row ' + q);
    } else { if (tb[o]! < prevEnd) throw new Error('top row ' + i + ' before the end of the one before it'); prevEnd = tb[o + 1]!; }
    open.push(i);
  }
}
` : ''}${ENTRY_SITES && !FLAT_SITES ? `// validate: the rows against the old tree. The entry group's rows (row id ${ENTRY_GID}): one per root child,
// in order, partitioning the tokens, each one's handle its child. Every row: its tokens, its look and its
// sub-rows (the rows after it) inside the row's around it, a one-handle row's span its node's, its node in the tree.
function assertRowsVsNodes(st: SiteDoc, oldRoot: Node): void {
  const rows = st.th.length, tb = rowsAbs(st.tb!, rows, st.n, st.ln), oldKids = oldRoot.children as Node[];
  const inTree = new Set<unknown>(), stack: Cst[] = [oldRoot];
  while (stack.length > 0) { const x = stack.pop()!; inTree.add(x); if ('children' in x) for (const c of x.children) stack.push(c); }
  let kid = 0, prevEnd = 0;
  // (the open rows: a row's sub-rows are the size - 1 rows after it)
  const open: number[] = [];
  for (let i = 0, o = 0; i < rows; i++, o += ${SPAN_ROW_W}) {
    const kind = tb[o + 5]! & 3, size = tb[o + 3]!;
    while (open.length > 0 && i >= open[open.length - 1]! + tb[open[open.length - 1]! * ${SPAN_ROW_W} + 3]!) open.pop();
    if (tb[o]! >= tb[o + 1]! || tb[o + 2]! < tb[o + 1]!) throw new Error('tok span row ' + i);
    if (size < 1 || i + size > rows || (kind !== 1 && size !== 1)) throw new Error('size row ' + i);
    if (kind === 1) { const nd = st.th[i] as Node; if (!inTree.has(nd)) throw new Error('row ' + i + ': its node is not in the tree'); if (tb[o + 6] !== nd.offset || tb[o + 7] !== nd.end) throw new Error('span row ' + i); }
    if (open.length > 0) {
      const q = open[open.length - 1]!, qo = q * ${SPAN_ROW_W};
      if (tb[o]! < tb[qo]! || tb[o + 1]! > tb[qo + 1]! || tb[o + 2]! > tb[qo + 2]! || i + size > q + tb[qo + 3]! || ${entryRid('tb[o + 4]')} === ${ENTRY_GID}) throw new Error('sub-row ' + i + ' outside row ' + q);
    } else {
      if (${entryRid('tb[o + 4]')} !== ${ENTRY_GID} || tb[o] !== prevEnd || kind !== 1 || st.th[i] !== oldKids[kid]) throw new Error('entry row ' + i + ' vs root kid ' + kid);
      prevEnd = tb[o + 1]!; kid++;
    }
    open.push(i);
  }
  if (kid !== oldKids.length) throw new Error('entry rows vs root kids: ' + kid + ' vs ' + oldKids.length);
}
` : ''}${FLAT_SITES ? `// validate: the entry group's rows against the old tree: one row per root child, in order, the
// rows partitioning the tokens, each row's handle and span its child's.
function assertEntriesVsNodes(st: SiteDoc, oldRoot: Node): void {
  const tb = st.tb!, rows = st.th.length, oldKids = oldRoot.children as Node[];${ENTRY_MULTI ? `
  // (head rows and slot rows: the root's children are the slots' handles in order; each head's
  // tokens follow the one before, its slot rows end where it ends, its size counts them)
  let kid = 0, prevEnd = 0, sub = 0;
  for (let i = 0, o = 0; i < rows; i++, o += ${SPAN_ROW_W}) {
    const kind = tb[o + 5]! & 3, head = tb[o + 4] !== 0;
    if (head) {
      if (tb[o]! >= tb[o + 1]! || tb[o + 2]! < tb[o + 1]! || (i > 0 && tb[o] !== prevEnd)) throw new Error('tok span entry ' + i);
      if (tb[o + 3] !== (kind === 3 ? sub + 1 : 1) || (kind !== 3 && sub !== 0)) throw new Error('size entry ' + i);
      for (let q = o - sub * ${SPAN_ROW_W}; q < o; q += ${SPAN_ROW_W}) if (tb[q + 1] !== tb[o + 1] || tb[q + 2] !== tb[o + 2] || tb[q]! < tb[o]!) throw new Error('slot row of entry ' + i);
      prevEnd = tb[o + 1]!; sub = 0;
      if (kind === 3) { if (st.th[i] !== null) throw new Error('head entry ' + i); continue; }
    } else { if (kind === 3) throw new Error('slot entry ' + i); sub++; }
    const hs = kind === 0 ? [] : kind === 1 ? [st.th[i]] : st.th[i] as any[];
    for (const h of hs) { if (oldKids[kid] !== h) throw new Error('slot entry ' + i); kid++; }
    if (kind === 1 && (tb[o + 6] !== (st.th[i] as Node).offset || tb[o + 7] !== (st.th[i] as Node).end)) throw new Error('span entry ' + i);
  }
  if (sub !== 0 || kid !== oldKids.length) throw new Error('entry count vs root kids: ' + kid + ' vs ' + oldKids.length);` : `
  if (rows !== oldKids.length) throw new Error('entry count vs root kids: ' + rows + ' vs ' + oldKids.length);
  for (let i = 0, o = 0; i < rows; i++, o += ${SPAN_ROW_W}) {
    const nd = oldKids[i]!;
    if (tb[o]! > tb[o + 1]! || tb[o + 2]! < tb[o + 1]! || (i > 0 && tb[o - ${SPAN_ROW_W} + 1] !== tb[o])) throw new Error('tok span entry ' + i);
    if (tb[o + 3] !== 1 || (tb[o + 5]! & 3) !== 1 || st.th[i] !== nd) throw new Error('slot entry ' + i);
    if (tb[o + 6] !== nd.offset) throw new Error('off entry ' + i);
    if (tb[o + 7] !== nd.end) throw new Error('end entry ' + i);
  }`}
}
` : ''}`;
  // A state's count of brackets, which can be large, stands above its other fields: a number below 2^30 is not an object of its own in V8. With the
  // open frames on top nearly every state of a YAML document was one, and a key took 3% longer.
  const code = `export type Edit = { start: number; end: number; text: string };
// A document's lexer state after a token, beside the token itself (its list of Toks, index for index), as one number, exact in every
// field (relex-family.ts metaLayout).
type AlignMeta = number;
${{
    brackets: `// flags (3 bits), the open frames (3), the open parens (29)
function am_pd(m: AlignMeta): number { return m / 64 >>> 0; }
function am_td(m: AlignMeta): number { return m >>> 3 & 7; }
function am_lc(m: AlignMeta): boolean { return (m & 1) !== 0; }
function am_lb(m: AlignMeta): boolean { return (m & 2) !== 0; }
function am_hd(m: AlignMeta): boolean { return (m & 4) !== 0; }
function mk_align(_fd: number, pd: number, lc: boolean, lb: boolean, hd: boolean, td: number): AlignMeta {
  return pd * 64 + td * 8 + (lc ? 1 : 0) + (lb ? 2 : 0) + (hd ? 4 : 0);
}`,
    flow: `// the open flow brackets
function am_fd(m: AlignMeta): number { return m; }
function mk_align(fd: number, _pd: number, _lc: boolean, _lb: boolean, _hd: boolean, _td: number): AlignMeta { return fd; }`,
    word: `// whether a frame is open (1 bit), the low (16 bits) and the high half (15) of a word
function am_fd(m: AlignMeta): number { return m >>> 1 & 0xffff; }
function am_pd(m: AlignMeta): number { return m >>> 17; }
function am_td(m: AlignMeta): number { return m & 1; }
function mk_align(fd: number, pd: number, _lc: boolean, _lb: boolean, _hd: boolean, td: number): AlignMeta { return (td > 0 ? 1 : 0) + fd * 2 + pd * 0x20000; }`,
  }[tsTarget.shared.metaLayout(ir)]}
// l with its tokens [a, b) replaced by from's first n, in place.${recovery && ir.slash ? ` _kw: a list whose replaced tokens are wanted (relexWin); _kr, from index _ka on: those.
let _kw: Toks | null = null, _kr: Toks | null = null, _ka = 0;` : ''}
function toks_splice(l: Toks, a: number, b: number, from: Toks, n: number): Toks {
${recovery && ir.slash ? '  if (l === _kw) { _ka = a; _kr = toks_slice(l, a, b); }\n' : ''}  const m = l.n + n - (b - a);
  if (3 * m >= l.a.length) toks_room(l, m + (m >> 3) + 8);
  l.a.copyWithin(3 * (a + n), 3 * b, 3 * l.n);
  l.a.set(from.a.subarray(0, 3 * n), 3 * a);
  if (12 * m + 3072 < l.a.length) l.a = l.a.slice(0, 3 * m);
  l.n = m;
  return l;
}
// A new list: l's first n tokens, then t's.
function toks_join(l: Toks, n: number, t: Toks): Toks { return toks_splice({ a: l.a.subarray(0, 3 * n), n, t: 0 }, n, n, t, t.n); }
function toks_shift(l: Toks, from: number, d: number): void { const a = l.a, e = 3 * l.n; for (let j = 3 * from; j < e; j += 3) { a[j] += d; a[j + 1] += d; } }
// Where list a (up to n) and b first differ from token i on, b's tokens read from j.
function toks_same(a: Toks, n: number, b: Toks, i: number, j: number): number { for (; i < n && j < b.n && ${[0, 1, 2].map((f) => `${tokCell('i', f, 'a')} === ${tokCell('j', f, 'b')}`).join(' && ')}; i++) j++; return i; }
// list with [a, b) replaced by from[0, n): in place, unless n is large (a splice passes one argument per element).
function list_splice<T>(list: T[], a: number, b: number, from: T[], n: number): T[] {
  if (n === b - a) { for (let i = 0; i < n; i++) list[a + i] = from[i]; return list; }
  if (n <= 4096) { list.splice(a, b - a, ...(n === from.length ? from : from.slice(0, n))); return list; }
  return list.slice(0, a).concat(from.slice(0, n), list.slice(b));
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
${reuseFns}`;
  return code;
}

const TS_TYPES: Record<Ty, string> = {
  log: 'never',   // (the log is the module's)
  int: 'number', lid: 'number', depth: 'number', pos: 'number', idx: 'number', byte: 'number', bool: 'boolean', str: 'string', meta: 'AlignMeta', tok: 'never',   // (three ints: splitToks)
  edit: 'Edit',
  metas: 'AlignMeta[]', toks: 'Toks', bools: 'boolean[]', depths: 'number[]', ints: 'number[]', cells: 'Cells', idxs: 'number[]', edits: 'Edit[]',
};
// Operator spelling and binding strength; unary is 90, a negative literal 7.
const TS_OPS: Record<BinOp, [string, number]> = {
  band: ['&', 0], bor: ['|', 0],
  or: ['||', 1], and: ['&&', 2], eq: ['===', 3], ne: ['!==', 3], lt: ['<', 4], ult: ['<', 4], le: ['<=', 4], gt: ['>', 4], ge: ['>=', 4], shr: ['>>', 5], shl: ['<<', 5], add: ['+', 6], sub: ['-', 6],
};
const TS_IND = '  ';
const tsWrap = (r: R, min: number): string => (r.prec < min ? `(${r.c})` : r.c);
const tsBlock = (lines: string[]): string[] => lines.map((l) => TS_IND + l);

// Shared-algorithm lowering: untyped numbers, GC-managed arrays (capacity is never reserved).
// A construct plan's slot reads (shape-plan.ts EXTERNS) are this target's slot arrays: printed in
// place, as the CST builder reads them (the slot layout, _hs / _sp / _tg, is this printer's).
// The row tables' cells (reuse-family.ts SITE_EXTERNS) are spelled as the array accesses they are:
// V8 does not always inline a one-line accessor into the family's loops (measured on an emitted
// parser: an edit of 5,000 top-level statements about 9% slower through the calls).
const SITE_CELL_TS: Record<string, (a: string[]) => string> = {
  siteNew: ([i]) => `_tb[${i}]!`,
  siteNewSet: ([i, x]) => `_tb[${i}] = ${x}`,
  siteOld: ([i]) => `_ob![${i}]!`,
  siteOldSet: ([i, x]) => `_ob![${i}] = ${x}`,
  siteSuf: () => '_rSufTok', siteSd: () => '_rSd', siteSb: () => '_rSb',
  siteIvLen: () => '(_sIvN >> 1)', siteIv: ([i]) => `_sIv[${i}]!`, siteIvIns: ([i, lo, hi]) => `_ivIns(${i}, ${lo}, ${hi})`,
};
const SHAPE_SLOT_TS: Record<string, (a: string[]) => string> = {
  slotVal: ([i]) => `_hs[${i}]`, slotIsNode: ([i]) => `(_sp[${i} * _SW + 4]! !== _sp[${i} * _SW + 1]!)`, slotTag: ([i]) => `_tg[${i}]!`, slotTop: () => '_n', slotRec: ([k]) => `_Q${k}`,
  slotOff: ([i]) => `_sp[(${i}) * _SW]!`, slotEnd: ([i]) => `_sp[(${i}) * _SW + 1]!`, srcText: ([a, b]) => `_src.slice(${a}, ${b})`,
  textSpan: ([a, b]) => `_src.slice(${a}, ${b})`,
  // An IdentifierName is its text when no name of the source has an escape.
  cookIdentSpan: ([a, b]) => `(_esc ? cook_identifierName(_src.slice(${a}, ${b})) : _src.slice(${a}, ${b}))`,
  // The one-slot check (its operands are an index expression and locals: evaluated more than once).
  // A reader-applied top's read under the attribute = true (its operands are an index expression
  // and an int: evaluated more than once).
  slotValT: ([i, m]) => `(_tb[${i}] ? _topR(${i}, ${m === '0' ? `_hs[${i}]` : `slotValV(${i}, ${m})`}) : ${m === '0' ? `_hs[${i}]` : `slotValV(${i}, ${m})`})`,
  topBit: ([c]) => `(_tbit = ${c})`,
  slotAt: ([i, lo, hi, t0, t1]) => `((${i}) >= ${lo} && (${i}) < ${hi} && _tg[${i}]! >= ${t0} && _tg[${i}]! <= ${t1} ? ${i} : -1)`,
};
// The TypeScript reserved words (strict mode and module code included): the one place a TypeScript identifier is made from a name (a local, parameter or function of the IR) is `tsIdent`; a reserved word takes a `_` suffix.
const TS_RESERVED = new Set(['arguments', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'eval', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield']);
const tsIdent = (n: string): string => (TS_RESERVED.has(n) ? `${n}_` : n);
// The engine's names the module spells with a leading underscore: the parse's state words, and the recovery interpreter's.
const TS_ENGINE_OWN = new Set(['bud', 'room', 'deepAt', 'conf', 'capped', 'form', 'tail', 'ctx', 'gw', 'mk', 'rec', 'tn', 'rb', 'rm', 'marks', 'opens', 'steps', 'scanned', 'finOff', 'deep', 'depReset', 'matchComp', 'rowsDown']);
const tsLowering: Lowering = {
  // the parser's state is the module's (one parse at a time: _door)
  engine: (f) => (TS_ENGINE_OWN.has(f) ? `_${f}` : f),
  engineLen: (f) => (f === 'toks' ? '_te' : null),
  splitToks: (parts) => parts.join(', '),
  rowSpans: true,
  units: UNITS,
  ident: tsIdent,
  num: { int: 'number', lid: 'number', depth: 'number', pos: 'number', idx: 'number', byte: 'number' },
  type: (t) => (isRecList(t) ? `${recName(t)}[]` : isRec(t) ? recName(t) : isOpt(t) ? `${recName(t)} | null` : isValList(t) ? 'ShapeValue[]' : isValTy(t) ? 'any' : TS_TYPES[t]),
  owns: false,
  noArena: true,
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
    vIsKind: (_cx, e, kind) => ({ c: `${e.c}?.[${J(SHAPE!.nodeKeys.kind)}] === ${J(kind)}`, prec: 3 }),
    vField: (cx, e, f, kinds, where) => cx.atom(kinds.length === 1 ? `${e.c}[${J(f)}]` : `_ofKind(${e.c}, ${J(kinds)}, ${J(where)})[${J(f)}]`, 'val_any', 'val_any'),
    vWith: (cx, e, fields, start, end, kinds, where) => { const k = SHAPE!.nodeKeys; return cx.atom(`{ ...${kinds.length === 1 ? e.c : `_ofKind(${e.c}, ${J(kinds)}, ${J(where)})`}, ${J(k.start)}: ${start.c}, ${J(k.end)}: ${end.c}${fields.map(([n, r]) => `, ${J(n)}: ${r.c}`).join('')} }`, 'val_any', 'val_any'); },
    vList: (cx, l) => cx.atom(l.c, 'val_any', 'val_any'),
    // The array is the value itself (the node's field): built in place.
    vNewList: (cx) => cx.atom('[]', 'vals_any', 'vals_any', { owned: true }),
    vPush: (_cx, l, r) => [`${l}.push(${r.c});`],
    vListOn: (cx, base, l, own) => cx.atom(`${own ? '_listOn' : '_listOf'}(${base.c} as ShapeValue[], ${l.c})`, 'val_any', 'val_any'),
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
      // (unsigned: each side cast, whole)
      if (op === 'ult') { const u = (c: string) => `(${c} >>> 0)`; return { c: `${u(a.c)} < ${u(b.c)}`, prec: 4 }; }
      const [sp, p] = TS_OPS[op];
      const side = (r: R, right: boolean): string =>
        (r.prec < p || (right && r.prec === p) || ((op === 'shr' || op === 'shl' || op === 'band' || op === 'bor') && r.prec < ATOM) || (COMPARISON.has(op) && r.prec >= 3 && r.prec <= 4) ? `(${r.c})` : r.c);
      return { c: `${side(a, false)} ${sp} ${side(b, true)}`, prec: p };
    },
    call: (name, args) => (SHAPE && name in SHAPE_SLOT_TS ? SHAPE_SLOT_TS[name]!(args) : name in SITE_CELL_TS ? SITE_CELL_TS[name]!(args) : name === 'lgNow' ? '_lg.length' : `${TS_ENGINE_OWN.has(name) ? '_' : ''}${name}(${args.join(', ')})`),
    len: (cx, l) => cx.atom(`${tsWrap(l, ATOM)}.${l.ty === 'toks' || l.ty === 'cells' ? 'n' : 'length'}`, 'int', 'number'),
    code: (cx, s, i) => cx.atom(`${tsWrap(s, ATOM)}.charCodeAt(${i.c})`, 'int', 'number'),
    hasAt: (cx, s, i, lit) => cx.atom(`${tsWrap(s, ATOM)}.startsWith(${J(lit)}, ${i.c})`, 'bool', 'bool'),
    inSet: (_cx, set, c) => ({ c: `${set}[${c.c}] === 1`, ty: 'bool', nat: 'bool', prec: TS_OPS.eq[1] }),
    runEnd: (cx, set, s, i) => cx.atom(`lexRunEnd(${s.c}, ${i.c}, ${set})`, 'int', 'number'),
    find: (cx, s, i, lit) => cx.atom(`lexFind(${s.c}, ${i.c}, ${J(lit)})`, 'int', 'number'),
    findAny: (cx, s, i, stops) => cx.atom(`${findAnyName(stops)}(${s.c}, ${i.c})`, 'int', 'number'),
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
      index: (l, i) => {
        if (l.ty !== 'toks') return { c: `${tsWrap(l, ATOM)}${l.ty === 'cells' ? '.a' : ''}[${i.c}]`, prec: ATOM };
        const list = l.eng ? undefined : tsWrap(l, ATOM), parts = [0, 1, 2].map((f) => tokCell(i.c, f, list)) as [string, string, string];
        return { c: parts.join(', '), prec: ATOM, parts };
      },
      metaInt: (cx, m, f) => cx.atom(`am_${f}(${m.c})`, 'int', 'number'),
      metaFlag: (cx, m, f) => cx.atom(`am_${f}(${m.c})`, 'bool', 'bool'),
      tokInt: (cx, t, f) => cx.atom(f === 'off' ? t.parts![0] : f === 'end' ? t.parts![1] : T[f](tokW(t.parts![2])), 'int', 'number'),
      tokNl: (cx, t) => cx.atom(T.nl(tokW(t.parts![2])), 'bool', 'bool'),
      editInt: (cx, e, f) => cx.atom(`${e.c}.${f}`, 'int', 'number'),
      editText: (cx, e) => cx.atom(`${e.c}.text`, 'str', 'str'),
      tokText: (cx, s, t) => cx.atom(`${tsWrap(s, ATOM)}.slice(${t.parts![0]}, ${t.parts![1]})`, 'str', 'str'),
      substr: (cx, s, a, b) => cx.atom(`${tsWrap(s, ATOM)}.slice(${a.c}, ${b.c})`, 'str', 'str'),
      lidOf: (cx, s) => cx.atom(`lid_of(${s.c})`, 'lid', cx.nat('lid')),
      mkMeta: (cx, fs) => cx.atom(`mk_align(${fs.map(([, r]) => r.c).join(', ')})`, 'meta', 'meta'),
      shiftTok: (cx, t, d) => cx.tokR(d.c === '0' ? t.parts! : [`${t.parts![0]} + ${tsWrap(d, 6)}`, `${t.parts![1]} + ${tsWrap(d, 6)}`, t.parts![2]]),
      retok: (cx, t, e, k) => cx.tokR([t.parts![0], e.c, `${t.parts![2]} & ${~(KID_MAX << 3)} | ${tsWrap(k, ATOM)} << 3`]),
      tokEq: (_cx, a, b) => ({ c: a.parts!.map((p, i) => `${p} === ${b.parts![i]}`).join(' && '), ty: 'bool', nat: 'bool', prec: TS_OPS.and[1] }),
      metaEq: (_cx, a, b) => ({ c: `${a.c} === ${b.c}`, ty: 'bool', nat: 'bool', prec: TS_OPS.eq[1] }),
      splice: (_cx, s, a, b, ins) => ({ c: `${tsWrap(s, ATOM)}.slice(0, ${a.c}) + ${ins.c} + ${tsWrap(s, ATOM)}.slice(${b.c})`, ty: 'str', nat: 'str', prec: TS_OPS.add[1] }),
      newList: (cx, ty, _cap, text) => cx.atom(ty === 'toks' || ty === 'cells' ? `${ty}_new(${text === undefined ? '0' : `${tsWrap(text, ATOM)}.length`})` : '[]', ty, ty, { owned: true }),
      noLog: () => { throw new Error('ts: the lexer reads the log from the module'); },
      falses: (cx, n) => cx.atom(`new Array<boolean>(${n.c}).fill(false)`, 'bools', 'bools', { owned: true }),
      zeros: (cx, n) => cx.atom(`new Array<number>(${n.c}).fill(0)`, 'ints', 'ints', { owned: true }),
    },
    stmt: {
      setAt: (id, i, val, elem, ty) => [elem === 'tok' ? `tok_set(${id}, ${i}, ${val});` : `${id}${ty === 'cells' ? '.a' : ''}[${i}] = ${val};`],
      push: (_cx, l, rs, ty) => (ty === 'toks' ? rs.map((r) => `tok_push(${l}, ${r.c});`) : ty === 'cells' ? [`${rs.length === 1 ? 'cell' : 'cells'}_push(${l}, ${rs.map((r) => r.c).join(', ')});`] : [`${l}.push(${rs.map((r) => r.c).join(', ')});`]),
      truncate: (_cx, l, r, ty) => [`${l}.${ty === 'toks' ? 'n' : 'length'} = ${r.c};`],
      spliceIn: (_cx, l, ty, a, b, from, n) => [`${l} = ${ty === 'toks' ? 'toks' : 'list'}_splice(${l}, ${a.c}, ${b.c}, ${from.c}, ${n.c});`],
      shiftFrom: (_cx, l, from, d) => [`toks_shift(${l}, ${from.c}, ${d.c});`],
      // (in a document's parse the list is a copy whose entries are the document's: the entry is copied first)
      carryAt: (_cx, l, i, d, f) => [`${l}[${i.c}] += (${d.c}) * 64 + ((${l}[${i.c}] & 7 ^ ${f.c}) - (${l}[${i.c}] & 7));`],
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
      lexStep: (_cx, s) => [`({ ${[s.posName === 'pos' ? 'pos' : `pos: ${s.posName}`, ...s.state, s.err === 'err' ? 'err' : `err: ${s.err}`].join(', ')} } = lexFrom(${s.text.c}${s.goal ? `, ${s.goal.c}` : ''}, ${s.pos}, ${[...s.state, ...(s.records ? [s.metas ?? 'null'] : []), ...(s.slash ? [s.sl ?? 'null'] : []), s.out].join(', ')}, 1${s.total ? ', true' : ''}));`],
      lexAll: (_cx, s) => [`${s.total ? 'let' : 'const'} [${s.out}, ${s.err}] = lexAll(${s.text.c}${s.goal ? `, ${s.goal.c}` : ''}${s.total ? ', true' : ''});`],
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

// The checks region (EmitOptions.checks): `check`, the diagnostics of a grammar's static semantics on a finished tree.
// The evaluator is shared (src/ir/check.algo.ts); this prints its tree access over Leaf / Node objects (a table of the
// nodes and leaves met on the way up: the children of one node side by side; a leaf is -1 - its place), its map of names
// and the entry.
function checksRegionTs(ir: ParserIR, shared: SharedAlgorithms, checks: Checks, recovery: boolean): string {
  const plan = shared.checkPlan(checks, ir), { ids, ar } = plan, fam = shared.checkFamily(plan, recovery, !recovery);
  const map = (xs: readonly string[], from: number, skip = 0): string => `new Map<string, number>(${J(xs.slice(skip))}.map((s, i) => [s, i + ${from + skip}]))`;
  const opt = (i: (typeof plan.inputs)[number]): string => (i.type === 'bool' ? 'boolean' : i.values!.map((v) => J(v.text)).join(' | '));
  return `
// ── Checks: ${checks.spec.name} ──
${fam.table}
const _CK_RULES = ${map(ar.ruleNames, 0)};
const _CK_KINDS = ${map(ar.ttNames, ar.ruleNames.length)};
const _CK_LITS = ${map(ids.lids, ar.ruleNames.length + ar.ttNames.length, 1)};
const _CK_MSG: readonly (readonly [id: string, message: string])[] = ${J(plan.messages.map((m) => [m.id, m.message]))};
let ckSrc = '', ckBh = -1, ckBa = 0, ckKh = -1, ckVm = 0, ckPc = 0, ckNk = 0, ckLo = 0, ckHi = 0, ckFv = 0, ckAcc = 0, ckCr = 0, ckCc = 0, ckMo = 0, ckMs = 0, ckAt = 0, ckCa = -1, ckCv = 0, ckE0 = 0, ckE1 = 0;
let ckSv: number[] = [], ckKs: number[] = [], ckCx: number[] = [], ckSt: number[] = [], ckDg: number[] = [], ckBg: number[] = [], ckBs: number[] = [], ckBl: number[] = [], ckMk: number[] = [], ckBf: number[] = [];
// The tree's nodes and leaves, per node its first child's place and its row; the names, numbered from 1.
let _ckN: Cst[] = [], _ckF: number[] = [], _ckR: number[] = [], _ckW: number[] = [], _ckNames: string[] = [], _ckIds = new Map<string, number>();
function ckOpen(h: number): number {
  const kids = (_ckN[h] as Node).children;
  _ckF[h] = _ckN.length;
  for (const k of kids) { _ckN.push(k); _ckF.push(0); _ckR.push(0); _ckW.push(0); }
  return kids.length;
}
function ckKids(h: number): number { return (_ckN[h] as Node).children.length; }
function ckKid(h: number, i: number): number { const x = _ckF[h]! + i; return (_ckN[x] as Node).rule === undefined ? -1 - x : x; }
function ckFirst(h: number): number { return _ckF[h]!; }
function ckKidAt(x: number): number { return (_ckN[x] as Node).rule === undefined ? -1 - x : x; }
function ckRule(h: number): number { return _CK_RULES.get((_ckN[h] as Node).rule) ?? -1; }
function ckSym(x: number): number {
  if (x >= 0) return ckRule(x);
  const l = _ckN[-1 - x] as Leaf;
  return (l.tokenType === '$keyword' || l.tokenType === '$punct' ? _CK_LITS.get(ckSrc.slice(l.offset, l.end)) : _CK_KINDS.get(l.tokenType)) ?? -1;
}
function ckOff(x: number): number { return _ckN[x < 0 ? -1 - x : x]!.offset; }
function ckEnd(x: number): number { return _ckN[x < 0 ? -1 - x : x]!.end; }
function ckRow(h: number): number { return _ckR[h]!; }
function ckRowSet(h: number, r: number): void { _ckR[h] = r; }
function ckNeed(h: number): number { return _ckW[h]!; }
function ckNeedSet(h: number, n: number): void { _ckW[h] = n; }
${recovery ? `function ckBroken(h: number): boolean { const r = (_ckN[h] as Node).rule; return r === '$error' || r === '$missing'; }
` : ''}function _ckName(s: string): number {
  let i = _ckIds.get(s);
  if (i === undefined) _ckIds.set(s, i = _ckNames.push(s));
  return i;
}
function ckNameAt(a: number, b: number): number { return _ckName(ckSrc.slice(a, b)); }
function ckNextEsc(i: number): number { const e = ckSrc.indexOf('\\\\', i); return e < 0 ? ckSrc.length : e; }
function ckNameOf(): number { let s = ''; for (const c of ckBf) s += String.fromCodePoint(c); return _ckName(s); }
${fam.methods}
/** What a caller knows of the text the tree is of; what is left out has the default of ${checks.spec.name}. */
export interface CheckContext { ${plan.inputs.map((i) => `${i.name}?: ${opt(i)}`).join('; ')} }
/** One thing the grammar's rules cannot say: the check's id, its message and the span it names. \`related\`: the earlier place that
 * makes this one an error (the first declaration of a name declared twice). */
export interface CheckDiagnostic { id: string; message: string; offset: number; end: number; related?: { offset: number; end: number } }
/** Every static error of the tree \`root\` that parse(src) gave, in the order of the text (a node's own before its descendants').
 * ${recovery ? 'A tree with a repair (parseTotal) is refused, it throws: what is missing in one would make names look undeclared. A text with only a token in error (a wrong escape, a string without its end) has a whole tree, which is checked.' : 'The tree must be the parse\'s own: a changed one is not checked for what the grammar allows.'} */
export function check(root: Node, src: string, context: CheckContext = {}): CheckDiagnostic[] {
  if (_tab_ckT.length === 0) _tab_ckT = unpackInts(_TABS_ckT);
  let word = ${plan.root};
${plan.inputs.map((i) => i.type === 'bool'
    ? `  if (context.${i.name} !== undefined) word = word & ~${i.mask * 2 ** i.shift} | (context.${i.name} ? ${2 ** i.shift} : 0);`
    : `  if (context.${i.name} !== undefined) {
    const v = ${i.values!.map((v) => `context.${i.name} === ${J(v.text)} ? ${v.id} : `).join('')}-1;
    if (v < 0) throw new Error('check: ${i.name} is one of ${J(i.values!.map((v) => v.text).join(', ')).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}, not ' + JSON.stringify(context.${i.name}));
    word = word & ~${i.mask * 2 ** i.shift} | v << ${i.shift};
  }`).join('\n')}
  ckSrc = src; ckMo = 0; ckMs = 0; ckCa = -1; ckE0 = ckE1 = 0;
  ckBg = [0, 0, 0, 0]; ckSv = [0]; ckDg = []; _ckN = [root]; _ckF = [0]; _ckR = [0]; _ckW = [0]; ckKh = -1;
  try {
    ${recovery ? `const bad = ckUp(0);
    if (bad >= 0) throw new Error('check: the tree has a repair at offset ' + ckOff(bad) + ' (check the tree of a text that parses)');` : 'ckUp(0);'}
    ckDown(0, word);
    const out: CheckDiagnostic[] = [];
    for (let i = 0; i < ckDg.length; i += 6) {
      const [id, message] = _CK_MSG[ckDg[i]!]!, n = ckDg[i + 5]!;
      const d: CheckDiagnostic = { id, message: n > 0 ? message.replaceAll('{name}', () => _ckNames[n - 1]!) : message, offset: ckDg[i + 1]!, end: ckDg[i + 2]! };
      if (ckDg[i + 3]! >= 0) d.related = { offset: ckDg[i + 3]!, end: ckDg[i + 4]! };
      out.push(d);
    }
    return out;
  } finally {
    // (nothing of the tree or its text is kept)
    ckSrc = ''; _ckN = []; _ckF = []; _ckR = []; _ckW = []; _ckNames = []; _ckIds = new Map(); ckSv = []; ckKs = []; ckCx = []; ckSt = []; ckDg = []; ckBg = []; ckBs = []; ckBl = []; ckMk = []; ckBf = [];
  }
}
`;
}

export const tsTarget = defineParserTarget({
  name: 'typescript',
  ext: 'ts',
  lowering: tsLowering,
  trail: true,
  openRows: true,
  emitParser(grammar: Grammar, shared: SharedAlgorithms, opts: EmitOptions): string {
    const ir = keepsCallsAs(portableIR(grammar, FACTS, opts.entries), opts);
    if (opts.shape) {
      if (opts.recovery) throw new Error('tsTarget: a shape-building parser has no total parsing yet (emit options `shape` and `recovery` together)');
      if (opts.shape.source !== grammar) throw new Error('tsTarget: the shape was defined on another grammar object than the one emitted');
      const plan = shared.shapePlan(opts.shape, ir);
      SHAPE = plan;
      try { return withFresh(dropUnreferenced(emitTsLibrary(plan.ir, buildLexIdPlan(plan.ir), shared) + '\n' + shared.shapeFamily(plan) + (opts.trivia ? triviaRegionTs(plan.ir, shared) : ''))); } finally { SHAPE = null; }
    }
    const rec = !!opts.recovery;
    TRAIL_VERIFY = TOK_VERIFY = opts.recovery === 'verify'; OPEN_ROWS = opts.openRows === true;
    try { return withFresh(dropUnreferenced(emitTsLibrary(ir, buildLexIdPlan(ir), shared, rec) + (rec ? recoveryRegionTs(ir, shared, opts.recovery === 'verify') : '') + (opts.trivia ? triviaRegionTs(ir, shared, rec) : '') + (opts.checks ? checksRegionTs(ir, shared, opts.checks, rec) : ''))); } finally { TRAIL_VERIFY = TOK_VERIFY = false; }
  },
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
function _opLid(t: Tok): number { _opN = 1; _opEnd = ${T.end('t', 'pos')}; return ${T.lid('t')}; }
function _matchComp(_lid: number): boolean { return false; }`;
  }
  return `${head}
const _GT_COMP: Record<string, number> = { ${ir.gtComps.map((c) => `${J(c)}: ${lidOf(ids, c)}`).join(', ')} };
function _opLid(t: Tok): number {
  _opN = 1; _opEnd = ${T.end('t', 'pos')};
  if (${compLeadLids(ids).map((l) => `${T.lid('t')} !== ${l}`).join(' && ')}) return ${T.lid('t')};
  let lid = ${T.lid('t')};
  for (let j = pos + 1; j < ${T.n()}; j++) {
    const u = ${T.at('j')};
    if (${T.kid('u')} !== 0${PLACE ? ` && ${T.kid('u')} !== ${ids.kids.length}` : ''} || ${T.off('u', 'j')} !== _opEnd || ${T.end('u', 'j')} !== ${T.off('u', 'j')} + 1) break;
    const c = _GT_COMP[_src.slice(${T.off('t', 'pos')}, ${T.end('u', 'j')})];
    if (c === undefined) break;
    lid = c; _opN++; _opEnd = ${T.end('u', 'j')};
  }
  maxLook = Math.max(maxLook, pos + _opN + 1);
  return lid;
}
function _matchComp(lid: number): boolean {
  const t = peek();
  if (${T.none('t')} || _opLid(t) !== lid) return false;
  pos += _opN; return true;
}`;
}

// The place of an error (place.algo.ts): the marks, the runs, and what a refused parse leaves for its error.
function placeRuntimeTs(ir: ParserIR, ids: LexIdPlan): string {
  const mark = ids.lids.length, kinds = ids.kids.length, brackets = hasFollowSteps(ir);
  return `
${brackets ? `function placeClear(): void { bmOpen(); }
function placeHide(p: number): void { ${placePairs(ir, ids).map(([o, c]) => `hide(${o}, ${c}, p);`).join(' ')} }
function placeStop(): void { if (_deepAt < 0) { _deepAt = pos; _bud -= ${DEPTH_STICKY}; } }
` : ''}function placeMark(i: number, on: boolean): void {
  if (i >= toks.n) { tok_push(toks, _src.length, _src.length, ${TOK_BIT | 1} | ${mark} << 14); setToks(toks); return; }
  const j = 3 * i + 2, t = toks.a[j]!, lid = t >>> 14;
  if (lid === ${mark}) { if ((t >> 3 & ${KID_MAX}) === 0) { toks.n--; _te = toks.n; } else toks.a[j] = t & ${(1 << 14) - 1}; }
  else if (lid === 0) toks.a[j] = t | ${mark} << 14; else toks.a[j] = on ? t + ${kinds << 3} : t - ${kinds << 3};
}
function placeParse(): void { pos = 0; lookReset(); _depReset();${hasFailMemo(ir) ? ' cfmOpen();' : ''}${ir.calls ? ' cfmMay();' : ''} _n = 0;${SITES ? ' _tn = 0;' : ''} ${rootTs(ir)}; }
${emitPlaceFamily(tsLowering, ir, true)}
// The token a refused parse's error names, and whether what stands before it is a whole text.
let _at = 0, _rest = false;
${SHAPE ? '' : 'const _nobody: Builder<any> = { leaf: () => null, node: () => null };\n'}function _placed<T>(root: T): T {
  if (_ok) return root;
  const end = pos, deep = _deepAt${SHAPE ? '' : ', b = _builder'};
  _at = pos; _rest = false;
  if (deep < 0) { ${SHAPE ? '' : '_builder = _nobody; '}_at = place(); _rest = _eok && _at === end;${SHAPE ? '' : ' _builder = b; _hs.fill(null);'} }
  _deepAt = deep;
  return root;
}
`;
}

// The `ahead` test: whether the next token is in tokenSets[k] (see tokenSetBits), compared with `is`.
function tokenSetRuntime(ir: ParserIR, ids: LexIdPlan, guessFn: string): string {
  const b = tokenSetBits(ids, ir.tokenSets);
  return `const _SET_WIDTH = ${b.width};
const _SET_KID = ${b.kidBase};
const _SETS = new Uint32Array([${b.words.join(', ')}]);
function inSet(k: number, t: Tok): boolean {
  const w = k >>> 5;
  return (((_SETS[${T.lid('t')} * _SET_WIDTH + w]! | _SETS[(_SET_KID + ${T.kid('t')}) * _SET_WIDTH + w]!) >>> (k & 31)) & 1) === 1;
}
function ahead(k: number, is: boolean): boolean {
  return inSet(k, peek()) === is;
}
// Whether the next token is a word the context in force reserves (ParserIR.ctxWords): with the
// \`ahead\` test of the guard's own set, an \`aheadCtx\` test. Outside every context it reads nothing.
${ctxWordLids(ir, ids).length ? `function ctxWord(): boolean {
  if ((_ctx & ${ctxWordBits(ir)}) === 0) return false;
  return inCtxWords(peek());
}
// Whether t is a word the context in force reserves (a guard's lead test reads the buffered token).
function inCtxWords(t: Tok): boolean {
  return (_ctx & ${ctxWordBits(ir)}) !== 0 && (false${ctxWordLids(ir, ids).map((w) => ` || ((_ctx & ${w.bit}) !== 0 && ${T.lid('t')} === ${w.lid})`).join('')});
}` : `function ctxWord(): boolean { return false; }`}
${hasFollowSteps(ir) ? `// Whether token i is in set k (the bracket check's follow, cursor.algo.ts).
function followIn(k: number, i: number): boolean { return inSet(k, ${T.at('i')}); }
` : ''}${hasBracketCells(ir) ? `// The bracket matches' cells (cursor.algo.ts bmAt), kept from parse to parse: bmOpen clears the
// ones the last parse wrote (_bmLog), so opening costs what that parse found, not the stream's length.
// _bmNone: the shortest stream a -1 cell was written over.
let _bm = new Int32Array(0), _bmLog: number[] = [], _bmNone = 0x7fffffff;
function bmOpen(): void { for (let j = 0; j < _bmLog.length; j++) _bm[_bmLog[j]!] = 0; _bmLog.length = 0; _bmNone = 0x7fffffff; }
function bmAt(i: number): number { return i < _bm.length ? _bm[i]! : 0; }
function bmPut(i: number, v: number): void {
  if (i >= _bm.length) { const g = new Int32Array(Math.max(i + 1, ${T.n()}, 2 * _bm.length)); g.set(_bm); _bm = g; }
  if (_bm[i] === 0) _bmLog.push(i);
  _bm[i] = v;
}
function bmNoneOk(): boolean { return ${T.n()} <= _bmNone; }
function bmNoneSet(): void { if (${T.n()} < _bmNone) _bmNone = ${T.n()}; }${hasSlashSkips(ir) ? `\nfunction slAt(k: number): number { return _sl[k]!; }\nfunction slHas(): boolean { return toks === _slOf; }\n// cursor.algo.ts slashFrom, without a call for each token\nfunction slashFrom(i: number, lim: number): number { const ts = toks, a = i; for (; i < lim; i++) { const t = ${T.at('i', 'ts')}; if (${slashToksTs(ir, ids, guessFn)}) break; } slRan += i - a; return i; }\nfunction slLen(): number { if (!slHas()) { _sl = []; for (let i = slashFrom(0, ${T.n('toks')}); i < ${T.n('toks')}; i = slashFrom(i + 1, ${T.n('toks')})) _sl.push(i); _slOf = toks; } return _sl.length; }` : ''}
` : ''}// Whether the token after the current one is in set k (a longest-match candidate's SECOND guard).
function secondIn(k: number): boolean {
  maxLook = Math.max(maxLook, pos + 2);
  return pos + 1 < ${T.n()} && inSet(k, ${T.at('pos + 1')});
}${ir.rules.some((r) => (r.kind === 'rd' ? r.altGuard : [...r.nudSeqGuard, ...r.nudCappedGuard]).some((g) => g?.paths)) ? `
// Whether the token n after the current one is in set k (Guard.paths).
function nthIn(n: number, k: number): boolean {
  maxLook = Math.max(maxLook, pos + n + 1);
  return pos + n < ${T.n()} && inSet(k, ${T.at('pos + n')});
}` : ''}`;
}

// A markup container's tests (parser-ir.ts MkOp) over the cursor: the register _mk is the index of
// the element's name token; the name tests are the shared family's (lex-family.ts containerFns).
function markupRuntimeTs(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms): string {
  const m = ir.container!, tagOpen = ir.elements!.tagOpen;
  return `let _mk = 0;
function _mkOpen(): boolean { _mk = pos - 1; return true; }
${m.optionalEnd.length ? `function _mkMore(): boolean {
  const t = peek();
  if (${T.none('t')} || ${T.lid('t')} !== ${lidOf(ids, tagOpen)}) return true;
  maxLook = Math.max(maxLook, pos + 2);
  if (pos + 1 >= ${T.n()}) return true;
  const u = ${T.at('pos + 1')};
  return !((${m.nameKinds.map((k) => `${T.kid('u')} === ${kidOf(ids, k)}`).join(' || ') || 'false'}) && ${shared.markupFn('trigger')}(_src, ${T.off('o', '_mk')}, ${T.end('o', '_mk')}, ${T.off('u', 'pos + 1')}, ${T.end('u', 'pos + 1')}));
}
` : ''}${m.back ? `function mkText(i: number, j: number): boolean { const a = ${T.of('i', 'off')}, b = ${T.of('j', 'off')}; let n = ${T.of('i', 'end')} - a; if (${T.of('j', 'end')} - b !== n) return false; while (n-- > 0) if (_src.charCodeAt(a + n) !== _src.charCodeAt(b + n)) return false; return true; }
function _mkSame(): boolean { return mkNames(_mk, ${lidOf(ids, m.back.open)}, ${kidOf(ids, m.back.close)}); }
` : `function _mkSame(): boolean { return ${shared.markupFn('same')}(_src, ${T.off('o', '_mk')}, ${T.end('o', '_mk')}, ${T.off('t', 'pos - 1')}, ${T.end('t', 'pos - 1')}); }
`}${m.optionalEnd.length ? `function _mkOptional(): boolean { return ${shared.markupFn('optional')}(_src, ${T.off('o', '_mk')}, ${T.end('o', '_mk')}); }
` : ''}`;
}

// One door for every parse (the emitted `_door`, uncommented there to keep every module small): the parse state is the
// module's, so a public parse or document entry runs its parse through `_door`, which throws when a parse of the module is
// running (a builder callback calling back in), and, when an exception passes it (a builder that throws), gives every
// variable of the module its first value again (`_fresh`, made from the module's own declarations: ts-state.ts). What a parse
// refuses is said behind the door (verdict: the state of a parse that ended is still there), so a refused text costs no reset.
// tokenize / tokenizeTotal touch no parse state: unguarded.
// A validating Doc edit clears `_busy` once its parse is done, before checkTreeEq calls parse().
// A total document's edit refuses first (`_idle()`), before it assigns its text and
// tokens; its reparse takes the door (a refused nested edit leaves the document as it was).
// The trail's run-time part (trail.algo.ts externs and the candidate hooks) in a grammar with slash forms.
// The log `_lg` (offset * 2 + form; the lexer reads it, rxAt, sorted: `_so`, emptied where the log changes); the lexer's per-token states `_mt` and
// long readers `_lk`, made at a parse's first demand (lgPush) over token lists of the parse's own: copies of the
// document's where a document parses (`_gm`, `_gl`: its states and long readers, whose own lists stay as they are:
// the next edit's window relex needs them), a scan of the text otherwise; a candidate's mark on `_mks`
// (pushed at its start, _cmk, which also gives the child stack's height the candidate keeps as its slot c;
// popped at its end, _bk).
// A re-bind's capped operand reads the token list as if it ended before the cap (rbCapped: _te, the count the
// parse reads): a demand there re-lexes the whole list and finds the count again from the innermost cap's
// offset (_cc; -1: none open; capCut), as the interpreter maps its parseLimit. The common prefix with the old
// list is the whole lists' (cut at an equal prefix, they end at the same token), the common suffix none.
// The scan maps its own indices back from offsets (rebind.algo.ts `relex`); a re-lex starts the re-bind
// memo's next epoch (toksNew: rbmNew).
// A text the lexer's guesses do not lex may lex in the forms the parse demands (a regex guessed after
// `}` that swallows a quote): the parse runs on the tokens before the error (lexP; a re-lex that meets
// one keeps those too, _lxBad: the lexer's states and tokens of a fresh scan, which stops there), and
// the text's lexer error, if the lex with the forms it demanded still meets one, is thrown after it
// (runW). (The interpreter lexes such a text totally instead; the verdicts agree: a parse that accepts
// reads no token at or past an error, and the final stream must lex without one in both.)
// A recovering parse (the emit option \`recovery\`), and a strict run over a total lex that found an error, read a
// total lex's tokens (_tot, set by parseTotalToks): a demand there lexes the whole text totally again, which the
// strict window relex does not do. What the recovery interpreter keeps of the text ahead is offsets
// (recovery-family.ts RM_*), its marks hold the log's length, and enGen names the log's state (each entry's id is
// its own, so the last one's stands for the whole log).
// The end of a parse (runW): the demands at or past where it ended read no token it took and are undone, as a
// candidate's are (settle), so a rejected text's error is of the forms the parse kept.
// toksNew: toks is another list (a relex's, or the total lex's again after a strict run that demanded):
// the caches by token index start again, and the slash list is made from the tokens when next asked
// (slLen: a list the lexer kept none for, a document's or a relex's, gets one; a document changes its
// lists in place, so its parse entries (parseWithToks, the total document's) drop the list too).
// docLexBadTs: with slash forms a document's text whose lex fails (the lexer's guess may be what fails)
// is parsed on the tokens before the error, as parse() does (lexP); its error (lexError()) is the lex's
// in the forms the parse demanded, none where those lex; its lists stay empty (the next edit relexes all).
// siteEnd: a parse that demanded a slash form (_mt !== null) recorded rows over a stream the document's
// lists are not: the next edit adopts none of them.
// _sl / _slOf: the slash tokens' indices of the last lexAll (or made by slLen) and the tokens they index (cursor.algo.ts slAt).
// Whether the emission checks each re-lex (trail.algo.ts `verify`; set by emitParser).
let TRAIL_VERIFY = false;
function trailRuntimeTs(ir: ParserIR, recovery: boolean, guessFn: string): string {
  const cap = hasRebind(ir), tf = tplCookedUsed(ir), mend = recovery && hasMend(ir);
  const gw = gwTs(ir, '_gw'), lexT = mend ? 'lexT()' : `lexAll(_src${gw}, true)[0]`, lexOf = mend ? `(_tot ? lexT() : lexAll(_src${gw})[0])` : `lexAll(_src${gw}, _tot)[0]`;
  return `${recovery ? `let _tot = false, _gid = 0;
const _lgi: number[] = [];
function enGen(): number { return _lg.length === 0 ? 0 : _lgi[_lg.length - 1]!; }
function enOff(i: number): number { return i < 0 ? -1 : i < ${T.n('toks')} ? ${T.of('i', 'off', WHOLE)} : 2147483647; }
function enAt(o: number): number { let a = 0, b = ${T.n()}; while (a < b) { const m = (a + b) >> 1; if (${T.of('m', 'off')} < o) a = m + 1; else b = m; } return a; }
` : ''}let _lg: number[] = [], _so: number[] = [], soK = 0, lgTaken = false, _mt: AlignMeta[] | null = null, _lk: number[] = [];
let _gm: AlignMeta[] | null = null, _gl: number[] = [];
${recovery ? `function lgGen(m: number): number { return m === 0 ? 0 : _lgi[m - 1]!; }
function kpGen(e: number): number { return _kp[e]!.g; }
// The strict parse's re-lexes, one entry each: the id of the log its old list was lexed in, that list's count n, and its tokens w from index a on that
// it replaced. They live as long as the run (kpEnd), together at most twice the live list's tokens and 65,536.
let _ks: { g: number; n: number; a: number; w: Toks }[] = [], _ksn = 0;
function kpStep(m: number, e: number): number {
  const g = lgGen(m), l = toks;
  let x = _ks.length - 1, r = e;
  while (x >= 0 && _ks[x]!.g !== g) x--;
  if (x < 0) return -1;
  for (; x < _ks.length; x++) {
    const { n, a, w } = _ks[x]!, i = r - a;
    if (i < 0) continue;
    if (i < ${T.n('w')} && (i === 0 || ${T.of('i - 1', 'off', 'w')} !== ${T.of('i', 'off', 'w')})) {
      const o = ${T.of('i', 'off', 'w')};
      let b = ${T.n('l')};
      for (r = 0; r < b;) { const k = (r + b) >> 1; if (${T.of('k', 'off', 'l')} < o) r = k + 1; else b = k; }
      break;
    }
    if (i < w.n) { r += l.n - n; break; }
    r += (x + 1 < _ks.length ? _ks[x + 1]!.n : l.n) - n;
  }
${TRAIL_VERIFY ? `  kpOld(m, 0, 0);
  const t = _kp.pop()!.t, o = e < t.n && (e === 0 || ${T.of('e - 1', 'off', 't')} !== ${T.of('e', 'off', 't')}) ? ${T.of('e', 'off', 't')} : 2147483647; let k = 0; while (k < l.n && ${T.of('k', 'off', 'l')} < o) k++;
  const v = o === 2147483647 ? l.n + e - t.n : k;
  if (v !== r) throw new Error(\`a token list: extent \${e} is \${r} through the re-lexes, \${v} by the lists\`);
` : ''}  return r;
}
function kpOld(m: number, _lo: number, _hi: number): void {
  const l = _lg.splice(m)${hasSlashSkips(ir) ? ', s = _sl, o = _slOf' : ''}; _so = [];
  const t = ${lexOf};
  ${TRAIL_VERIFY ? 'const same = (a: Toks): void => { const u = ' + lexOf + '; if (a.n !== u.n || toks_same(a, a.n, u, 0, 0) !== a.n) throw new Error(\'a token list is not what the text lexes to\'); };\n  same(t); ' : ''}_kp.push({ o: 0, l: _lg.slice(), g: lgGen(m), t }); _lg.push(...l); _so = [];${TRAIL_VERIFY ? ` same(toks);` : ''} ${hasSlashSkips(ir) ? '_sl = s; _slOf = o;' : ''}
}
function kpToks(e: number): number { return _kp[e]!.t.n; }
function kpTok(e: number, i: number): number { const l = _kp[e]!.t; return ${T.of('i', 'off', 'l')}; }
` : ''}const _mks: number[] = [];
function lgLen(): number { return _lg.length; }
function lgAt(k: number): number { return _lg[k]!; }
function lgSet(k: number, v: number): void { _lg[k] = v; _so = [];${recovery ? ' _lgi[k] = ++_gid;' : ''} }
function lgPush(v: number): void { ${relexCuts(ir) ? 'if (cutOff(_lxK)) { _cutAsk = true; _lg.push(v); return; } ' : ''}${recovery ? `_lgi[_lg.length] = ++_gid; if (_tot) { if (_mt === null) { _mt = [];${SITES ? ' _ob = null;' : ''} } } else ` : ''}if (_mt === null) { if (_gm !== null) { _mt = _gm.slice(); setToks(toks_slice(toks, 0, toks.n)); _lk = _gl.slice(); } else { const [m, t] = scanMetaToks(_src${gwTs(ir, '_gw')}); _mt = m; setToks(t); _lk = []; }${SITES ? ' _ob = null;' : ''}${hasRebind(ir) ? ' if (_cc >= 0) capCut();' : ''} } _lg.push(v); _so = []; }
function lgCut(n: number): void { _lg.length = n; _so = []; }
function soLen(): number { return _so.length; }
function soAt(k: number): number { return _so[k]!; }
function soSet(k: number, v: number): void { _so[k] = v; }
function soPush(v: number): void { _so.push(v); }${ir.elements?.signature ? `
function lgSig(o: number): number { ${tsTake(['v', 're'], guessFn, '_src, o')} let k = pos; while (k < ${T.n()} && ${T.of('k', 'off')} < re) k++; if (k >= maxLook) maxLook = k + 1;${STAY ? ' _sigAsk = true;' : ''} return v; }${STAY ? '\nlet _sigAsk = false;   // lgSig answered from the text: an edit inside a token may change the answer (createTotalDoc `stay`)' : ''}` : ''}
let relexWin_r1 = 0;
function relexWin(o: number): number {${relexCuts(ir) ? `\n  if (cutOff(_lxK)) { relexWin_r1 = 0; return ${T.n()}; }` : ''}${recovery ? `
  // (the failure registers are token indices: mapped by the offset they stood at)
  const dpo = enOff(_deepAt)${tf ? ', tfo = enOff(_tf)' : ''};
  if (_tot) {${cap ? '\n    const cut = _cc >= 0; if (cut) _te = toks.n;' : ''}
    const q = relexKept();
    if (_deepAt >= 0) _deepAt = enAt(dpo);${tf ? ' if (_tf >= 0) _tf = enAt(tfo);' : ''}
${cap ? '    if (cut) capCut();\n' : ''}    toksNew(); relexWin_r1 = 0; return q;
  }` : ''}
${hasRebind(ir) ? '  const cut = _cc >= 0; if (cut) _te = toks.n;\n' : ''}  ${recovery ? `const n = ${T.n()}; _kw = toks; _kr = null;\n  ` : ''}${TRAIL_VERIFY ? `if (_mt!.length !== ${T.n()}) throw new Error('the lexer states are not one per token');\n  ` : ''}const [m, t, l, , p, s, , err] = windowRelexStep(_src, _mt!, toks, _lk, _src, o, o + 1, "/", false${relexCuts(ir) ? ', 0, false' : ''}${gwTs(ir, '_gw')});
  let q = p, r = s;
  if (err === null) { _mt = m; setToks(t); _lk = l; } else {
    const u = toks, [m, t] = scanMetaToks(_src${gwTs(ir, '_gw')}); _mt = m; setToks(t); _lk = []; _lxBad = true; r = 0;
    q = toks_same(u, u.n, toks, 0, 0);${recovery ? '\n    _ka = 0; _kr = u;' : ''}
  }
${recovery ? `  const w = _kr ?? toks_new(0); _kw = null; _kr = null; _ks.push({ g: _kg, n, a: _ka, w }); _kg = enGen(); _ksn += w.n + 1;
  while (_ksn > 2 * ${T.n()} + 65536) _ksn -= _ks.shift()!.w.n + 1;
` : ''}${recovery ? `  if (_deepAt >= 0) _deepAt = enAt(dpo);${tf ? ' if (_tf >= 0) _tf = enAt(tfo);' : ''}\n` : ''}${hasRebind(ir) ? '  if (cut) capCut(), r = 0;\n' : ''}  toksNew(); relexWin_r1 = r; return q;
}
${recovery ? `// The kept lists of a total parse (trail.algo.ts relexKept), and the log the live list was lexed in.
let _kp: { o: number; l: number[]; g: number; t: Toks }[] = [], _kl: number[] = [], _kg = 0;
function kpEnd(): void { _kp = []; _kl = []; _kg = 0; _ks = []; _ksn = 0; }
function rxNone(o: number): boolean { return _tot && ${tsTarget.shared.scanner(ir.slash!.regex)}(_src, o) < 0; }
function kpCount(): number { return _kp.length; }
function kpOff(e: number): number { return _kp[e]!.o; }
function kpSum(): number { let n = 0; for (const x of _kp) n += x.t.n; return n; }
function kpLen(e: number): number { return e < 0 ? _kl.length : _kp[e]!.l.length; }
function kpAt(e: number, k: number): number { return e < 0 ? _kl[k]! : _kp[e]!.l[k]!; }
function kpKeep(o: number, i: number): void { _kp.push({ o, l: _kl, g: _kg, t: toks_slice(toks, i, toks.n) }); }
function kpTake(e: number, c: number): void { setToks(toks_join(toks, c, _kp[e]!.t)); _kp.splice(e, 1); }
function kpLex(): number { const u = toks; setToks(${lexT}); return toks_same(u, u.n, toks, 0, 0); }
function kpSame(i: number): number { return toks_same(toks, _te, _kp[_kp.length - 1]!.t, i, 0); }
function kpNow(): void { _kl = _lg.slice(); _kg = enGen(); }
function kpCut(): void { _kp.shift(); }
${TRAIL_VERIFY ? "function kpCheck(): void { const t = " + lexT + "; if (t.n !== toks.n || toks_same(t, t.n, toks, 0, 0) !== t.n) throw new Error('a kept token list is not what the text lexes to'); }\n" : ''}` : ''}function toksNew(): void {${hasRebind(ir) ? ` rbmNew();${(ir.memo?.length ?? 0) > 0 ? ' _mmN = -1;' : ''}` : ''}${hasSlashSkips(ir) ? ' _slOf = null;' : ''}${hasBracketCells(ir) ? ' bmOpen();' : ''}${hasSlashSkips(ir) ? ' slLo = slHi = slRan = 0;' : ''} }
${relexCuts(ir) ? `let _cutAsk = false, _cutOpen = false;
// Not an error of the text: an edit's lexing stopped here, where the parser has refused the text already.
function cutOff(e: LexErr | null): boolean { return e !== null && e.kind === ${E_CUT}; }
function cutEnd(): boolean { return cutOff(_lxK); }
${TRAIL_VERIFY ? `// Such a list is no claim about the text's error: it is the text's first tokens, in the lexer's own reading (a demand made over it re-lexed nothing).
function cutCheck(): void { lgCut(0); if (toks_same(toks, toks.n, lexAll(_src${gw})[0], 0, 0) !== toks.n) throw new Error('a kept lexer error: the tokens of a text cut there are not the first of the text'); }
` : ''}` : 'function cutEnd(): boolean { return false; }\n'}let _lxBad = false, _lxE: LexErr | null = null, _lxK: LexErr | null = null;   // _lxK: the error of the list a run begins with
function lexP(src: string): Toks { const [t, e] = lexAll(src${gwTs(ir, '_gw')}); _lxBad = e !== null; _lxK = e; return t; }
function lgConflict(o: number): void { if (_deepAt < 0) { let k = 0; while (k < ${T.n()} && ${T.of('k', 'off')} < o) k++; _deepAt = k; _bud -= ${DEPTH_STICKY}; _conf = 1; } }
function _cmk(): number { _mks.push(_lg.length); return _n; }
function _bt(best: number): boolean { return lgTaken = won(pos > best, best, _mks[_mks.length - 1]!); }
function _btr(best: number, r: boolean): boolean { return lgTaken = won(pos > best || r, best, _mks[_mks.length - 1]!); }
function _bk(sp: number): void { const t = _mks.pop()!; if (lgTaken) lgTaken = false; else ended(t); back(sp); }`;
}
function emitTsLibrary(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, recovery = false): string {
    { const K = keptCalls(ir); KEPT_TS = K && { ...K, runs: [] }; }
    ENTRY_SITES = hasEntrySites(ir) && SHAPE === null;
    ENTRY_MULTI = ENTRY_SITES && ir.sites!.entry!.multi;
    FLAT_SITES = ENTRY_SITES && !hasSites(ir);
    SITE_WORD = SHAPE === null && ir.sites !== null && ir.sites.word;
    PLACE = ir.guards !== undefined;
    SLASH_TS = ir.slash !== undefined; REC_MEMO_TS = recovery && shared.hasCut(ir);
    GOALS = ir.goals !== undefined;
    TOTAL = recovery;
    SITE_TF = recovery && SHAPE === null && hasSites(ir) && tplCookedUsed(ir);
    REC_ROWS = recovery && SHAPE === null && hasSites(ir) && !ENTRY_MULTI; HOLD = REC_ROWS && ir.slash !== undefined; STAY = REC_ROWS && shared.relexStays(ir); STRICT_PART = ir.slash !== undefined || shared.hasCut(ir);
    ENTRY_ITER = ENTRY_ALONE = ''; SLASH_RULES = slashReaders(ir)?.rules ?? new Set();
    ENTRY_RULE = ir.entry;
    SITES = (hasSites(ir) || ENTRY_SITES) && SHAPE === null;
    SITE_FORMS = { rules: new Set(ir.forms.siteRules), shared: ir.forms.siteShared }; SITE_PRATT = new Set(ir.rules.filter((r) => r.kind === 'pratt').map((r) => r.name));
    return `// GENERATED by parser-ir.ts (tsTarget) — parser LIBRARY for grammar "${ir.grammarName}" (exports \`tokenize\` + \`parse\`).
// This target has no CLI runner: the library is imported and called in process.
// The next line keeps your compiler settings from judging generated code; what you import keeps its types.
// @ts-nocheck

${tokListTs(ir, ids)}
${tokensOutTs(ir)}
export type Token = { kind: string; text: string; off: number; end: number; nl: boolean; kid: number; lid: number${ir.indent ? '; fl: number /* the flags beyond nl: comment 2, multi-line flow 4 */' : ''} };
// The CST is spans over the source: a leaf's text is src.slice(offset, end). Token indices are
// parse bookkeeping (a composed '>'-led operator spans several tokens, and incremental reuse
// shifts them), so they are not part of it.
export type Leaf = { tokenType: string; offset: number; end: number };
export type Node = { rule: string; children: Cst[]; offset: number; end: number };
export type Cst = Node | Leaf;

${tsLexErr(ir)}${goalLexTs(ir, recovery ? tsTotalParam(slashLexTs(ir, recordsTs(shared, ir, lexer(ir, ids, shared, true)))) : slashLexTs(ir, recordsTs(shared, ir, lexer(ir, ids, shared, false))))}

let toks: Toks = toks_new(0);
let _tk = toks.a;
let _te = 0;   // the tokens the parse reads: those of toks below it (a re-bind's capped operand reads fewer)
function setToks(t: Toks): void { toks = t; _tk = t.a; _te = t.n; }${TOK_VERIFY ? `
function _tkAt(i: number, f: number): number { if (!(i >= 0 && i < _te) || _tk !== toks.a) throw new Error('token ' + i + ' of ' + _te + ' read'); return _tk[i * 3 + f]!; }` : ''}
let pos = 0;
// An entry's extent (a reuse site row's ext): one past the furthest token its parse examined. A read past
// the current token (secondIn, a composed '>') records into maxLook at once; a peek records only
// peekEnd, one past its token. Between two moves back the position only grows, so the latest peek
// is the furthest since the last move back: back() folds it into maxLook before the position
// returns, and lookEnd() folds in the stretch since. Every move of the position to an earlier
// token goes through back().
let maxLook = 0;
let peekEnd = 0;
${PLACE ? `// The furthest position held (back)${hasFollowSteps(ir) ? '; more than 0 in a run for the place of an error (place, opened)' : ''}.\nlet far = 0${hasFollowSteps(ir) ? ', placing = 0' : ''};\n${keepsReach(ir) ? `// How far each attempt that may be kept came: the furthest position before it put aside, and given back.
let _fs = new Int32Array(64), _fn = 0, cfmReach = 0, looking = 0;
function reachIn(): void { if (_fn === _fs.length) { const g = new Int32Array(2 * _fn); g.set(_fs); _fs = g; } _fs[_fn++] = far; far = 0; }
function reachOut(): number { const v = Math.max(far, pos); far = Math.max(far, _fs[--_fn]!); return v; }
` : ''}` : ''}let _capped = false;
${TOTAL && endsLoops(ir) ? 'let _repairs = false;   // a broken text is being recovered (parser-ir.ts binaryForms `strict`)\n' : ''}${hasNudCuts(ir) ? 'let cutHit = false;   // a commit point reached (cursor.algo.ts cutAt; parser-ir.ts PrattRule.nudCut)\n' : ''}${hasSlashSkips(ir) ? 'let slLo = 0, slHi = 0, slRan = 0;   // the stretch between slash tokens (cursor.algo.ts slashIn, slashSeek)\n' : ''}let _form = 0;   // assignment-target form of the node the last _nud/_bp call returned
${ir.assignTargets ? targetRuntimeTs(ir.assignTargets) : ''}let _tail = false;   // whether the node the last _nud call returned closes the access tail
// A NUD that matched nothing, from its commit switch: the state its frame leaves then.
function nudNone(): boolean { _capped = false; _form = 0; _tail = false; return false; }
// The context word in force (parser-ir.ts's context word: a bit per context parameter, set where it differs from
// its entry value). A \`ctx\` step sets it for its body and puts back what it found, so outside
// every such body it is 0.
let _ctx = 0;${ir.goals ? `
${goalsTs(ir)}` : ''}${ir.entries ? entriesTs(ir) : ''}
let _src = '';
let _busy = false;
${OPTS_TS}
function _idle(): void { if (_busy) throw new Error('parse re-entered from a builder callback: a module parses one text at a time'); }
function _door<T>(${ir.goals ? 'goal: Goal | undefined, ' : ''}run: () => T): T {
  _idle();${ir.goals ? ` _gw = _goalWord(goal); _ctx = _gw & ${ir.goalCtx};` : ''} _busy = true;${ir.slash ? ' _gm = null;' : ''}${SITES ? ' _rec = false; _ob = null;' : ''}${recovery && ir.slash ? ' _tot = false;' : ''}
  try { return run(); } catch (e) { _fresh(); throw e; } finally { _busy = false;${ir.entries ? ' _entry = undefined;' : ''} }
}
function peek(): Tok { peekEnd = pos + 1; return pos < ${T.n()} ? ${T.at('pos')} : 0${TOK_VERIFY ? ' as Tok' : ''}; }
${hasFailMemo(ir) ? `// ${ir.calls ? 'The memo (candmemo-family.ts): buckets (newest record or -1) and records, kept for the next parse.' : `The failure memo (candmemo-family.ts): the buckets (a power of two of int32: the newest record
// in each, -1 none) and the records (${cfmCells(ir)} int32 each), both grown with the records up to the store's maximum
// (never with the text) and kept for the next parse; opened per parse run (runW, parseInterpreted, the recovering parse
// where it goes on over other tokens), not per re-lex: a record's key holds the demand log.`}
let cfmHi = 0${!callsOnly(ir) ? ', cfmFar = 0, cfmSeen = 0' : ''}, cfmN = 0${hasSharedStart(ir) ? ', cfmStart = 0' : ''}${hasRebind(ir) ? ', cfmOff = 0' : ''}${ir.slash ? ', cfmLn = 0, cfmLs = 0' : ''}${REC_MEMO_TS ? ', _ml = 0' : ''}${ir.calls ? ', cfmOn = 0, cfmGone = 0, cfmLow = 0, cfmR = 0' : ''};
let _cfb = new Int32Array(0), _cfr = new Int32Array(0);
function cfmBGet(s: number): number { return _cfb[s & (_cfb.length - 1)]!; }
function cfmBPut(s: number, r: number): void { _cfb[s & (_cfb.length - 1)] = r; }
function cfmBLen(): number { return _cfb.length; }
function cfmBGrow(): void { _cfb = new Int32Array(Math.max(4, 2 * _cfb.length)).fill(-1); }
function cfmRGet(r: number, f: number): number { return _cfr[${cfmCells(ir)} * r + f]!; }
function cfmRPut(r: number, f: number, v: number): void {
  const at = ${cfmCells(ir)} * r + f;
  if (at >= _cfr.length) { const g = new Int32Array(Math.max(at + 1, 2 * _cfr.length, ${cfmCells(ir)} * 2)); g.set(_cfr); _cfr = g; }
  _cfr[at] = v;
}${hitTells(ir) ? `\nfunction cfmCtx(): number { return ${!ir.calls || inKey(ir, 'failmemo', 'word') ? '_ctx' : '0'}; }` : ''}
${ir.calls ? '' : 'function cfmBud(): number { return _bud; }\n'}function cfmLeft(): number { return _bud + _room; }${ir.calls && !callsAskOff(ir) ? '' : '\nfunction cfmTake(b: number): void { if (b > _bud) { _room -= b - _bud; _bud = b; } }'}${inKey(ir, 'failmemo', 'name') ? '\nfunction cfmMk(): number { return _mk; }' : ''}
${emitCandMemoFamily(tsLowering, ir, [], recovery)}
` : ''}${emitCursorFamily(tsLowering, (f) => (f !== 'follow' || hasFollowSteps(ir)) && (f !== 'cutAt' || hasNudCuts(ir)) && (f !== 'mkNames' || !!ir.container?.back) && (f !== 'closesBefore' || hasBoundedArms(ir)) && ((f !== 'closeAt' && f !== 'bmScan') || hasBracketCells(ir)) && ((f !== 'slashIn' && f !== 'slashSeek') || hasSlashSkips(ir)) && f !== 'slashFrom' && (f !== 'untake' || !!ir.assignTargets), !!ir.slash, false /* no END_TOKEN, unlike Rust and Go: V8 checks every element read against the array's length itself, and an end token measured no faster */, PLACE)}${PLACE ? placeRuntimeTs(ir, ids) : ''}${ir.slash ? `\n${trailRuntimeTs(ir, recovery, shared.elementFn('guess'))}\n${emitTrailFamily(tsLowering, hasFailMemo(ir), undefined, false, TRAIL_VERIFY, recovery, !!ir.elements?.signature, recovery)}${TRAIL_VERIFY ? `\nfunction lgMoved(o: number): void { throw new Error('a re-lexed slash changed a token before it, at offset ' + o); }` : ''}` : ''}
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
function tplCooked(lead: number): boolean {
  const q = tplEsc(${T.off('t', 'pos')} + lead);
${recovery ? '  if (q >= 0 && pos > _tf) { _tf = pos; _tq = q; }\n' : ''}  return q < 0;
}
` : ''}${memoRuntimeTs(ir)}${tokenSetRuntime(ir, ids, shared.elementFn('guess'))}
${ir.container ? markupRuntimeTs(ir, ids, shared) : ''}${gtRuntime(ir, ids)}
${engineRuntime(ir, ids)}${rebindRuntimeTs(ir, ids, shared, recovery)}${demandFnsTs(ir, ids, shared)}${keptRuntimeTs(ir)}
// Library entry. tokenize(src) is the lexer alone: fresh Token objects the caller owns, and no
// parser state touched. parse(src) lexes and parses; the CST is plain objects, independent of
// any later call. A text that does not parse throws a ParseError. No I/O: nothing is read from stdin or written to stdout.
export function tokenize(src: string): Token[] {
  return toks_out(lex(src), src);
}
${SHAPE ? `// A shape-building parser: parse(src) is the shape's value of the text (its entry rule's). It throws
// a ParseError where the grammar does not derive the text, a ShapeMissing where the shape leaves out an arm it reads.
export function parse(src: string${goalOptTs(ir)}): ShapeValue {
${goalCheckTs(ir, 'parse')}  const root = verdict(_door(${goalArgTs(ir, 'opts?.goal, ')}() => {
  _src = src;
  _iv = _IV0.slice();${ir.noteEscapes ? '\n  _esc = false;' : ''}
  ${ir.indent ? '' : '_ta = _ts; '}setToks(${ir.slash ? 'lexP' : 'lex'}(src));
  return ${PLACE ? '_placed(runW(_shapeBuilder))' : 'runW(_shapeBuilder)'};
  }));
  if (root instanceof _Missing) throw new ShapeMissing(root.where, root.why);
  return root;
}
${shapeRuntimeTs(SHAPE)}` : `export function parse(src: string${parseOptTs(ir)}): Node {
${parseCheckTs(ir, 'parse')}  return verdict(_door(${goalArgTs(ir, 'opts?.goal, ')}() => {
${entrySetTs(ir)}  _src = src;
  ${ir.indent ? '' : '_ta = _ts; '}return parseTokens(${ir.slash ? 'lexP' : 'lex'}(src));
  })) as Node;
}
// The entry rule over a token list of the CURRENT _src, with the CST builder.
function parseTokens(tokens: Toks): Cst | null {
  setToks(tokens);
  return ${PLACE ? '_placed(runW(cstBuilder))' : 'runW(cstBuilder)'};
}
`}
${docEditBlock(ir, shared, recovery)}
${docRuntime(ir, recovery)}
// The lifted steps (lift), printed after every site that names one.
${liftedFns(ids)}`;
}

// The emit option `recovery` (src/emit.ts): total parsing's entry, a region appended to the default
// module and touching none of it. A rejected parse is run again for its reject facts (the cold path:
// valid input is runW's parse alone); the recovery family decides the diagnostic and its words.
// What the recovering parse of a document keeps of its rows (recovery-family.ts rowFns).
const recRowsTs = (ir: ParserIR): RecRows => (REC_ROWS ? { iter: ENTRY_SITES && entryIterOne(ir) } : null);
// The interpreter's engine (src/ir/recovery-family.ts engineFns) over this module's parse state:
// each a call of what the native functions do. The module is the engine, so they are module
// functions; the native dispatch by id is a switch over the plan's ids or a table of the functions,
// the shorter (ParserIR.forms says which functions exist in building form).
function recoveryEngineTs(ir: ParserIR, verify: boolean): string {
  const ids = buildLexIdPlan(ir), ar = buildArenaIdPlan(ir, ids);
  // The native dispatch (recovery-family.ts nativeCases): a switch, or a table of the functions
  // that `use` calls as f (a hole: undefined). A template's case is a call with its site: a closure there.
  const nc = nativeCases(ir, ar);
  const disp = <X>(on: string, cases: [number, X][], fn: (x: X) => string, use: (f: string) => string) => {
    const none = `\n  throw new Error('recovery: no native function ' + ${on});`;
    return shorterDispatch(cases, fn, (cs) => `switch (${on}) {${cs.map(([k, c]) => ` case ${k}: return ${use(c)};`).join('')} }${none}`,
      (slots) => ({ body: `const f = [${slots.map((x) => x ?? '').join(', ')}][${on}];\n  if (f !== undefined) return ${use('f')};${none}` })).body;
  };
  const tplDisp = (cases: [number, string][], ck: boolean) => disp('hole', cases, (h) => `() => matchTemplateW(${tplSite(ir, h, ck)}, parse${h}W${ck ? ', true' : ''})`, (f) => (f === 'f' ? 'f()' : f.slice('() => '.length)));
  // (the recording forms the recovering parse of a document calls: by rule id)
  const recN = REC_ROWS ? Math.max(0, ...nc.rule.map(([k]) => k + 1)) : 0;
  const recf = Array.from({ length: recN }, () => 'undefined'), recrid = Array.from({ length: recN }, () => 0);
  if (REC_ROWS) for (const [k, name] of nc.rule) if (SITE_FORMS.rules.has(name)) { recf[k] = SITE_PRATT.has(name) ? `() => ${onEditTs(`parse${name}W()`, `parse${name}S()`)}` : `parse${name}S`; recrid[k] = rowIdOf(ir.sites!, name) ?? 0; }
  // (an operator rule's and a shared step's recording forms, in an edit's parse: onEditTs)
  const recBp = REC_ROWS ? nc.bp.filter(([, name]) => SITE_FORMS.rules.has(name)) : [], recSh = REC_ROWS ? nc.shared.filter(([, i]) => SITE_FORMS.shared[i]) : [];
  const onRec = (on: string, arms: string[]): string => (arms.length === 0 ? '' : `if (_rec && _rb === 0${OPEN_ROWS ? '' : ' && _ob !== null'}) switch (${on}) {${arms.join('')} }
  `);
  const iterFn = recRowsTs(ir)?.iter ? ENTRY_ITER : '';
  if (recRowsTs(ir)?.iter && iterFn === '') throw new Error('recovery: the entry repetition\'s recording form was not printed before the interpreter\'s engine');
  return `const _RNAMES: string[] = ${J(withReservedRules(ar).ruleNames)};
// The interpreter's state (recovery-family.ts ENGINE_FIELDS), and the lid of the binary operator last read.
let _marks: number[] = [], _rm: number[] = [];
let _finOff = 0, _steps = 0, _scanned = 0, _ropLid = 0;
${hasRebind(ir) ? '' : markCellsTs(false)}function enLit(l: number): boolean { return matchLitW(l); }
function enTok(k: number): boolean { return matchTokW(k); }
function enInSet(k: number, lid: number, kid: number): boolean { const w = k >>> 5; return (((_SETS[lid * _SET_WIDTH + w]! | _SETS[(_SET_KID + kid) * _SET_WIDTH + w]!) >>> (k & 31)) & 1) === 1; }
function enLook(id: number): boolean {
  ${disp('id', nc.look, (i) => `look${i}`, (f) => `${f}()`)}
}
function enRule(r: number): boolean {${REC_ROWS ? `
  // A document's recovering parse: the rule's recording form (a site callee's through its site: the
  // old row there adopted, or its row made), unless a re-bind is open${ir.slash ? ' or the parse demanded a slash form (then none of its rows is kept)' : ''}.
  if (_rec && _rb === 0) { const f = _RECF[r]; if (f !== undefined) { const rid = _RECRID[r]!; return rid > 0 ? _site(f, rid, false) : f(); } }` : ''}
  ${disp('r', nc.rule, (r) => `parse${r}W`, (f) => `${f}()`)}
}
function enBp(r: number, bp: number): boolean {
  ${onRec('r', recBp.map(([k, name]) => ` case ${k}: return ${name}_bpS(bp);`))}${nc.bp.length ? disp('r', nc.bp, (r) => `${r}_bpW`, (f) => `${f}(bp)`) : `// Without a Pratt rule the interpreter never reaches enBp: it throws naming its arguments.
  throw new Error('recovery: no Pratt rule (rule ' + r + ', binding power ' + bp + ')');`}
}
function enShared(i: number): boolean {
  ${onRec('i', recSh.map(([k, i]) => ` case ${k}: return sub${i}S();`))}${disp('i', nc.shared, (i) => `sub${i}W`, (f) => `${f}()`)}
}
function enTpl(hole: number): boolean {
  ${tplDisp(nc.tpl, false)}
}
${tplCookedUsed(ir) ? `function enTplCk(hole: number): boolean {
  ${tplDisp(nc.tpl.filter(([, h]) => tplCookedHoles(ir).includes(h)), true)}
}
function enTplEsc(): number {
  const t = ${T.at('pos')};
  if (t === undefined) return -1;
  return tplEsc(${T.off('t', 'pos')} + (${T.kid('t')} === ${kidOf(ids, '$templateMiddle')} || ${T.kid('t')} === ${kidOf(ids, '$templateTail')} ? ${tlen(ir.tpl!.interpClose)} : ${tlen(ir.tpl!.open)}));
}
` : ''}${nc.pick.length ? `function enPick(r: number): number {
  switch (r) {${nc.pick.map(([k, r]) => ` case ${k}: return pick${r}();`).join('')} }
  return -2;
}
function enPickOut(): void { _pkDepth--; }
` : ''}function enSh(): number { return _n; }
${REC_ROWS ? `${iterFn === '' ? '' : `${ENTRY_ALONE === '' ? '' : `function enIterAlone(): boolean { ${ENTRY_ALONE} }
`}function enIterSite(): boolean { return _site(${ENTRY_ALONE === '' ? iterFn : 'enIterAlone'}, ${ENTRY_GID}, false); }
`}function enRun(r: number, set: number, lim: number): void {
  if (!_rec || _ob === null || _rb !== 0 || pos >= ${T.n()}) return;
  const rid0 = _RECRID[r];
  if (!rid0) return;
  const key = rid0${SITE_WORD ? ` | _ctx << ${SITE_WORD_SHIFT}` : ''};
  const q = siteSeek(_oh.length, pos, key, _rPrefix, _rSuf, _rHint);
  if (q >= 0) _adopt(q, key, true, lim, set);
}
// A rule's recording form, and its row id when it is a site callee (0: none), by the rule's id.
const _RECF: ((() => boolean) | undefined)[] = [${recf.join(', ')}];
const _RECRID: number[] = [${recrid.join(', ')}];
` : ''}function enDrop(c: number, d: number): void { if (_n === d + 1) { _keep(c, d); return; } _hs.copyWithin(c, d, _n); _sp.copyWithin(c * _SW, d * _SW, _n * _SW); _n = c + _n - d; }
// The memo of interpreted rule entries (recovery-family.ts riMemo): an int list of _moN cells, cut (its
// array kept for the next parse, not made again) per parse.
const _mo: number[] = [];
let _moN = 0;
function enMo(i: number): number { return _mo[i]!; }
function enMoSet(i: number, v: number): void { _mo[i] = v; if (i >= _moN) _moN = i + 1; }
function enMoLen(): number { return _moN; }
function enMoCut(n: number): void { _moN = n; }
function enMoFree(): void { _mo.length = _moN = 0; }
${verify ? "function enMoBad(): void { throw new Error('recovery: a kept outcome of the rule memo differs from its rule interpreted again'); }\nconst _moK = new Map<number, number>();\nexport const memoKinds = { stored: [] as number[], hit: [] as number[] };\nfunction enMoKind(i: number, k: number): void { _moK.set(i, k); memoKinds.stored[k] = (memoKinds.stored[k] ?? 0) + 1; }\nfunction enMoHit(i: number): void { const k = _moK.get(i)!; memoKinds.hit[k] = (memoKinds.hit[k] ?? 0) + 1; }\n" : ''}function litText(x: number): string { return _LIDS[x]!; }
function kindText(x: number): string { return KIND_STR[x]!; }
function ruleText(x: number): string { return _RNAMES[x]!; }
// A fresh repair memory: not recovering, no failure, no probe, no frame, no attempt, no bar.
function _rmFresh(): void { _rm = new Array<number>(${RM_DIAGS}).fill(0); _rm[${RM_FAIL}] = -1; _rm[${RM_PROBE}] = -1; _rm[${RM_SP}] = -1; _moN = 0;${ir.container && !ir.container.back ? ' _opens = [];' : ''} }
function enFin(r: number, sb: number, off: number, tok: number): void { if (_n > sb) finR(_RNAMES[r]!, sb, tok); else _put(_RNAMES[r]!, sb, off, off, tok, off, off); _finOff = _sp[sb * _SW]!; }
function enOpLid(): number { _ropLid = _opLid(peek()); return _ropLid; }
function enLeafOpN(): void { opLeafW(peek(), _ropLid); pos += _opN; }
function enLeafOp(): void { leafSlotW('$operator', peek()); pos++; }
function enLeafKid(): void { const t = peek(); leafSlotW(tok_kind(t), t); pos++; }
${ir.elements ? `function enPeekLines(): boolean { peek(); return _src.slice(${T.off('t', 'pos')}, ${T.end('t', 'pos')}).includes('\\n'); }\n` : ''}function enHeadLid(sb: number): number { return sb < _n ? lid_of(headLeafTextW(sb)) : 0; }
${ir.container && !ir.container.back ? `// the open containers of the interpreted frames
let _opens: number[] = [];
function enMkIs(a: number, b: number): boolean { return lexMkSame(_src, ${T.off('o', 'a')}, ${T.end('o', 'a')}, ${T.off('t', 'b')}, ${T.end('t', 'b')}); }
` : ''}${ir.container ? `function enMk(op: number): boolean { return ${mkOpsOf(ir.container).map((o, i, ops) => `${i < ops.length - 1 ? `op === ${MK_OPS.indexOf(o)} ? ` : ''}_mk${o[0]!.toUpperCase()}${o.slice(1)}()`).join(' : ')}; }\n` : ''}${hasRebind(ir) ? '// The re-bind\'s capped operand, interpreted (rebind-family.ts; the marks are the native forms\'): the cap is a count, `_te`' + (ir.slash ? ', kept over a demand as rbCapped keeps it' : '') + '.\nfunction riRbCapped(led: number, i: number, d: number): boolean { ' + (ir.slash ? 'const c = _cc; _cc = rbOff(i);' : 'const e = _te;') + ' _te = i; const ok = riRbStep(led, 1, d); ' + (ir.slash ? '_cc = c; capCut();' : '_te = e;') + ' return ok; }\n' : ''}/**
 * parseInterpreted: the strict interpreter of the parse plan (the recovery family) from the entry
 * rule, \`depth\` rule levels interpreted and the native functions below: parseWith's root and
 * verdict on every input. \`steps\`: the interpreted steps it took.
 */
export function parseInterpreted<H>(src: string, builder: Builder<H>, depth: number): { root: H | null; steps: number } {
  return _door(${ir.goals ? 'undefined, ' : ''}() => {
  _src = src;${ir.slash ? `
  // (with slash forms: on the tokens before a lex error, the log empty, as runW parses: the trail's hooks in its steps)
  setToks(lexP(src));` : `
  const [ts, err] = lexAll(src${gwTs(ir, '_gw')});
  if (err !== null) return { root: null, steps: 0 };
  setToks(ts);`}
  if (_tab_rt.length === 0) _tab_rt = unpackInts(_TABS_rt);
  pos = 0;${ir.slash ? '\n  _lg.length = 0; _mks.length = 0; _mt = null; lgTaken = false; if (_ks.length + _kp.length > 0) kpEnd();' : ''}
  lookReset();${hasBracketCells(ir) ? ' bmOpen();' : ''}${hasSlashSkips(ir) ? ' slLo = slHi = slRan = 0;' : ''}${hasFailMemo(ir) ? ' cfmOpen();' : ''}
  _builder = builder;
  _n = 0;
  _marks = [];
  _rmFresh();
  _steps = 0;
  _depReset();
  const ok = riRule(${ar.ruleNames.indexOf(ir.entry)}, depth) && pos === ${T.n()} && _deepAt < 0;
  const sole = ok && _soleOk(0);
  const root = sole ? _sole(0) as H : null;
  _hs.fill(null);${ir.slash ? `
  settle(0, 0); _lxE = null; if (_lxBad) { _lxBad = false; _lxE = _mt === null && _lxK !== null ? _lxK : lexAll(_src${gwTs(ir, '_gw')})[1];${TRAIL_VERIFY ? ` if (JSON.stringify(_lxE) !== JSON.stringify(lexAll(_src${gwTs(ir, '_gw')})[1])) throw new Error('a kept lexer error is not the one its text gives');` : ''} }
  _lxK = null;
  _lg.length = 0;
  if (_lxE !== null) return { root: null, steps: _steps };` : ''}
  if (ok && !sole) throw new Error('the builder kept no node for the root rule of an accepted parse (a Builder must return one for the entry rule)');
  return { root, steps: _steps };
  });
}`;
}

function recoveryRegionTs(ir: ParserIR, shared: SharedAlgorithms, verify: boolean): string {
  return `
// ---- recovery: the emit option { recovery: true }; generated from src/ir/recovery-family.ts (shared by the TS / Go / Rust targets) ----
type Diag = { kind: number; off: number; end: number; relOff: number; relEnd: number; arg: number${hasTagRepairs(ir) ? '; txtOff: number; txtEnd: number' : ''} };
// The recovery interpreter's best longest-match candidate so far (recovery-family.ts BEST).
type BestCand = { pos: number; off: number; won: number; form: number; tail: boolean; capped: boolean; h0: number; hb: number; t0: number };
${shared.recoveryFamily(ir, undefined, verify, recRowsTs(ir))}
${shared.lexDiags(ir)}
// ---- the total relex (the total document's): generated from src/ir/relex-family.ts ----
${shared.relexTotal(ir, STAY, STRICT_PART)}
${hasMend(ir) ? `${shared.mendFamily(ir)}
// _md: the recovering parse reads the mended lex; _mdd: it did; _mda: mendAsk asked for one (what it mends is read from the text, strings and comments too: an edit that leaves the tokens may change it, so no \`stay\`).
let _md = false, _mdd = false, _mda = false;${ir.slash ? '\nlet _went: number[] = [];   // where the mending lex goes back in the text of that parse' : ''}
function lexT(): Toks { return _md ? mendToks(_src${gwTs(ir, '_gw')}${ir.slash ? ', false, _went)[0]' : ')'} : lexAll(_src${gwTs(ir, '_gw')}, true)[0]; }
` : ''}${recoveryEngineTs(ir, verify)}
/** A diagnostic: a span of the source, its message, and a related location (relOff >= 0). */
export type Diagnostic = { offset: number; end: number; message: string; related?: { offset: number; end: number; message: string } };
function diagnosticOf(src: string, d: Diag): Diagnostic {
  const out: Diagnostic = { offset: d.off, end: d.end, message: diagMessage(src, d) };
  if (d.relOff >= 0) out.related = { offset: d.relOff, end: d.relEnd, message: diagRelated() };
  return out;
}
// The strict parse's error, read from the state the runW that rejected toks left (a run that adopted
// leaves the same). The examined extent is the furthest of every top-level entry's (lookEnd() holds
// the last one's).
function rejectOf(): Diag {
  let look = lookEnd();
  return rejectDiag(toks, pos, _eok, look${tplCookedUsed(ir) ? ', _tf, _tq' : ''}, _deepAt${ir.slash ? ', _conf' : ''});
}
// The work of the last parseTotal (the gate's measurement): interpreted steps, attempts, the most
// attempts one scope took, repair-memory records the window scans walked.
let _rwork = [0, 0, 0, 0];
/** The interpreted steps, the attempts, the most attempts of one scope and the repair-memory records the window scans walked that the last parseTotal took (0 for an accepted text). */
export function lastTotalWork(): { steps: number; attempts: number; maxAttempts: number; scanned: number } { return { steps: _rwork[0]!, attempts: _rwork[1]!, maxAttempts: _rwork[2]!, scanned: _rwork[3]! }; }
${STRICT_PART ? `${ir.slash ? `// strictOf of a document's text, of which its total lex found an error: parse()'s root where it accepts (with slash forms it may), else its error.
// k: the first token with an error; the tokens before it are the strict lex's too. The strict lexer goes on from there only as far as the
// parse examines (relexStrict), and the parse adopts the document's rows before k (adopt: siteBegin's arguments; none after the edit; its table is
// dropped). A parse that demands a slash form is made again over the whole text.
// more: the parse rejects, but the strict lex did not end; a lexer error after what was read would be parse()'s error: strict() looks for it when asked.` : `// parse() of a document's text: its root, or its error. Its tokens and rows (adopt) before k, the first flagged token, are parse()'s too.
// more: a lexer error after what was read would be parse()'s error (strict() looks for it).`}
function strictOfDoc<H>(src: string, meta: AlignMeta[], ts: Toks, k: number, builder: Builder<H>${SITES ? ', st: SiteDoc, adopt: [number, number, number, number] | null' : ''}): { root: H } | { d: Diagnostic; more: boolean } {
  _src = src;
${SITES ? '  // (len: the tokens may stop before k, and a row past them must not be adopted)\n' : ''}  const begin = (${SITES ? 'len: number' : ''}): void => {${SITES ? ` if (adopt === null) return; siteBegin(st, true, adopt[0], adopt[1], adopt[2], adopt[3], ${T.n('ts')}, src.length); _rPrefix = Math.min(_rPrefix, k, len); _rSuf = 1 << 30;` : ''} };
  const end = (): void => {${SITES ? ` if (_rec) siteHold(st);` : ''} };
  for (let n = 64; ; n *= 4) {
    const [w, at, all, se] = relexStrict(src, meta, ts, k, n${gwTs(ir, '_gw')});
    setToks(toks_join(ts, at, w));
    ${ir.slash ? `toksNew();${hasFailMemo(ir) ? ' cfmOpen();' : ''} _tot = false; _lxBad = false; ` : ''}begin(${SITES ? T.n() : ''});
    const r = runW(builder), far = lookEnd(); end();${ir.slash ? `
    if (_mt !== null) break;` : ''}
    if (!all && far >= ${T.n()}) continue;
    if (r !== null && se === null) ${shared.hasCut(ir) ? 'return { root: r };' : "throw new Error('parseTotal: a total lex found an error in a text the strict parse accepts');"}
    return { d: se !== null ? lexDiag(src, se) : diagnosticOf(src, rejectOf()), more: !all };
  }${ir.slash ? `
  const [sts, se] = lexAll(src${gwTs(ir, '_gw')}); begin(${SITES ? T.n('sts') : ''});
  const s = strictRun(src, sts, se, builder); end();
  return 'message' in s ? { d: s, more: false } : s;` : ''}
}
` : ''}// The strict error of a text a total lex found errors in: where parse() stops, the lexer's error
// or, where the strict lex succeeds, the strict parse's over its tokens (run before the total
// parse). A strict parse that accepts it would be a total lex that
// changed a valid text's tokens: loud.${ir.slash ? `
// With slash forms parse() parses a text whose strict lex fails on the tokens before the error (lexP:
// the forms it demands may lex): where that accepts, its root (parseTotal's, with no errors). So too where the
// guess lexes but a total lex finds its error (a regex guessed over a template's end) and the parse demanded.` : ''}
function strictOf<H>(src: string, builder: Builder<H>): ${STRICT_PART ? 'Diagnostic | { root: H }' : 'Diagnostic'} {
  const [st, se] = lexAll(src${gwTs(ir, '_gw')});
  return strictRun(src, st, se, builder);
}
function strictRun<H>(src: string, st: Toks, se: LexErr | null, builder: Builder<H>): ${STRICT_PART ? 'Diagnostic | { root: H }' : 'Diagnostic'} {
  ${ir.slash ? '_lxBad = se !== null; _lxK = se;' : 'if (se !== null) return { offset: se.off, end: Math.max(se.off, se.end), message: lexError(src, se).message };'}
  setToks(st);
  ${shared.hasCut(ir) ? `const r = runW(builder);
  if (r !== null) return { root: r };` : `${ir.slash ? `const r = runW(builder);
  if (r !== null) { if (se !== null || _mt !== null) return { root: r };` : 'if (runW(builder) !== null)'} throw new Error('parseTotal: a total lex found an error in a text the strict parse accepts');${ir.slash ? ' }' : ''}`}
  return ${ir.slash ? '_lxE !== null ? lexDiag(src, _lxE) : ' : ''}diagnosticOf(src, rejectOf());
}
${STRICT_PART ? `// A lexer error as a diagnostic.
function lexDiag(src: string, e: LexErr): Diagnostic { return { offset: e.off, end: Math.max(e.off, e.end), message: lexError(src, e).message }; }
` : ''}/** The tokens of src as total parsing reads them (a total lex): a text no strict lex accepts still
 *  has them, an unterminated token delivered as its kind (where it ends: lex-family.ts openForm). */
export function tokenizeTotal(src: string): Token[] {
  return toks_out(lexAll(src${gwTs(ir, '0')}, true)[0], src);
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
export function parseTotal<H = Node>(src: string, builder: Builder<H> = cstBuilder as Builder<any>${goalOptTs(ir)}): { root: H | null; errors: Diagnostic[]; strict?: Diagnostic } {
${goalCheckTs(ir, 'parseTotal')}  return _door(${goalArgTs(ir, 'opts?.goal, ')}() => {
  _src = src;
  _rwork = [0, 0, 0, 0];
  const [ts, err] = lexAll(src${gwTs(ir, '_gw')}, true);
${hardLexTest(!!ir.indent, 'err.kind', '===') === null ? '' : `  // A lexer error a total lex does not continue past: no root, and parse()'s error (the strict lex's).
  if (err !== null && ${hardLexTest(!!ir.indent, 'err.kind', '===')}) { const e = lexAll(src${gwTs(ir, '_gw')})[1] ?? err; return { root: null, errors: [{ offset: e.off, end: Math.max(e.off, e.end), message: lexError(src, e).message }] }; }
`}  if (err === null) return parseTotalToks(src, ts, false, [], builder);
  // A lexer error the total lex continued past: parse()'s error is the strict lex's (or the strict parse's).
  const strict = strictOf(src, builder);${STRICT_PART ? `
  if (!('message' in strict)) return { root: strict.root, errors: [] };` : ''}
  return { ...parseTotalToks(src, ts, true, lexDiagnostics(src, ts, lexFlags(src, ts)), builder), strict };
  });
}
// parseTotal from a total lex's tokens: soft, whether the lex found an error it continued past
// (lexd, its diagnostics: an unterminated token, an invalid escape in an identifier; a character
// no token begins with is a token the repairs skip). The strict error of a soft text (strictOf) is
// the caller's: it needs a strict lex.${ir.slash ? `
// A run that demanded a slash form began with the total lex's tokens and went on with the strict lex's. For some texts (an element that does
// not end) the two differ, and what it noted before is an index into the first: its error is a strict run's from the start (strictOf).` : ''}
${STAY ? `// What the last parseTotalToks found, in tokens: its repairs (three ints each, repairDiag's) and where the strict parse stopped (null: it was not
// asked, or a lexer error).
let _rep: number[] = [], _no: Diag | null = null;
` : ''}function parseTotalToks<H>(src: string, ts: Toks, soft: boolean, lexd: Diagnostic[], builder: Builder<H>${hasMend(ir) ? ', mend = true' : ''}): { root: H | null; errors: Diagnostic[]; strict?: Diagnostic } {
  _src = src;${hasMend(ir) ? ' _md = _mdd = false; if (mend) _mda = false;' : ''}
  _rwork = [0, 0, 0, 0];
  setToks(ts);${ir.slash ? ` _tot = soft; kpEnd();
  // The lexer diagnostics of the stream the parse ended on: lexd, or where it demanded slash forms its own.
  const lexdOf = (): Diagnostic[] => _mt === null ? lexd : lexDiagnostics(src, toks, lexFlags(src, toks));` : ''}
  ${STAY ? '_rep = []; _no = null;\n  ' : ''}const root = runW(builder);${SITES && !REC_ROWS ? `
  _rec = false; _ob = null;   // the strict parse alone records and adopts` : ''}
${ir.slash ? '  kpEnd();\n' : ''}  if (root !== null) return { root, errors: ${ir.slash ? 'lexdOf()' : 'lexd'} };
${STAY ? '  let no: Diag | null = null;\n' : ''}  const strict = soft${ir.slash && REC_ROWS && ENTRY_SITES ? ' || _rec && _mt !== null' : ''} ? undefined : ${ir.slash ? '_mt !== null ? strictOf(src, builder) : _lxE !== null ? lexDiag(src, _lxE) : ' : ''}diagnosticOf(src, ${STAY ? 'no = rejectOf()' : 'rejectOf()'});${ir.slash ? `
  if (strict !== undefined && 'root' in strict) return { root: strict.root, errors: [] };
  // (the recovering parse demands slash forms as the strict run does, from the total lex's tokens again)
  if (toks !== ts) { setToks(ts); toksNew();${hasFailMemo(ir) ? ' cfmOpen();' : ''} } _tot = true; kpEnd();
  _mks.length = 0; _mt = null; lgTaken = false;` : ''}
${STAY ? '  _no = no;\n' : ''}${hasMend(ir) ? `  const ts0 = ts, lexd0 = lexd;
  if (mend && (_mda = mendAsk(src, ts))) {
    ${ir.slash ? `const [mts, did, went] = mendToks(src${gwTs(ir, '_gw')}, true, []);` : `const mts = mendToks(src${gwTs(ir, '_gw')}), did = mendToks_r1;`}
    if (did) { ts = mts; setToks(ts);${ir.slash ? ' _went = went; toksNew();' : `${hasBracketCells(ir) ? ' bmOpen();' : ''}`}${hasFailMemo(ir) ? ' cfmOpen();' : ''} _md = _mdd = true;${SITES ? ' _ob = null;' : ''} lexd = lexDiagnostics(src, ts, lexFlags(src, ts)); }
  }
` : ''}  if (_tab_rt.length === 0) _tab_rt = unpackInts(_TABS_rt);
  pos = 0;
  lookReset();
  _builder = builder;
  _n = 0;
  _capped = false; _form = 0; _tail = false; _ctx = ${ir.goals ? `_gw & ${ir.goalCtx}` : '0'};
  _marks = [];
  _rmFresh();
  _steps = 0; _scanned = 0;${REC_ROWS ? `
  // A document's recovering parse records and adopts too: its table starts again (the strict run's rows are not the tree's).
  if (_rec) { _tn = 0; _rHint = 0; _rb = 0;${ENTRY_SITES ? ' _rcv = true;' : ''} }` : ''}
  ${endsLoops(ir) ? '_repairs = true; riTotal(); _repairs = false;' : 'riTotal();'}${hasMend(ir) ? ' _md = false;' : ''}${REC_ROWS ? `
  if (_rec) { _rowsKept = _tn;${ENTRY_SITES ? ' _rcv = false;' : ''} }` : ''}
  const sole = _soleOk(0);
  const rec = sole ? _sole(0) as H : null;
  _hs.fill(null);
  if (!sole) throw new Error('the builder kept no node for the root rule of a recovered parse (a Builder must return one for the entry rule)');
  const errors: Diagnostic[] = [];
  for (let i = ${RM_DIAGS}; i + 2 < _rm.length; i += 3) errors.push(diagnosticOf(src, repairDiag(toks, _rm[i]!, _rm[i + 1]!, _rm[i + 2]!)));
${STAY ? `  _rep = _rm.slice(${RM_DIAGS});
` : ''}  _rwork = [_steps, _rm[${RM_ATT}]!, _rm[${RM_AMAX}]!, _scanned];
  ${ir.slash ? 'kpEnd(); _lg.length = 0;   // (the lexer reads the log only during a parse)\n  const lx = lexdOf();\n  const all = lx.length === 0 ? errors : [...lx, ...errors].sort' : 'const all = lexd.length === 0 ? errors : [...lexd, ...errors].sort'}((a, b) => a.offset - b.offset);
${hasMend(ir) ? `  // (a rejected text whose mended tokens need no repair: its own tokens say what is wrong)
  if (_mdd && all.length === 0) { setToks(ts0);${ir.slash ? ' toksNew();' : `${hasBracketCells(ir) ? ' bmOpen();' : ''}`}${hasFailMemo(ir) ? ' cfmOpen();' : ''} return parseTotalToks(src, ts0, soft, lexd0, builder, false); }
` : ''}  return strict === undefined ? { root: rec, errors: all } : { root: rec, errors: all, strict };
}
/** The lexer diagnostics of src lexed totally as toks, whose flagged tokens are flags (lexFlags): its unterminated tokens and identifiers with an invalid escape (lexDiags). */
function lexDiagnostics(src: string, toks: Toks, flags: number[]): Diagnostic[] {
  const u = lexDiags(src, toks, flags), out: Diagnostic[] = [];
  for (let i = 0; i + 3 < u.length; i += 4) out.push(diagnosticOf(src, { kind: u[i + 3]!, off: u[i]!, end: u[i + 1]!, relOff: -1, relEnd: -1, arg: u[i + 2]!${hasTagRepairs(ir) ? ', txtOff: -1, txtEnd: -1' : ''} }));
  return out;
}
/** A total document's alignment after an edit: tokens before and after, tokens relexed, top-level entries reused, and with validate whether the tokens equal a fresh total lex's${REC_ROWS ? ' (streamEq) and the tree, diagnostics and strict error a fresh parseTotal\'s (treeEq)' : ''}. */
export type TotalAlign = { oldN: number; newN: number; relexed: number; reused: number; streamEq?: boolean${REC_ROWS ? '; treeEq?: boolean' : ''} };
// A token of no kind and no literal: a character no token begins with (a total lex's own token).
// (The total document's validation: its kept flagged tokens (lexFlags) say the same.)
function hasUnknownTok(ts: Toks): boolean { for (let i = 0; i < ts.n; i++) { const t = ${T.at('i', 'ts')}; if (${T.kid('t')} === 0 && ${T.lid('t')} === 0) return true; } return false; }
/**
 * createTotalDoc: an incremental document of any text, lexed totally (tokenizeTotal) and parsed
 * totally (parseTotal, with cstBuilder). Created from or edited into any text, its tokens and
 * lexer diagnostics are a fresh total lex's${ir.slash ? ' (with each slash in the form its tree reads it in)' : ''}, and its tree (root), diagnostics (errors) and strict
 * error (strict) are parseTotal's of its text. An edit relexes a window (relex-family.ts, its total
 * relex) and parses the document's own tokens: where the text before and after the edit parses
 * strictly, it reuses the top-level entries the edit cannot affect as createDoc does; otherwise it
 * parses them totally. A total lex stops only at an invalid escape in a template: the document then
 * holds no tokens and no tree, that error (lexError), and the next edit relexes the whole text.
 * validate: align() also reports whether the tokens equal a fresh total lex's.
 */
export function createTotalDoc(src: string, opts?: { validate?: boolean${ir.goals ? '; goal?: Goal' : ''} }): { text(): string; tokens(): Token[]; lexDiagnostics(): Diagnostic[]; lexError(): ParseError | null; root(): Cst | null; errors(): Diagnostic[]; strict(): Diagnostic | undefined; align(): TotalAlign | null; edit(edits: Edit[]): void } {
${checkOptsTs('createTotalDoc', ['validate', ...goalNameTs(ir)])}  const validate = opts?.validate === true;${ir.goals ? `
  const goal = opts?.goal;   // every parse of the text, edits included, begins in it` : ''}
  let text = src;
  // as in createDoc: the total lex's tokens (ts) and the lexer state after each (meta)
  let [meta, ts, err${hasSlashSkips(ir) ? ', sl' : ''}] = scanMetaToksTotal(src${gwTs(ir, '_goalWord(goal)')});${hasSlashSkips(ir) ? ' _sl = sl; _slOf = ts;' : ''}
  if (err !== null) { meta = []; ts = toks_new(0); }${shared.relexTakes(ir) ? `
  // the long readers of the relex (relex-family.ts relexLookSplice), kept with the token lists
  let look: number[] = [];` : ''}
  // the flagged tokens (lexFlags: an unknown character, or a token with a lexer diagnostic), kept by the relex
  let flags: number[] = ${shared.flagsFn(ir) ? `${shared.flagsFn(ir)}(src, meta, ts, [], -1, -1, ts.n)` : 'err === null ? lexFlags(src, ts) : []'};
  let align: TotalAlign | null = null;
  // The tree and its diagnostics; soft: the text's total lex found an error it continued past;
  let tree: { root: Cst | null; errors: Diagnostic[]; strict?: Diagnostic } = { root: null, errors: [] };
  let soft = false, torn = false;   // torn: as createDoc's${ir.slash || hasMend(ir) ? `
  // The list the tree's leaves are of, where its parse read another than ts, the list an edit relexes (a demanded slash form, the mending lex).
  let own: Toks | null = null;` : ''}
  let strictOfSoft: { d: Diagnostic${STRICT_PART ? '; more: boolean' : ''} } | null = null;${SITES ? `
  // Reuse sites: the table of the strict tree (st.tb null: the tree is not a strict parse's).
  const st: SiteDoc = { tb: null, th: [], spare: _NOROWS, n: 0, ln: 0, p: 0, s: 0${REC_ROWS && ENTRY_SITES ? ', rec: false' : ''} };` : ''}
${shared.hasCut(ir) && !ir.slash ? `  // parse()'s tree and tokens where it accepts a text with a cut raw body; tree and ts stay, for the next edit.
  let whole: { root: Cst; toks: Toks } | null = null;
  // Asked at each edit, after the total parse, whose rows before the body it adopts.
  const judge = (): void => {
    whole = null;
    if (err !== null || flags.length === 0 || ${shared.cutTest(ir)[1] ? '!' : ''}${shared.cutTest(ir)[0]}(text, ts, flags[0]!)) return;
    torn = true;
    _door(${ir.goals ? 'goal, ' : ''}() => {
      const n = ts.n, s = strictOfDoc(text, meta, ts, flags[0]!, cstBuilder${SITES ? ', st, st.tb !== null ? [n, n, 0, 0] : null' : ''});
      if ('root' in s) whole = { root: s.root, toks }; else strictOfSoft = s;
    });
    torn = false;
  };
` : ''}${STAY ? `  // A broken text's tree that an edit may keep whole (none of its parses demanded a slash form): its repairs, its lexer diagnostics, and where the
  // strict parse stopped (null: a lexer error, or a strict error looked for at each edit).
  let stay: { rep: number[]; lx: number[]; no: Diag | null } | null = null;${ir.elements?.signature ? `
  // Whether a parse whose rows the table may still hold asked lgSig (an edit inside a token may change its answer): cleared with the table.
  let sigAsked = false;` : ''}
  // The edit left the tokens as the parse reads them (relexHeld: every token's end at or before a stays, the others move by d): the tree, its rows and
  // its diagnostics moved, the rows kept; -1: the lexer's errors are others, or the text parses.
  const move = (kept: NonNullable<typeof stay>, a: number, b: number, d: number${ir.slash ? ', prefix: number, suffix: number' : ''}): number => { const reused = _door(${ir.goals ? 'goal, ' : ''}() => {
    stay = null; torn = true;   // (until all of it is moved)
    const at = (p: number): number => p <= a ? p : p + d;
    const lx = lexDiags(text, ts, flags), was = kept.lx;
    if (lx.length !== was.length) return -1;
    for (let i = 0; i < lx.length; i += 4) if (lx[i] !== at(was[i]!) || lx[i + 2] !== was[i + 2] || lx[i + 3] !== was[i + 3]) return -1;${hasMend(ir) ? `
    if (kept.rep.length > 0 && mendAsk(text, ts)) return -1;   // (a text that parses was not asked)` : ''}${ir.slash ? `
    if (soft) {
      const s = strictOfDoc(text, meta, ts, flags.length > 0 ? flags[0]! : ${T.n('ts')}, cstBuilder, st, [prefix, ${T.n('ts')} - suffix, 0, d]);
      if ('root' in s) return -1;
      strictOfSoft = s;
    }` : `
    strictOfSoft = null;`}
    if (d !== 0) {
      const tb = st.tb!, rows = st.th.length;
      for (let o = 0; o < rows * ${SPAN_ROW_W}; o += ${SPAN_ROW_W}) {
        const w = tb[o]! < 0 ? st.ln : 0, z = tb[o]! < 0 ? text.length : 0;
        for (let f = 6; f < 10; f++) tb[o + f] = at(tb[o + f]! + w) - z;
      }
      st.ln = text.length;
      const todo: Cst[] = [tree.root!];
      for (let n; (n = todo.pop()) !== undefined;) {
        n.offset = at(n.offset); n.end = at(n.end);
        if ('children' in n) for (const c of n.children) { if (c.offset >= b) shiftSubtree(c, d, 0); else if (c.end > a) todo.push(c); }
      }
    }
    const rep = kept.rep, errors: Diagnostic[] = lexDiagnostics(text, ts, flags), first = errors.length;
    for (let i = 0; i + 2 < rep.length; i += 3) {
      if (!(${repairAtToken('rep[i]', 'rep[i + 2]', '===', '!==')})) rep[i + 1] = at(rep[i + 1]!);
      errors.push(diagnosticOf(text, repairDiag(ts, rep[i]!, rep[i + 1]!, rep[i + 2]!)));
    }
    if (first > 0) errors.sort((x, y) => x.offset - y.offset);
    const no = kept.no;
    if (no !== null) { no.off = at(no.off); no.end = at(no.end); if (no.relOff >= 0) { no.relOff = at(no.relOff); no.relEnd = at(no.relEnd); } }
    tree = no === null ? { root: tree.root, errors } : { root: tree.root, errors, strict: diagnosticOf(text, no) };
    kept.lx = lx; stay = kept;
    if (validate) assertRows(st, tree.root as Node);
    return st.th.length;
  }); torn = false; return reused; };
` : ''}  // Parse the document's tokens after the text oldText (oldToks) changed into text: the entries reused.
  const reparse = (${SITES ? 'oldText: string | null, oldN: number, prefix: number, suffix: number' : ''}): number => { const reused = _door(${ir.goals ? 'goal, ' : ''}() => {
    ${SITES ? 'if (torn) { st.tb = null; st.th = []; } ' : ''}torn = true;
    strictOfSoft = null;${STAY ? ' stay = null;' : ''}${STAY && ir.elements?.signature ? ' _sigAsk = sigAsked && oldText !== null && st.tb !== null;' : ''}
    soft = false;${ir.slash || hasMend(ir) ? ' own = null;' : ''}
    if (err !== null) {${SITES ? `
      st.tb = null; st.th = [];` : ''}
      // parseTotal's: no root, and parse()'s error (the strict lex's)
      const e = lexAll(text${gwTs(ir, '_gw')})[1] ?? err;
      tree = { root: null, errors: [{ offset: e.off, end: Math.max(e.off, e.end), message: lexError(text, e).message }] };
      return 0;
    }
    const lexd = lexDiagnostics(text, ts, flags);
    soft = flags.length > 0 || lexd.length > 0;${ir.slash ? `
    // parse()'s verdict first (strictOf): a soft text it accepts (with slash forms only) keeps its tree, no strict error
    if (soft) {
      const s = strictOfDoc(text, meta, ts, flags.length > 0 ? flags[0]! : ${T.n('ts')}, cstBuilder${SITES ? `, st, st.tb !== null && oldText !== null ? [prefix, ${T.n('ts')} - suffix, ${T.n('ts')} - oldN, text.length - oldText.length] : null` : ''});
      if ('root' in s) { own = toks; tree = { root: s.root, errors: [] };${SITES ? ' st.tb = null; st.th = [];' : ''} return 0; }
      strictOfSoft = s;
    }` : ''}
    ${SITES ? `${REC_ROWS ? '' : `if (soft) { st.tb = null; st.th = []; }
    else `}if (st.tb !== null && oldText !== null) {
      const newN = meta.length;
      siteBegin(st, true, prefix, newN - suffix, newN - oldN, text.length - oldText.length, newN, text.length);
    } else siteBegin(st, false, 0, 0, 0, 0, ${T.n('ts')}, text.length);
    ` : ''}tree = parseTotalToks(text, ts, soft, lexd, cstBuilder);${ir.slash ? ` if (_mt !== null${hasMend(ir) ? ' || _mdd' : ''}) own = toks;` : hasMend(ir) ? ' if (_mdd) own = toks;' : ''}${SITES ? `
    ${hasMend(ir) ? `// (the mended text's tree is of other tokens than ts: no table)
    if (_mdd) { siteEnd(st, false); return 0; }
    ` : ''}${REC_ROWS ? `// (a recovered tree's table is kept too: its rows are native parses of their tokens)
    const reused = siteEnd(st, true);${STAY ? `
${STAY && ir.elements?.signature ? '    sigAsked = _sigAsk;\n' : ''}    if (tree.errors.length > 0 && st.tb !== null && tree.root !== null && (soft || _no !== null)${hasMend(ir) ? ' && !_mda' : ''}${ir.elements?.signature ? ' && !_sigAsk' : ''}) stay = { rep: _rep, lx: lexDiags(text, ts, flags), no: _no };` : ''}${ENTRY_SITES ? `
    st.rec = tree.errors.length > 0;` : ''}
    if (validate && st.tb !== null && tree.root !== null) { assertRows(st, tree.root as Node);${ENTRY_SITES ? ' if (!st.rec) assertRowsVsNodes(st, tree.root as Node);' : ''} }
    return reused;` : 'if (!soft) return siteEnd(st, tree.strict === undefined);'}` : ''}${SITES && REC_ROWS ? '' : `
    return 0;`}
  }); torn = false; return reused; };
  const now = (): void => { if (torn) ${shared.hasCut(ir) && !ir.slash ? '{ ' : ''}reparse(${SITES ? 'null, 0, 0, 0' : ''});${shared.hasCut(ir) && !ir.slash ? ' judge(); }' : ''} };
  // The text's strict error (a soft text's needs a strict lex: computed when asked${ir.slash ? ', as where the run demanded a slash form' : ''}).${/* (its rows' extents are indices of a token list that is gone) */ ''}
  const strict = (): Diagnostic | undefined => {
    now();
${shared.hasCut(ir) && !ir.slash ? '    if (whole !== null) return undefined;\n' : ''}    if (${ir.slash ? 'tree.strict || !tree.root || !tree.errors.length' : '!soft'}) return tree.strict;
${STRICT_PART ? `if (strictOfSoft === null) strictOfSoft = _door(${ir.goals ? 'goal, ' : ''}() => { _src = text; return { d: strictOf(text, cstBuilder) as Diagnostic, more: false }; });
    if (strictOfSoft.more) { const e = relexStrict(text, meta, ts, flags.length > 0 ? flags[0]! : meta.length, text.length + 1${gwTs(ir, '_goalWord(goal)')})[3]; strictOfSoft = { d: e !== null ? lexDiag(text, e) : strictOfSoft.d, more: false }; }` : `if (strictOfSoft === null) strictOfSoft = _door(${ir.goals ? 'goal, ' : ''}() => { _src = text; return { d: strictOf(text, cstBuilder) }; });`}
    return strictOfSoft.d;
  };
  reparse(${SITES ? 'null, 0, 0, 0' : ''});${shared.hasCut(ir) && !ir.slash ? '\n  judge();' : ''}
  return {
    text(): string { return text; },
    tokens(): Token[] { now(); return toks_out(${shared.hasCut(ir) && !ir.slash ? `whole !== null ? whole.toks : ${hasMend(ir) ? 'own ?? ' : ''}ts` : ir.slash || hasMend(ir) ? 'own ?? ts' : 'ts'}, text); },
    lexDiagnostics(): Diagnostic[] { now(); return ${shared.hasCut(ir) && !ir.slash ? 'whole !== null ? [] : ' : ''}${ir.slash || hasMend(ir) ? 'own !== null ? lexDiagnostics(text, own, lexFlags(text, own)) : ' : ''}lexDiagnostics(text, ts, flags); },
    lexError(): ParseError | null { return err === null ? null : lexError(text, err); },
    root(): Cst | null { now(); return ${shared.hasCut(ir) && !ir.slash ? 'whole !== null ? whole.root : ' : ''}tree.root; },
    errors(): Diagnostic[] { now(); return ${shared.hasCut(ir) && !ir.slash ? 'whole !== null ? [] : ' : ''}tree.errors; },
    strict,
    align(): TotalAlign | null { return align; },
    edit(edits: Edit[]): void {
      _idle();
      const oldText = text, oldN = meta.length;
${STAY ? `      const kept = edits.length === 1 ? stay : null;
` : ''}      // a malformed edit throws (checkEdits) before anything changes; the relex changes the lists in place
      const [nextText, nextMeta, nextTs, ${shared.relexTakes(ir) ? 'nextLook, ' : ''}nextFlags, nextRelexed, ${SITES ? 'prefix, suffix' : ', '}, alignOk, nextErr${STAY ? ', held' : ''}] = ${shared.relexEditsTotal(ir, { ...(STAY ? { stay: 'kept !== null' } : {}), text: 'oldText', toks: 'meta', tkRead: 'ts', tk: 'ts', look: 'look', flags: 'flags', edits: 'edits', check: 'validate', goal: '_goalWord(goal)' })};
      // the error a total lex stops at: no tokens (the text and tokens the relex returns are unspecified)
      text = nextErr === null ? nextText : applyEdits(oldText, edits);
      meta = nextErr === null ? nextMeta : [];
      ts = nextErr === null ? nextTs : toks_new(0);${hasSlashSkips(ir) ? ' _slOf = null;' : ''}${shared.relexTakes(ir) ? `
      look = nextErr === null ? nextLook : [];` : ''}
      flags = nextErr === null ? nextFlags : [];
      err = nextErr;
      const relexed = nextErr === null ? nextRelexed : 0;
${STAY ? `      let reused = held.length > 0 ? move(kept!, held[0]!, held[1]!, text.length - oldText.length${ir.slash ? ', prefix, suffix' : ''}) : -1;
      if (reused < 0) reused = reparse(oldText, oldN, prefix, suffix);
` : `      const reused = reparse(${SITES ? 'oldText, oldN, prefix, suffix' : ''});
`}${shared.hasCut(ir) && !ir.slash ? '      judge();\n' : ''}      align = { oldN, newN: meta.length, relexed, reused };
      // (alignOk also holds the kept flagged tokens' check against a fresh count; soft against the walks over every token)
      if (validate) align.streamEq = err !== null ? scanMetaToksTotal(text${gwTs(ir, '_gw')})[2] !== null : alignOk && checkStreamEqTotal(text, meta, ts${gwTs(ir, '_gw')}) && soft === (hasUnknownTok(ts) || lexDiagnostics(text, ts, lexFlags(text, ts)).length > 0${shared.flagsFn(ir) ? ` || flags.length > 0` : ''});${REC_ROWS ? `
      // (the tree an edit reused rows for against a fresh parse's: the strict error of a soft text is computed when asked, from the text alone)
      if (validate && err === null) {
        const fresh = parseTotal(text, cstBuilder${ir.goals ? ', { goal }' : ''});
        align.treeEq = cstJSON(${shared.hasCut(ir) && !ir.slash ? '(whole !== null ? whole : tree).root' : 'tree.root'} as Cst) === cstJSON(fresh.root as Cst) && JSON.stringify(${shared.hasCut(ir) && !ir.slash ? 'whole !== null ? [] : ' : ''}tree.errors) === JSON.stringify(fresh.errors) && (soft || JSON.stringify(${ir.slash && REC_ROWS && ENTRY_SITES ? 'strict()' : 'tree.strict'} ?? null) === JSON.stringify(fresh.strict ?? null));
      }` : ''}
    },
  };
}
`;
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
${/"k":"(vField|vWith)"/.test(JSON.stringify(plan.fns)) ? `/** The node v, of one of \`kinds\`; any other makes the value missing. */
function _ofKind(v: any, kinds: string[], where: string): any { if (!kinds.includes(v[${J(plan.nodeKeys.kind)}])) _throwM(_missing(where, 'unsupported')); return v; }
` : ''}${JSON.stringify(plan.fns).includes('"own":true') ? `/** The values of \`base\`, then those of \`more\`: onto \`base\`, which nothing else reads (an observer of every node does). */
function _listOn(base: ShapeValue[], more: ShapeValue[]): ShapeValue[] { if (_built !== null) return base.concat(more); for (const x of more) base.push(x); return base; }
` : ''}${JSON.stringify(plan.fns).includes('"own":false') ? `/** The values of \`base\`, then those of \`more\`, in a list of their own. */
function _listOf(base: ShapeValue[], more: ShapeValue[]): ShapeValue[] { return base.concat(more); }
` : ''}// A child read that is missing makes the reading arm's value missing too (finS catches it): only the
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
  // Past the nesting limit every entry fails, this one too: the text is rejected with the limit's own error.
  if (_deepAt >= 0) return;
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
let _ys: any[] = _SYD.slice();
let _sy: any[][] = _SYD.map(() => []);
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
let _tg: number[] = [];${plan.ir.rules.some((r) => r.kind === 'rd' && r.shares) ? '\n// Of the arms that share their start, the one whose end matched last (parser-ir.ts AltShare).\nlet _won = 0;' : ''}
let _ar: number[] = [];
// The slot the step just left gets tag t.
function _tag(t: number): boolean { _tg[_n - 1] = t; return true; }
// The records of the arm being accepted (set at its accept site, read by its plans: slotRec).
${[...new Set(plan.recs.flat())].sort((a, b) => a - b).map((k) => `let _Q${k} = 0;`).join(' ')}
// One iteration of a marked body: when it matched, a zero-width marker (tag mt) goes before its
// slots (with the span and head of the first of them). One that took no token (an empty item of a list) has no part in its
// arm's span: its marker starts where the next token does and ends where the slot before it ends.
function _iter(mt: number, f: () => boolean): boolean {
  const c = _n;
  if (!f()) return false;
  _slot(null, 0, 0, 0, 0, 0, 0);
  for (let i = _n - 1; i > c; i--) { _hs[i] = _hs[i - 1]; _tg[i] = _tg[i - 1]; _ar[i] = _ar[i - 1]; _h1[i] = _h1[i - 1]; _tb[i] = _tb[i - 1];${synKept(plan).map((k) => ` _sy[${k}]![i] = _sy[${k}]![i - 1];`).join('')} }
  _sp.copyWithin((c + 1) * _SW, c * _SW, (_n - 1) * _SW);
  const s = c * _SW;
  if (_n - 1 > c) { _sp[s + 1] = _sp[s]!; } else { const e = c > 0 ? _sp[s - _SW + 1]! : 0, more = pos < ${T.n()}; _sp[s] = more ? ${T.of('pos', 'off')} : e; _sp[s + 1] = e; _sp[s + 2] = pos; _sp[s + 3] = _sp[s]!; _sp[s + 4] = more ? ${T.of('pos', 'end')} : e; }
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
  else { off = save < ${T.n()} ? ${T.of('save', 'off')} : 0; end = off; ho = off; he = off; }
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
function slotIsNode(i: number): boolean { return _sp[i * _SW + 4]! !== _sp[i * _SW + 1]!; }
function slotVal(i: number): any { return _hs[i]; }
function slotArmName(i: number): any { return _AN[_ar[i]!]; }
function slotTop(): number { return _n; }
function slotFind(lo: number, hi: number, t0: number, t1: number): number { for (let i = lo; i < hi; i++) { const t = _tg[i]!; if (t >= t0 && t <= t1) return i; } return -1; }
function slotFindLast(lo: number, hi: number, t0: number, t1: number): number { for (let i = hi - 1; i >= lo; i--) { const t = _tg[i]!; if (t >= t0 && t <= t1) return i; } return -1; }
function slotSep(i: number, hi: number, t0: number, t1: number, d: string): number { return i >= 0 && i + 1 < hi && _tg[i]! >= t0 && _tg[i]! <= t1 && _sp[(i + 1) * _SW + 1]! - _sp[(i + 1) * _SW]! === d.length && _src.startsWith(d, _sp[(i + 1) * _SW]!) ? i + 1 : i; }
function slotAt(i: number, lo: number, hi: number, t0: number, t1: number): number { if (i < lo || i >= hi) return -1; const t = _tg[i]!; return t >= t0 && t <= t1 ? i : -1; }
function namedEnd(lo: number, hi: number): number { for (let i = hi - 1; i >= lo; i--) { const t = _tg[i]!; if (t >= 0 && (t & 1) === 0) return _sp[i * _SW + 1]!; } return -1; }
function srcText(a: number, b: number): string { return _src.slice(a, b); }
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
