// `defineParserTarget`: the one entry point each portable target module calls to register itself.
// A target supplies its name, its `Lowering` (how the
// shared algorithm IR is spelled, stored, owned and sized in that language) and its own parser
// emitter; it receives the shared algorithm families already printed with that lowering, so a
// target never authors or re-decides those algorithms. A target that embeds no shared algorithm
// may omit the lowering; asking it for one is then an error.
import type { Lowering } from '../ir/algo-ir.ts';
import { checkEmitOptions, type EmitOptions, type Target } from './target.ts';
import { type LexTok, type ParserIR, buildArenaIdPlan, buildLexIdPlan, hasAdjacentSteps, hasSomeSteps, hasBoundedArms, hasCappedSeq, hasPrefixCaps, rulesNest, endsLoops, hasOperandsAt, hasFollowSteps, hasNudCuts, hasRebind, hasUnaryNud, recoveryTables, tplCookedKids } from '../ir/parser-ir.ts';
import type { Grammar, TokenPattern } from '../grammar/types.ts';
import { type ValueParts, hasCut, cutEnds, openScans, quoteToks, QUOTE_CUT_FN, LEX_CUT_FN, LEX_FLAGGED_FN, valueRule, valueTables, lexScanFamily, emitLexDiags, emitLexTrivia, triviaKinds, EL_FRAME_FN, EL_PLAIN_FN, EL_INNER_FN, tagUnits, innerUnits, EL_OPENS_FN, EL_RAW_FN, EL_GUESS_FN, EL_TAG_START_FN, EL_VOID_FN, EL_NO_SELF_FN, EL_KW_FN, EL_ROOT_FN, EL_ROOT_RAW_FN, EL_ATTR_FN, EL_INERT_END_FN, EL_CUT_FN, EL_CUT_AT_FN, EL_BLANKS_FN, MK_OPTIONAL_FN, MK_SAME_FN, MK_TRIGGER_FN, TPL_SPAN, tplSpanStrict, UNI_CLASS, UNI_IDENT, UNI_EXT, emitLexScan, readsUniIdent, emitScanInline, openScannerName, punctNotBeforeName, scannedTokens, scannerName, templateLiterals, lexerLiterals, signLiterals, mayHoldLineTerm, readsSkippedLineTerms, tokenAsks, changesState, readsEscapes } from '../ir/lex-family.ts';
import { FLAG_SPLICE_FN, META_AFTER, lexRecords, RELEX_EDITS, RELEX_EDITS_TOTAL, emitRelexFamily, emitRelexTotal, relexEditsArgs, relexEditsTotalArgs, relexTakes, relexHolds, relexStays, metaLayout, type MetaLayout, relexCuts, CUT, relexAsksValue } from '../ir/relex-family.ts';
import { emitSiteFamily } from '../ir/reuse-family.ts';
import { emitMendFamily } from '../ir/mend-family.ts';
import { type RecRows, DK_BADESC, DK_UNTERM, diagLabels, emitRecoveryFamily, mkIdsOf } from '../ir/recovery-family.ts';
import { emitRebindFamily } from '../ir/rebind-family.ts';
import { emitArenaFamily, emitCountFamily, emitJsonFamily, emitLiveFamily, emitShiftFamily, emitSpanFamily } from '../ir/arena-family.ts';
import { emitReparseFamily } from '../ir/reparse-family.ts';
import { type CheckPlan, checkPlan, emitCheckFamily, leftOutNote } from '../shape/check-family.ts';
import type { Checks } from '../shape/checks.ts';
import { printFns } from '../ir/algo-ir.ts';
import { planShape, type ShapePlan } from '../shape/shape-plan.ts';
import type { Shape } from '../shape/shape2-eval.ts';

type RelexArgs = Parameters<typeof relexEditsArgs>[1];
// The shared algorithm families, printed for the defining target.
export interface SharedAlgorithms {
  relexFamily(ir: ParserIR): string;
  // A call of the relex family's relexEdits (relex-family.ts relexEditsArgs: which arguments the grammar's relex takes).
  relexEdits(ir: ParserIR, a: RelexArgs): string;
  // Whether that call takes the document's lists (a target that moves a list out of its document checks the edits first).
  relexTakes(ir: ParserIR): boolean;
  // Whether the strict document keeps its tokens and tree while its text does not lex (relex-family.ts relexHolds).
  relexHolds(ir: ParserIR): boolean;
  relexAsksValue(ir: ParserIR, recovery: boolean): boolean;
  // Which fields of a document's lexer state the grammar uses (relex-family.ts metaLayout), and how large each can get.
  metaLayout(ir: ParserIR): MetaLayout;
  // Whether that document's relex may stop after cutTokens() tokens (relex-family.ts THE CUT).
  relexCuts(ir: ParserIR): boolean;
  cutTokens(): number;
  // Whether a total lex ends a raw body at an unfinished close tag, whether the body holds that tag (a root region), and the name of the test
  // that tells one from a document's other flagged tokens, with its answer (lex-family.ts lexElCut). flagsFn: where a body may be cut to nothing, what makes a document's flagged tokens
  // anew (relex-family.ts FLAG_SPLICE_FN); null: lexFlags does.
  hasCut(ir: ParserIR): boolean;
  cutEnds(ir: ParserIR): boolean;
  cutTest(ir: ParserIR): [name: string, cut: boolean];
  flagsFn(ir: ParserIR): string | null;
  // Whether a total document may keep a broken text's tree over an edit (relex-family.ts relexHeld).
  relexStays(ir: ParserIR): boolean;
  // The total relex (the recovery module's total document), printed after relexFamily, and a call
  // of its relexEdits (arguments as relexEdits').
  relexTotal(ir: ParserIR, stays: boolean, strictPart: boolean): string;
  // The mending lex of a total parse (src/ir/mend-family.ts; '' without one), printed after relexTotal.
  mendFamily(ir: ParserIR): string;
  relexEditsTotal(ir: ParserIR, a: Omit<RelexArgs, 'lim'> & { flags: string; stay?: string }): string;
  // The row table of a grammar with reuse sites (parser-ir.ts SitePlan), as methods of the engine L names.
  siteFamily(ir: ParserIR, L?: Lowering, omit?: string[]): string;
  // Total parsing's diagnostics and their one formatter (src/ir/recovery-family.ts), for the emit
  // option `recovery`.
  // With the strict interpreter over the parse plan's table (parser-ir recoveryTables);
  // `methods`: only its engine methods (true) or only the free functions (false), for a target
  // that prints its engine's methods inside the receiver's declaration.
  // L: another lowering (a target printing the interpreter's methods a second time, over another engine type)
  recoveryFamily(ir: ParserIR, methods?: boolean, verify?: boolean, rows?: RecRows, L?: Lowering): string;
  // The mixfix operand re-bind (src/ir/rebind-family.ts) for one engine form: its free function
  // (`free`, once per module) or its method; `L`: the engine form's lowering, where the target
  // spells a method's receiver per form (default: the target's lowering).
  rebindFamily(ir: ParserIR, part: 'free' | 'methods', L?: Lowering, recovery?: boolean): string;
  // The demand form's re-parse (src/ir/reparse-family.ts): its method for one engine form.
  reparseFamily(went: boolean, L?: Lowering): string;
  // The compaction of a document's arena when its reclaim rule fires (src/ir/arena-family.ts): its
  // method arCompact over the receiver L names (Go and Rust; the externs are the target's).
  arenaFamily(voids: boolean, L?: Lowering): string;
  // The walks over a finished tree (src/ir/arena-family.ts), loops over an explicit stack: the reclaim rule's counts
  // (`live`), the whole count alone (`count`), the JSON dump (`json`), as
  // methods over the receiver L names.
  walkFamily(part: 'live' | 'count' | 'json', L?: Lowering): string;
  // What the walks and readers of positions need to know: whether a node without a token can be a child (`voids`:
  // ParserIR.voids, or a module with recovery): the move of an adopted subtree (`shift`), a node's span (`span`).
  spanFamily(part: 'shift' | 'span', voids: boolean, L?: Lowering): string;
  // The token scanners, the tokens they cover, and the printed name of the scanner a dispatch
  // site calls for a token. A lowering with `spliceInline` gets the scanner's statements for its
  // dispatch site instead (`out` declared and holding the scanner's result).
  // With `open` (the emit option `recovery`), the unterminated forms' scanners too (lex-family.ts
  // openForm): `openTokens` are the tokens tried in one, `openScanner` the name a dispatch site
  // calls (never spliced: the forms are cold).
  lexScan(ir: ParserIR, open?: boolean): string;
  scannedTokens(ir: ParserIR): LexTok[];
  scanner(token: string): string;
  openTokens(ir: ParserIR): LexTok[];
  openScanner(token: string): string;
  // The function a total lex asks where the quoted value `token`, just scanned, ends if its closing quote is missing (lex-family.ts lexQuoteCut);
  // null: it is not asked of that token. A value with a blank or the unit `end` (the tagClose) behind it is whole: no need to ask.
  quoteCut(ir: ParserIR, token: string): { fn: string; end: number } | null;
  scanInline(ir: ParserIR, token: string, at: { s: string; p: string; out: string }): string[];
  // The regex-or-division rule over the target's spelling of its parts, and its tables (lex-family.ts valueRule).
  valueRule(p: ValueParts): string;
  valueTables: typeof valueTables;
  // A punctuation literal's declared lookahead (lex-family.ts punctNotBeforeName), as a call over s
  // at p (the unit after the literal): true where the literal is not formed; null when it has none.
  punctNotBefore(ir: ParserIR, lit: string, s: string, p: string): string | null;
  // The trivia walk (lex-family.ts TRIVIA_FN, `(s, a, b) -> ints`: the skip tokens of the gap
  // [a, b) between two tokens as (start, end, kind) triples) and the kinds' token names, in kind
  // order. Printed only with EmitOptions.trivia.
  lexTrivia(ir: ParserIR, open?: boolean): string;
  // The recovery lexer's unterminated tokens (lex-family.ts LEX_DIAGS_FN, `(s, toks) -> ints`:
  // (start, end, kid) triples), printed with the emit option `recovery`.
  lexDiags(ir: ParserIR): string;
  triviaKinds(ir: ParserIR): string[];
  // The literals (of `lits`) a lexer looks a named token's text up among (lex-family.ts lexerLiterals:
  // the literal-id rule, keywords only): none proves its literal id is 0.
  tokenLiterals(ir: ParserIR, token: LexTok, lits: readonly string[]): string[];
  // The signs its text may be spelled like, which it is not (lex-family.ts signLiterals).
  signLiterals(ir: ParserIR, token: LexTok, lits: readonly string[]): string[];
  // Whether a token may hold a line terminator, by its shape (lex-family.ts mayHoldLineTerm): false
  // proves none does, so a skip arm reads no skipped text for one; and whether any skip arm or
  // element frame of ir reads one (readsSkippedLineTerms), so that the target prints its read.
  mayHoldLineTerm(token: LexTok): boolean;
  // Whether a token's scanner can answer -2 - e, an escape in a name that is no identifier character (lex-family.ts): elsewhere the test is not printed.
  readsEscapes(ir: ParserIR, token: LexTok): boolean;
  // The metas a lexer records itself, for the open of a document (relex-family.ts lexRecords): the function that makes one, and what it is
  // given (`t`, the last token, and the lexer's state by name). Null: the lexer has no list to record them in.
  metaAfter(ir: ParserIR): { fn: string; args: string[] } | null;
  // What a lexer asks before it tries a gated skip token (lex-family.ts tokenAsks); null: nothing. A lexer that asks takes
  // the goal word of the text it lexes (ParserIR.gates).
  tokenAsks(ir: ParserIR, token: LexTok): { lit: string | null; next: number | null; mask: number; val: number; first: boolean } | null;
  // Whether a token that can be one of lits changes the lexer's state beyond its list (lex-family.ts
  // stateLiterals): a printer pushes any other plainly.
  changesState(ir: ParserIR, lits: readonly string[]): boolean;
  readsSkippedLineTerms(ir: ParserIR): boolean;
  templateLiterals(ir: ParserIR, lits: readonly string[]): { whole: string[]; head: string[]; middle: string[]; tail: string[] };
  // The template span scanner of template `tpl`: `call(s, p, strict)` prints its call over s from
  // p, `-> int`: the position of the delimiter that ends the span, -1 when unterminated, -2 - q for
  // a malformed escape at q when strict. Only a template with an escape check takes `strict`
  // (lex-family tplSpanStrict): `strict` says whether it does, and `call` passes it only then.
  tplSpan(tpl: { escapeValid: TokenPattern | null }): { strict: boolean; call(s: string, p: string, strict: string): string };
  // The name the target prints the identifier escape check's Unicode identifier class under
  // (lex-family.ts UNI_CLASS), `(cp) -> int`; null when no scanner checks an escape, so the target prints none.
  uniClass(ir: ParserIR): string | null;
  // The name it prints the Unicode IdentifierName scanner under (lex-family.ts UNI_IDENT),
  // `(s, p) -> int`: the end, or -1; null when the scanners do not call it (no identifier-like
  // token has a prefix), so the target prints none.
  uniIdent(ir: ParserIR): string | null;
  /** The name under which the shared indent lexer calls the target's extension of a name beyond ASCII, (s, e) -> end; null: it does not. */
  uniExt(ir: ParserIR): string | null;
  // Whether a scanner looks a text up in the lexer's literal table (lex-family.ts wordSetBody, through
  // the lowering's lidOf): a host that prints the scanners alone prints that lookup beside them.
  scanLids(ir: ParserIR): boolean;
  // The printed names of an element region's routines (lex-family.ts elementFns): the frame
  // step, the type-parameter veto, the guess at a signature, the raw body, and
  // whether a tagOpen opens a tag (tagStart).
  // A root region's (lex-family.ts rootFns): an open tag's void name, a closeMarker that is no token,
  // the keyword id of a tag token of ElementPlan.tagKw.
  // (a total lex, hasCut) whether a raw body that ended there was cut at an unfinished close tag.
  elementFn(which: 'frame' | 'opens' | 'guess' | 'inner' | 'raw' | 'tagStart' | 'void' | 'noSelf' | 'kw' | 'root' | 'rootRaw' | 'attr' | 'inertEnd' | 'cut' | 'cutAt' | 'blanks'): string;
  // The name of the test that says beforehand that the frame step lexes nothing in a tag (lex-family.ts EL_PLAIN_FN),
  // `(frame, unit) -> bool`; null for a grammar without it.
  elementPlain(ir: ParserIR): string | null;
  // the first units in whose dispatch arms an inner tag token is tried (parser-ir.ts innerInArm); elementFn('inner') tries it
  elementInner(ir: ParserIR): number[];
  // The printed names of the markup container's name tests (lex-family.ts containerFns).
  markupFn(which: 'same' | 'optional' | 'trigger'): string;
  // A shape (emit option `shape`) planned against the IR built from its grammar (src/shape/shape-plan.ts),
  // and its construct plans printed (refused for a target whose Lowering has no `shape`).
  shapePlan(shape: Shape, ir: ParserIR): ShapePlan;
  shapeFamily(plan: ShapePlan): string;
  // The emit option `checks` (src/shape/check-family.ts): what a target prints beside the evaluator (its tree access, its
  // name map, its entry), and the evaluator's methods over L's receiver with its one table (`unpack`: and its decoder).
  checkPlan(checks: Checks, ir: ParserIR): CheckPlan;
  checkFamily(plan: CheckPlan, recovery: boolean, unpack?: boolean, L?: Lowering): { methods: string; table: string };
}

export interface TargetDefinition {
  name: string;
  ext: string;
  lowering?: Lowering;
  emitParser(grammar: Grammar, shared: SharedAlgorithms, opts: EmitOptions): string;
  emitRunner?(opts?: EmitOptions): string;
  // The target prints the slash trail (trail-family.ts) in its engine, so its recovery interpreter
  // carries the trail's hooks too (recoveryTables' `slash`). Absent: neither.
  trail?: boolean;
  openRows?: boolean;                             // it has the emit option of that name (target.ts)
}

export interface PortableTarget extends Target {
  lowering?: Lowering;
  shared: SharedAlgorithms;
}

const registry = new Map<string, PortableTarget>();

export function defineParserTarget(def: TargetDefinition): PortableTarget {
  if (registry.has(def.name)) throw new Error(`defineParserTarget: target ${def.name} is already registered`);
  const lowering = (): Lowering => {
    if (!def.lowering) throw new Error(`defineParserTarget: target ${def.name} supplies no Lowering for shared algorithms`);
    return def.lowering;
  };
  const shared: SharedAlgorithms = {
    relexFamily: (ir) => {
      if (!lowering().relex) throw new Error(`defineParserTarget: target ${def.name} supplies no token-stream Lowering for the relex family`);
      return emitRelexFamily(ir, lowering());
    },
    relexTakes,
    relexHolds, relexAsksValue, metaLayout,
    relexCuts,
    cutTokens: () => CUT.tokens,
    hasCut, cutEnds, cutTest: (ir) => cutEnds(ir) ? [LEX_CUT_FN, true] : [LEX_FLAGGED_FN, false],
    flagsFn: (ir) => hasCut(ir) && !cutEnds(ir) ? lowering().ident(FLAG_SPLICE_FN) : null,
    relexStays,
    relexEdits: (ir, a) => lowering().expr.call(lowering().ident(RELEX_EDITS), relexEditsArgs(ir, a)),
    relexTotal: (ir, stays, strictPart) => emitRelexTotal(ir, lowering(), stays, strictPart),
    mendFamily: (ir) => emitMendFamily(ir, lowering()),
    relexEditsTotal: (ir, a) => lowering().expr.call(lowering().ident(RELEX_EDITS_TOTAL), relexEditsTotalArgs(ir, a)),
    siteFamily: (ir, L, omit) => emitSiteFamily(ir, L ?? lowering(), omit),
    rebindFamily: (ir, part, L, recovery = false) => emitRebindFamily(L ?? lowering(), buildLexIdPlan(ir), part, ir.slash !== undefined, recovery && ir.slash !== undefined),
    reparseFamily: (went, L) => emitReparseFamily(L ?? lowering(), went),
    arenaFamily: (voids, L) => emitArenaFamily(L ?? lowering(), voids),
    walkFamily: (part, L) => ({ live: emitLiveFamily, count: emitCountFamily, json: emitJsonFamily })[part](L ?? lowering()),
    spanFamily: (part, voids, L) => ({ shift: emitShiftFamily, span: emitSpanFamily })[part](L ?? lowering(), voids),
    recoveryFamily: (ir, methods, verify = false, rows = null, L) => {
      if (!lowering().record || !lowering().relex) throw new Error(`defineParserTarget: target ${def.name} supplies no record and token-stream Lowering for the recovery family`);
      const ids = buildLexIdPlan(ir);
      const ar = buildArenaIdPlan(ir, ids);
      const rt = recoveryTables(ir, ids, ar, def.trail === true);
      return emitRecoveryFamily(L ?? lowering(), rt.data, methods, hasRebind(ir), ids, hasCappedSeq(ir), diagLabels(ir, ids, ar), hasUnaryNud(ir), mkIdsOf(ir, ids), rt.whole, rt.emptyEntry, rt.stateKinds, ir.indent !== undefined, rt.picks, rt.measure, verify, tplCookedKids(ir, ids), hasAdjacentSteps(ir), rt.shares, hasFollowSteps(ir), hasBoundedArms(ir), ir.failMemo.n > 0, hasNudCuts(ir), hasPrefixCaps(ir), hasOperandsAt(ir), ir.goalWhen === true, rt.slash, rows, ir.elements?.signature != null, rt.ended, rulesNest(ir), hasSomeSteps(ir), endsLoops(ir));
    },
    lexScan: (ir, open) => emitLexScan(ir, lowering(), open),
    scannedTokens,
    scanner: (token) => {
      if (lowering().spliceInline) throw new Error(`defineParserTarget: target ${def.name} splices scanners; use scanInline`);
      return lowering().ident(scannerName(token));
    },
    openTokens: openScans,
    quoteCut: (ir, token) => (quoteToks(ir).includes(token) ? { fn: lowering().ident(QUOTE_CUT_FN), end: ir.elements!.tagClose.charCodeAt(0) } : null),
    openScanner: (token) => lowering().ident(openScannerName(token)),
    scanInline: (ir, token, at) => emitScanInline(ir, lowering(), token, at),
    valueRule: (p) => valueRule(lowering(), p),
    valueTables,
    punctNotBefore: (ir, lit, s, p) => (ir.punctNotBefore[lit] ? lowering().expr.call(lowering().ident(punctNotBeforeName(ir, lit)), [s, p]) : null),
    lexTrivia: (ir, open) => emitLexTrivia(ir, lowering(), open),
    lexDiags: (ir) => emitLexDiags(ir, lowering(), { unterm: DK_UNTERM, badEscape: DK_BADESC }),
    triviaKinds,
    tokenLiterals: lexerLiterals,
    signLiterals,
    metaAfter: (ir) => { const args = lexRecords(ir, lowering()); return args && { fn: META_AFTER, args }; },
    mayHoldLineTerm, readsEscapes, tokenAsks, changesState,
    readsSkippedLineTerms,
    templateLiterals,
    tplSpan: (tpl) => {
      const strict = tplSpanStrict(tpl);
      return { strict, call: (s, p, st) => lowering().expr.call(lowering().ident(TPL_SPAN), strict ? [s, p, st] : [s, p]) };
    },
    uniClass: (ir) => (lexScanFamily(ir).fns.some((f) => f.name === UNI_CLASS) ? lowering().ident(UNI_CLASS) : null),
    uniIdent: (ir) => (readsUniIdent(ir) ? lowering().ident(UNI_IDENT) : null),
    uniExt: (ir) => (ir.indent && ir.identLike.length ? lowering().ident(UNI_EXT) : null),
    scanLids: (ir) => lexScanFamily(ir).lids,
    shapePlan: planShape,
    checkPlan,
    checkFamily: (plan, recovery, unpack, L) => emitCheckFamily(L ?? lowering(), plan, recovery, unpack),
    shapeFamily: (plan) => {
      if (!lowering().shape) throw new Error(`defineParserTarget: target ${def.name} prints no shape values (Lowering.shape): it cannot emit a shape-building parser yet`);
      return printFns(lowering(), plan.fns);
    },
    elementFn: (which) => lowering().ident({ frame: EL_FRAME_FN, opens: EL_OPENS_FN, guess: EL_GUESS_FN, inner: EL_INNER_FN, raw: EL_RAW_FN, tagStart: EL_TAG_START_FN, void: EL_VOID_FN, noSelf: EL_NO_SELF_FN, kw: EL_KW_FN, root: EL_ROOT_FN, rootRaw: EL_ROOT_RAW_FN, attr: EL_ATTR_FN, inertEnd: EL_INERT_END_FN, cut: EL_CUT_FN, cutAt: EL_CUT_AT_FN, blanks: EL_BLANKS_FN }[which]),
    elementPlain: (ir) => (tagUnits(ir) ? lowering().ident(EL_PLAIN_FN) : null),
    elementInner: innerUnits,
    markupFn: (which) => lowering().ident({ same: MK_SAME_FN, optional: MK_OPTIONAL_FN, trigger: MK_TRIGGER_FN }[which]),
  };
  const target: PortableTarget = {
    name: def.name,
    ext: def.ext,
    lowering: def.lowering,
    shared,
    emitParser: (grammar, opts = {}) => {
      checkEmitOptions(opts);
      if (opts.openRows && !def.openRows) throw new Error(`portable: the emit option \`openRows\` (a gate's) is not one of the ${def.name} target's`);
      if (grammar.indent && opts.shape) throw new Error('portable: a shape-building parser of an indent grammar is not supported yet (the emit option `shape`)');
      if (opts.entries && opts.shape) throw new Error('portable: the emit options `entries` and `shape` together: a shape builds the value of the grammar\'s entry rule alone');
      if (opts.checks && opts.shape) throw new Error('portable: the emit options `checks` and `shape` together: the checks read the tree, which a shape-building parser does not build');
      if (opts.checks && opts.checks.shape.source !== grammar) throw new Error('portable: the checks were defined on another grammar object than the one emitted');
      // (what the checks do not find is said under the file's first line)
      return def.emitParser(grammar, shared, opts).replace('\n', () => '\n' + leftOutNote(opts.checks));
    },
  };
  if (def.emitRunner) target.emitRunner = def.emitRunner;
  registry.set(def.name, target);
  return target;
}

export function registeredTargets(): PortableTarget[] {
  return [...registry.values()];
}
