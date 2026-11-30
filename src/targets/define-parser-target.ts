// `defineParserTarget`: the one entry point each portable target module calls to register itself.
// A target supplies its name, its `Lowering` (how the
// shared algorithm IR is spelled, stored, owned and sized in that language) and its own parser
// emitter; it receives the shared algorithm families already printed with that lowering, so a
// target never authors or re-decides those algorithms. A target that embeds no shared algorithm
// may omit the lowering; asking it for one is then an error.
import type { Lowering } from '../ir/algo-ir.ts';
import type { EmitOptions, Target } from './target.ts';
import { type LexTok, type ParserIR, buildArenaIdPlan, buildLexIdPlan, hasCappedSeq, hasRebind, hasUnaryNud, recoveryTables } from '../ir/parser-ir.ts';
import type { Grammar, TokenPattern } from '../grammar/types.ts';
import { lexScanFamily, emitLexDiags, emitLexTrivia, triviaKinds, EL_FRAME_FN, EL_OPENS_FN, EL_RAW_FN, EL_REACH_FN, EL_TAG_START_FN, MK_OPEN, MK_OPTIONAL_FN, MK_SAME_FN, MK_TAG_FN, MK_TEXT_FN, MK_TRACK_FN, MK_TRIGGER_FN, TPL_SPAN, tplSpanStrict, UNI_CLASS, UNI_IDENT, emitLexScan, hasUniPrefix, emitScanInline, openScannerName, openTokens, scannedTokens, scannerName, templateLiterals, lexerLiterals } from '../ir/lex-family.ts';
import { RELEX_EDITS, RELEX_EDITS_TOTAL, emitRelexFamily, emitRelexTotal, relexEditsArgs } from '../ir/relex-family.ts';
import { emitReuseFamily } from '../ir/reuse-family.ts';
import { DK_BADESC, DK_UNTERM, diagLabels, emitRecoveryFamily } from '../ir/recovery-family.ts';
import { emitRebindFamily } from '../ir/rebind-family.ts';
import { emitReparseFamily } from '../ir/reparse-family.ts';
import { printFns } from '../ir/algo-ir.ts';
import { planShape, type ShapePlan } from '../shape/shape-plan.ts';
import type { Shape } from '../shape/shape2-eval.ts';

// The shared algorithm families, printed for the defining target.
export interface SharedAlgorithms {
  relexFamily(ir: ParserIR): string;
  // A call of the relex family's relexEdits over (text, toks, edits): the old tokens are passed only
  // where the family's relex reads them (relex-family.ts relexEditsArgs).
  relexEdits(ir: ParserIR, text: string, toks: string, edits: string): string;
  // The total relex (the recovery module's total document), printed after relexFamily, and a call
  // of its relexEdits (arguments as relexEdits').
  relexTotal(ir: ParserIR): string;
  relexEditsTotal(ir: ParserIR, text: string, toks: string, edits: string): string;
  // The incremental reuse decisions over recorded top-level entries (empty without `ir.reuse`).
  reuseFamily(ir: ParserIR): string;
  // Total parsing's diagnostics and their one formatter (src/ir/recovery-family.ts), for the emit
  // option `recovery`.
  // With the strict interpreter over the parse plan's table (parser-ir recoveryTables);
  // `methods`: only its engine methods (true) or only the free functions (false), for a target
  // that prints its engine's methods inside the receiver's declaration.
  recoveryFamily(ir: ParserIR, methods?: boolean): string;
  // The mixfix operand re-bind (src/ir/rebind-family.ts) for one engine form: its free function
  // (`free`, once per module) or its method; `L`: the engine form's lowering, where the target
  // spells a method's receiver per form (default: the target's lowering).
  rebindFamily(ir: ParserIR, part: 'free' | 'methods', L?: Lowering): string;
  // The demand form's re-parse (src/ir/reparse-family.ts): its method for one engine form.
  reparseFamily(L?: Lowering): string;
  // The token scanners, the tokens they cover, and the printed name of the scanner a dispatch
  // site calls for a token. A lowering with `spliceInline` gets the scanner's statements for its
  // dispatch site instead (`out` declared and holding the scanner's result).
  // With `open` (the emit option `recovery`), the unterminated forms' scanners too (lex-family.ts
  // openForm): `openTokens` are the tokens that have one, `openScanner` the name a dispatch site
  // calls (never spliced: the forms are cold).
  lexScan(ir: ParserIR, open?: boolean): string;
  scannedTokens(ir: ParserIR): LexTok[];
  scanner(token: string): string;
  openTokens(ir: ParserIR): LexTok[];
  openScanner(token: string): string;
  scanInline(ir: ParserIR, token: string, at: { s: string; p: string; out: string }): string[];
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
  // The printed names of an element region's routines (lex-family.ts elementFns): the frame
  // step, the type-parameter vetoes, the read end of a signature's decision, the raw body, and
  // whether a tagOpen opens a tag (tagStart).
  elementFn(which: 'frame' | 'opens' | 'reach' | 'raw' | 'tagStart'): string;
  // The printed names of markup mode's routines (lex-family.ts markupFns): the lexer's three steps
  // and the container's name tests.
  markupFn(which: 'text' | 'tag' | 'track' | 'same' | 'optional' | 'trigger'): string;
  // The first of the lexer's in-a-tag states (lex-family.ts MK_OPEN): below it the machine lexes text.
  markupTag: number;
  // A shape (emit option `shape`) planned against the IR built from its grammar (src/shape/shape-plan.ts),
  // and its construct plans printed (refused for a target whose Lowering has no `shape`).
  shapePlan(shape: Shape, ir: ParserIR): ShapePlan;
  shapeFamily(plan: ShapePlan): string;
}

export interface TargetDefinition {
  name: string;
  ext: string;
  lowering?: Lowering;
  emitParser(grammar: Grammar, shared: SharedAlgorithms, opts: EmitOptions): string;
  emitRunner?(opts?: EmitOptions): string;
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
    relexEdits: (ir, text, toks, edits) => lowering().expr.call(lowering().ident(RELEX_EDITS), relexEditsArgs(ir, text, toks, edits)),
    relexTotal: (ir) => emitRelexTotal(ir, lowering()),
    relexEditsTotal: (ir, text, toks, edits) => lowering().expr.call(lowering().ident(RELEX_EDITS_TOTAL), relexEditsArgs(ir, text, toks, edits)),
    reuseFamily: (ir) => {
      if (!lowering().record) throw new Error(`defineParserTarget: target ${def.name} supplies no record Lowering for the reuse family`);
      return emitReuseFamily(ir, lowering());
    },
    rebindFamily: (ir, part, L) => emitRebindFamily(L ?? lowering(), buildLexIdPlan(ir), part),
    reparseFamily: (L) => emitReparseFamily(L ?? lowering()),
    recoveryFamily: (ir, methods) => {
      if (!lowering().record || !lowering().relex) throw new Error(`defineParserTarget: target ${def.name} supplies no record and token-stream Lowering for the recovery family`);
      const ids = buildLexIdPlan(ir);
      const ar = buildArenaIdPlan(ir, ids);
      const rt = recoveryTables(ir, ids, ar);
      return emitRecoveryFamily(lowering(), rt.data, methods, hasRebind(ir), ids, hasCappedSeq(ir), diagLabels(ir, ids, ar), hasUnaryNud(ir), rt.whole);
    },
    lexScan: (ir, open) => emitLexScan(ir, lowering(), open),
    scannedTokens,
    scanner: (token) => {
      if (lowering().spliceInline) throw new Error(`defineParserTarget: target ${def.name} splices scanners; use scanInline`);
      return lowering().ident(scannerName(token));
    },
    openTokens,
    openScanner: (token) => lowering().ident(openScannerName(token)),
    scanInline: (ir, token, at) => emitScanInline(ir, lowering(), token, at),
    lexTrivia: (ir, open) => emitLexTrivia(ir, lowering(), open),
    lexDiags: (ir) => emitLexDiags(ir, lowering(), { unterm: DK_UNTERM, badEscape: DK_BADESC }),
    triviaKinds,
    tokenLiterals: lexerLiterals,
    templateLiterals,
    tplSpan: (tpl) => {
      const strict = tplSpanStrict(tpl);
      return { strict, call: (s, p, st) => lowering().expr.call(lowering().ident(TPL_SPAN), strict ? [s, p, st] : [s, p]) };
    },
    uniClass: (ir) => (lexScanFamily(ir).fns.some((f) => f.name === UNI_CLASS) ? lowering().ident(UNI_CLASS) : null),
    uniIdent: (ir) => (hasUniPrefix(ir) ? lowering().ident(UNI_IDENT) : null),
    shapePlan: planShape,
    shapeFamily: (plan) => {
      if (!lowering().shape) throw new Error(`defineParserTarget: target ${def.name} prints no shape values (Lowering.shape): it cannot emit a shape-building parser yet`);
      return printFns(lowering(), plan.fns);
    },
    elementFn: (which) => lowering().ident({ frame: EL_FRAME_FN, opens: EL_OPENS_FN, reach: EL_REACH_FN, raw: EL_RAW_FN, tagStart: EL_TAG_START_FN }[which]),
    markupTag: MK_OPEN,
    markupFn: (which) => lowering().ident({ text: MK_TEXT_FN, tag: MK_TAG_FN, track: MK_TRACK_FN, same: MK_SAME_FN, optional: MK_OPTIONAL_FN, trigger: MK_TRIGGER_FN }[which]),
  };
  const target: PortableTarget = {
    name: def.name,
    ext: def.ext,
    lowering: def.lowering,
    shared,
    emitParser: (grammar, opts = {}) => {
      // What no printer has for a markup-mode grammar (MarkupPlan) yet, refused for every target.
      if (grammar.markup && opts.recovery) throw new Error(`${def.name}Target: a markup-mode grammar has no total parsing yet (emit option \`recovery\`); parse, parseWith and createDoc are available`);
      if (grammar.markup && opts.trivia) throw new Error(`${def.name}Target: a markup-mode grammar has no trivia (no skip token)`);
      // TRANSITION (indent mode, src/ir/indent-family.ts): an indent grammar has the strict parser
      // only. Exit: total parsing over the indent lexer lands (its lexer errors as soft errors).
      if (grammar.indent && opts.recovery) throw new Error('portable: total parsing of an indent grammar is not supported yet (the emit option `recovery`)');
      if (grammar.indent && opts.shape) throw new Error('portable: a shape-building parser of an indent grammar is not supported yet (the emit option `shape`)');
      return def.emitParser(grammar, shared, opts);
    },
  };
  if (def.emitRunner) target.emitRunner = def.emitRunner;
  registry.set(def.name, target);
  return target;
}

export function registeredTargets(): PortableTarget[] {
  return [...registry.values()];
}
