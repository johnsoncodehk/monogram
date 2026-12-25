// The Go Target for parser-ir. Renders the same language-agnostic ParserIR as tsTarget
// into a self-contained Go program (Go stdlib only — the lexer is regex-free, so it compiles
// with no module dependencies). Its CST JSON is checked byte-for-byte against the interpreter,
// so `emitParser(grammar, goTarget)` is a real, verified Go parser derived from the
// same grammar definition.
//
// ARENA allocation (to minimise GC pressure, as tsgo does): nodes live in a flat `nodes []Node`,
// their children in a flat `kids []int32`, and in-progress children accumulate on a `scratch`
// stack. A node is an int32 index, never a heap pointer. Backtracking truncates the three
// slices to saved lengths; the slices keep their capacity across parses (reset to len 0), so a
// warmed parser allocates ~nothing per parse.
import { beforeTest, checkEndToken, emitCursorFamily, END_TOKEN, slashToks, slashTokTest } from '../ir/cursor-family.ts';
import { emitTrailFamily, LEXER_TRAIL } from '../ir/trail-family.ts';
import { hasMend } from '../ir/mend-family.ts';
import { allOf, lexReadsGoal, rowIdOf, tplSite, slashReaders, beats, bestMark, type Cand, type CandList, type CommitArm, type NudCand, type NudState, hasSites, endsLoops, hasEntrySites, SITE_W, SITE_WORD_SHIFT, ENTRY_GID, DEPTH_QUANT, DEPTH_ROW_MASK, DEPTH_ROW_SHIFT, DEPTH_STICKY, type ParserIR, type PickLowering, type MarkForm, type RdRule, type PrattRule, type Step, type LexTok, type NewlineCfg, type Guard, type LexFirstBytes, type LexIdPlan, type ArenaIdPlan, type AssignTargetsIR } from '../ir/parser-ir.ts';
import { guardTests, MK_OPS, mkOpsOf, elementReadsEq, elementInnerName, innerInArm, elementTagAt, elementInertAt, EL_INERT, EL_NAME_AT, EL_ROOT_FRAME, EL_ROOT_RAW, EL_ROOT_STEP, hasNudCuts, hasSharedStart, hasBracketCells, hasSlashSkips, pickShell, prattTail, hasRebind, hasUnaryNud, demandTwinCond, demandLids, DEFER_SHIFT, blockBody, elementBraceSteps, elementSkipsText, portableIR, entryNames, buildLexDispatchPlan, lexTokFirstBytes, punctFirstBytes, buildLexIdPlan, buildLidPrefilter, buildLidTables, lidWordByte, buildArenaIdPlan, withReservedRules, lidOf, lidDeltaTable, ctxWordLids, ctxWordBits, ctxWord, kidOf, lidFlagTable, VALUE_FN, ttIdOf, ruleIdOf, tplHoleRules, tplCookedHoles, tplCookedUsed, tokenSetBits, prattOpTables, prefixCapTest, prattOpRow, OP_ROW, prattForms, binaryForms, stepExpr as walkExpr, stepStmts as walkStmts, ruleShell, prattShell, compLeadLids, type PortableFacts, type StepLowering, type DispatchLowering, type PrattLowering, type CommitLowering, hasFollowSteps, looksFlat, looksOne, looksWanted } from '../ir/parser-ir.ts';
import type { Grammar } from '../grammar/types.ts';
import { defineParserTarget, type SharedAlgorithms } from './define-parser-target.ts';
import { callsAskOff, callsOnly, cfmCells, emitCandMemoFamily, hasFailMemo, hitTells, keepsReach } from '../ir/candmemo-family.ts';
import { emitPlaceFamily, placePairs } from '../ir/place-family.ts';
import { inKey } from '../ir/kept.ts';
import { type CallKind, type CallTo, keptCall, keptCalls, keepsCallsAs, type KeptCalls } from '../ir/kept-calls.ts';
import { emitPickFamily, deepQuant, pickCells, pickEpochEnd } from '../ir/pick-family.ts';
import { emitRoomFamily } from '../ir/room-family.ts';
import type { EmitOptions } from './target.ts';
import type { Checks } from '../shape/checks.ts';
import { valueNames } from '../shape/checks-plan.ts';
import { repairAtToken, type RecRows, entryIterOne, RM_DIAGS, hasTagRepairs, RM_FAIL, RM_PROBE, RM_SP, RM_ATT, RM_AMAX, nativeCases, shorterDispatch } from '../ir/recovery-family.ts';
import { ATOM, COMPARISON, findAnyName, stopBytes, isNum, isOpt, isRec, isRecList, recName, type BinOp, type Lowering, unitMask, type MkMeta, type R, type TokInt, type Ty } from '../ir/algo-ir.ts';
import { uniIdentPlan, uniLookup } from '../grammar/uni-ident.ts';
import { type TextUnits, firstUnit, unitLen } from '../grammar/text-units.ts';
import { E_CUT, LEAF_TOKS, LIMIT_ERRORS } from '../ir/reject-family.ts';
import { INDENT_ERRORS, INDENT_LEX_FN, IND_FROM, IND_TAIL, TOK_COMMENT, TOK_FLOW, hardLexTest } from '../ir/indent-family.ts';

const relexCuts = (ir: ParserIR): boolean => goTarget.shared.relexCuts(ir);

const J = (v: unknown) => JSON.stringify(v);
// Go strings are indexed by UTF-8 byte: every offset and length printed here is in bytes.
const UNITS: TextUnits = 'utf8';
const tlen = (text: string): number => unitLen(text, UNITS);

// A longest-match candidate's Guard (parser-ir.ts guardTests) over the buffered token t. Guard.pairs
// in place, not as a helper (Rust's pair_in): it is over Go's inline budget (go build -gcflags=-m:
// not inlinable), so each test would become a call.
// A path (Guard.paths) is a method of its own: in place it put typescriptreact's nud_Expr over 5,000 nodes, where
// Go inlines nothing above cost 20 (memoOpenGo below: measured +2.2% of a parse of gen-tm.tsx).
const pathGo = (test: string): string => {
  const f = goPathFns.get(test) ?? { name: `path${goPathFns.size}`, text: '' };
  f.text = `func (p *cursor) ${f.name}() bool { return ${test} }\n`;
  goPathFns.set(test, f);
  return `p.${f.name}()`;
};
const guardCond = (g: Guard, t: string, keyed: boolean): string[] => guardTests(g, keyed, {
  inSet: (set) => `${goLib('inTokenSet')}(${set}, ${t})`, second: (set) => `p.${goLib('secondIn')}(${set})`, nth: (n, set) => `p.${goLib('nthIn')}(${n}, ${set})`, path: pathGo,
  ctxWords: (bits) => `(p.ctx&${bits} != 0 && ${goLib('inCtxWords')}(p.ctx, ${t}))`,
});
// `if <conds> <body>` as one statement line (just the body when there is no condition).
const ifGo = (conds: string[], body: string) => (conds.length ? `\tif ${conds.join(' && ')} ${body}` : `\t${body}`);
// A candidate list's Dispatch over the buffered token t: arm(i, keyed) is candidate i's statement.
// nilable: t may be nil (no token left), which no key matches.
const dispatchGoL = (t: string): DispatchLowering => ({
  sw: (by, cases) => `\tswitch ${t}.${by === 'lid' ? 'Lid' : 'Kid'} {\n${cases.map((c) => `\tcase ${c.key}:\n${c.arms.join('\n')}`).join('\n')}\n\t}`,
  nil: (sw) => sw,
});
// Go lowers an integer switch to a jump table when, after merging consecutive values of one clause
// into a range, it has at least 8 clauses and its value range is at most 4 times that
// (cmd/compile walk/switch.go, tryJumpTable); otherwise to a binary search. So whether a dispatch is
// a table would depend on how its arms happen to share statements: one arm more or less flips it
// (the TypeScript Expr NUD's kind switch: 8 merged clauses, then 7 after one arm left: +2
// instructions per NUD). The ids missing from such a switch's range, listed in one empty clause,
// split every merged range, so Go sees one clause per listed key: printed when that makes a table of
// a switch with no default (an empty clause is then the same as no match).
const goJumpTableGaps = (cases: { keys: string[] }[]): number[] => {
  const keyed = cases.flatMap((c, i) => c.keys.map((k) => [Number(k), i] as const)).sort((a, b) => a[0] - b[0]);
  const clauses = (ks: (readonly [number, number])[]) => ks.filter((k, j) => j === 0 || !(ks[j - 1]![1] === k[1] && ks[j - 1]![0] + 1 === k[0])).length;
  const table = (n: number, width: number) => n >= 8 && width <= 4 * n;
  if (keyed.length < 8) return [];
  const lo = keyed[0]![0], hi = keyed[keyed.length - 1]![0];
  if (table(clauses(keyed), hi - lo + 1)) return [];
  const have = new Set(keyed.map((k) => k[0]));
  const gaps: number[] = [];
  for (let v = lo; v <= hi; v++) if (!have.has(v)) gaps.push(v);
  const padded = [...keyed, ...gaps.map((v) => [v, -1] as const)].sort((a, b) => a[0] - b[0]);
  return gaps.length > 0 && table(clauses(padded), hi - lo + 1) ? gaps : [];
};
// A Commit's switch (parser-ir.ts commitWalk) over the buffered token t.
const commitSwGo = (t: string): CommitLowering => ({
  sw: (by, cases, dflt) => {
    const gaps = dflt ? [] : goJumpTableGaps(cases);
    return `\tswitch ${t}.${by === 'lid' ? 'Lid' : 'Kid'} {\n${cases.map((c) => `\tcase ${c.keys.join(', ')}:${c.stmt ? `\n${c.stmt}` : ''}`).join('\n')}${gaps.length ? `\n\tcase ${gaps.join(', ')}:` : ''}${dflt ? `\n\tdefault:\n${dflt}` : ''}\n\t}`;
  },
  ifAll: ifGo,
  notAll: (conds) => `!(${conds.join(' && ')})`,
  pickDecl: '\t_c := 0',
  pick: (n) => `{ _c = ${n} }`,
  picked: (cases) => `\tswitch _c {\n${cases.map((c) => `\tcase ${c.n}:\n\t${c.stmt}`).join('\n')}\n\t}`,
});
// A committed candidate's body in a building form: `cond` from here; matched, `ret` of its node
// (`fin` over the scratch start and the start position), else undone (`undo`: the checkpoint taken,
// the undo to it, and where it keeps the scratch start and the position; none when the candidate
// fails clean, so none is taken). The native engine's is its mark / reset (both within Go's inline
// budget); the builder engine's mark is not inlined around the builder's Checkpoint, so its
// checkpoint and undo stay printed in place (measured: +0.27% builder instructions with mark()).
type GoUndo = { take: string; undo: string; sb: string; save: string };
// Whether the library being printed has reuse sites (parser-ir.ts SitePlan): the direct engine then
// keeps the row table, and the rules that can make a row (Forms.siteRules, SITE_FORMS) are printed a
// second time in RECORDING form ('S': `sparse<Rule>`, `sub<id>S`), which a document's parse runs. Only
// there the table's length `p.tn` exists for the frames: each recording-form frame that undoes keeps
// it in a local and puts it back where it undoes (an rd rule's frame `tn`; a mark's frame `tm`: a
// branch, a commit, a full-mark body, a longest suffix). mark / reset and every plain-form function
// are those of a grammar without sites: Parse pays nothing for the sites.
let SITES = false;
// Whether a node without a token can be a child of the module's trees (Node.Void): ParserIR.voids, or its recovery.
let VOIDS_GO = false;
let SITE_FORMS: { rules: Set<string>; shared: boolean[] } = { rules: new Set(), shared: [] };
let SITE_PRATT_GO = new Set<string>();
// (target-ts.ts onEditTs: what stands below an operator rule records in an edit's parse only)
const onEditGo = (plain: string, rec: string): string => `(p.held && ${rec} || !p.held && ${plain})`;
// An entry group (SitePlan.entry): the sites are the iterations of the entry repetition, in both
// engines (`sparse<Entry>`, `sparse<Entry>W`). With nested sites below it (code grammars: statements,
// class members, switch cases) only the direct engine records those: the builder engine's recording
// form is the entry rule's alone, its callees called in their plain form (docs/REGIONS.md, Owed).
let ENTRY_SITES = false;
// The grammar's goals (ParserIR.goals; docs/GRAMMAR.md "Goals"): the Goal type and the entries that take one
// (NewDocGoal, NewDocWithGoal, ParseWithGoal, NewTotalDocGoal, ParseTotalGoal) are printed only for a grammar that
// declares goals; G(s) is s for such a grammar and '' (or f) for every other, whose emission is unchanged.
let GOALS = false;
const G = (s: string, f = ''): string => (GOALS ? s : f);
// The entries a parse can begin at beside the grammar's (ParserIR.entries): the Entry type and ParseWithEntry, likewise; EN as G.
let ENTRIES = false;
const EN = (s: string, f = ''): string => (ENTRIES ? s : f);
const goCap = (n: string): string => n[0]!.toUpperCase() + n.slice(1);
function goalsGo(ir: ParserIR): string {
  const gs = ir.goals!;
  return `// Goal is a goal the grammar declares: the context a parse begins in. 0 names none (the entry's reading).
type Goal uint8
const (
${gs.map((g, i) => `\tGoal${goCap(g.name)}${i === 0 ? ' Goal = iota + 1' : ''}`).join('\n')}
)
// goalWords: each goal's word, by Goal (parser-ir.ts ParserIR.goals)
var goalWords = [...]uint8{0, ${gs.map((g) => g.word).join(', ')}}
${lexReadsGoal(ir) ? `// lexIn: the stacks of a lex in the parse's goal
func (c *cursor) lexIn() *lexStacks { return &${goStacks(ir, 'c.goal')} }\n` : ''}func (c *cursor) enterGoal() { c.gw = goalWords[c.goal]; c.ctx = c.gw & ${ir.goalCtx} }
`;
}
function entriesGo(ir: ParserIR): string {
  const names = entryNames(ir);
  const root = (recv: string, w: string, ty: string): string => `func (p *${recv}) parseRoot${w}(${w ? 'e Entry' : ''}) ${ty} {
	switch ${w ? 'e' : 'p.entry'} {
${ir.entries!.map((x, i) => `	case Entry${names[i + 1]}: return p.parse${x}${w}()`).join('\n')}
	}
	return p.parse${ir.entry}${w}()
}
`;
  return `// Entry is a rule ParseWithEntry can begin at: the text is then one such rule. 0 is ${ir.entry}, the grammar's entry.
type Entry uint16
const (
${names.map((n, i) => `	Entry${n}${i === 0 ? ' Entry = iota' : ''}`).join('\n')}
)
${root('engine', '', 'int32')}${root('parserW', 'W', '(spanned, bool)')}`;
}
// An entry group whose iteration can leave other than one child (EntryGroup.multi: plan B): head rows and slot rows.
let ENTRY_MULTI = false;
// The entry group's rows are the table's only rows (no nested site: plan B): the flat front end (a search
// on token end, rows adopted in runs). Otherwise the rows are NESTED and kept in PRE-order (reuse-family.ts:
// a row's slot taken when its site opens, its sub-rows the rows after it), an entry group's rows the
// outermost ones, and one site function (site) serves an entry iteration and a nested call alike.
let FLAT_SITES = false;
// Rows are keyed by the context word (SitePlan.word): key = row id | ctx << SITE_WORD_SHIFT.
let SITE_WORD = false;
// The engine keeps the refused-template-piece register (tfEnd: a total parser of a grammar with a
// `cooked` template) and rows nest: a node makes no row while the register is past its first token.
let SITE_TF = false;
// The parser has total parsing (EmitOptions.recovery): p.repairs is true while a broken text is recovered (recovery-family.ts).
let TOTAL_GO = false;
// The recovering parse of a total document records and adopts too (docs/REGIONS.md "Reuse in a broken text"): a
// recovery build of a grammar with nested sites (not a multi-slot entry group: its table records nothing while
// recovering, owed there as in the TypeScript and Rust targets). The document's recovering parse then runs in the
// DIRECT engine (its strict tree's arena: an adopted row's node is in it), through a second print of the shared
// interpreter over that engine (recovE); ParseTotal keeps the builder engine's (recov), over any Builder.
let REC_ROWS_GO = false;
// Whether a total document asks parse()'s verdict of a text whose raw body the total lex cut after the total parse, whose rows it then adopts
// (a grammar with slash forms asks it of every such text, before).
const judgesGo = (ir: ParserIR, shared: SharedAlgorithms): boolean => REC_ROWS_GO && !ir.slash && shared.hasCut(ir);
// (target-ts.ts HOLD)
let HOLD_GO = false;
// A total document reads parse()'s verdict of a broken text from its first wrong token on (relex-family.ts relexStrict).
let PART_GO = false;
// A total document keeps a broken text's whole tree over an edit that leaves its tokens as they were (relex-family.ts relexHeld).
let STAY_GO = false;
// The entry repetition's iteration body (entrySteps), which the recovering parse's enIter runs through site.
let ENTRY_ITER_GO = '';
// The rules that can read a slash (slashReaders).
let SLASH_RULES_GO: ReadonlySet<string> = new Set();
const UNDO_GO: GoUndo = { take: 'm := p.mark()', get undo() { return undoGo(); }, sb: 'm.sb', save: 'm.pos' };
// (the row table's length with it: an operator rule that refuses an operand leaves its rows to this: parser-ir.ts cleanRules)
const UNDO_GO_S: GoUndo = { take: 'm := p.mark(); tm := p.tn', get undo() { return `${undoGo()}; p.tn = tm`; }, sb: 'm.sb', save: 'm.pos' };
const undoGoWc = (recv: string): GoUndo => ({ take: `save := p.pos; sb := len(p.scratch); ${arenaCkpt()}`, undo: `p.back(save); ${lostGoW(recv)}`, sb: 'sb', save: 'save' });
// (sl: the arm may read a slash, slashReaders.arm: failing, it undoes the demands it made)
// The calls this parser keeps (kept-calls.ts), null: none; what each id runs, by receiver. A call's key: its id (odd: it leaves no node) above the six
// bits of a binding power. A frame that may have read one counts what it goes back over (candmemo.algo.ts wentBack).
let KEPT_GO: (KeptCalls & { runs: Map<string, string[]>; state: boolean }) | null = null;
const wentGo = (went: boolean, at: string): string => (went && KEPT_GO ? `p.wentBack(${at}); ` : '');
const commitBodyGo = (recv: string, { cond, site, nullable, went }: Omit<CommitArm, 'slash'>, undo: GoUndo | null, fin: (sb: string, save: string) => string, ret: (n: string) => string, sl = false) => {
  const u = undo ?? { take: 'save := p.pos; sb := len(p.scratch)', undo: 'p.back(save)', sb: 'sb', save: 'save' };
  return `{ ${lmGo(sl)}${u.take}; ${memoOpenGo(recv, site, cond, sl)}if ${memoCondGo(recv, site, cond, u.save, 'cfmEnd', sl)}${nullable ? ` && p.pos > ${u.save}` : ''} { ${ret(fin(u.sb, u.save))} }${sl ? `; p.${goLib('ended')}(lm)` : ''}${undo !== null || sl ? `; ${wentGo(went, u.save)}${u.undo}` : ''} }`;
};
// A committed candidate's statement: `body` when conds hold, then `fail` (unless body always returns).
// With no condition the body's block is the statement's own (blockBody).
// `fail` may be a thunk: it is spelled (and records what it calls, goLib) only where it is printed.
const commitGo = (conds: string[], body: string, fail: string | (() => string), returns = false) =>
  `{ ${conds.length ? `if ${conds.join(' && ')} ${body.startsWith('{') ? body : `{ ${body} }`}` : blockBody(body) ?? body}${conds.length || !returns ? `; ${typeof fail === 'string' ? fail : fail()}` : ''} }`;
// How a longest match's frames name the best's end (parser-ir.ts beats).
const BEST_GO = { best: 'bestPos', eq: '==' };
const biGo = (l: CandList) => (l.ties ? '; bi := -1' : '');
// ── The two frames of a construct that may have to undo what it tried ──
// Every one is printed by one of these, so what a frame costs in the output is decided here. The
// checkpoint (position, scratch length, arena lengths) and the undo back to it, in the native
// engine; the builder engine's checkpoint is the builder's (ckptGoW / undoGoW).
const ckptGo = 'm := p.mark();';
const undoGo = () => `p.${goLib('reset')}(m)`;
const ckptGoW = (_recv: string) => 'm := p.mark()';
// The builder engine's undo of the scratch and the arena to a checkpoint (the position is the caller's: p.back),
// one call to the engine's `drop`, which Go inlines (cost 72 of 80), so the compiled code is the undo printed in
// place. It is a call in the source because Go decides whether a function is too big to inline calls into
// (5000 nodes, counted before inlining) from the source, where the call counts fewer nodes than the undo: the
// typescript grammar's Expr NUD (41 undos) measured 4,868 nodes with it, 5,054 without (then over the threshold,
// and 75 calls in it to takeW were no longer inlined).
const dropGoW = (sb = 'sb', nb = 'nb', kb = 'kb') => `p.${goLib('drop')}(${sb}, ${nb}, ${kb})`;
const undoGoW = (_recv: string) => `p.back(m.pos); ${dropGoW('m.sb', 'm.nb', 'm.kb')}`;
// BRANCH frame: one branch of an ordered choice (`alt`): it returns true from the choice when the
// branch matched, and undoes it when it did not.
const branchGo = (cond: string, went = false) => `{ ${ckptGo} if ${cond} { return true }; ${wentGo(went, 'm.pos')}${undoGo()} }`;
const branchGoS = (cond: string) => `{ ${ckptGo} tm := p.tn; if ${cond} { return true }; ${undoGo()}; p.tn = tm }`;
const branchGoW = (cond: string, recv: string, went = false) => `{ ${ckptGoW(recv)}; if ${cond} { return true }; ${wentGo(went, 'm.pos')}${undoGoW(recv)} }`;
// CANDIDATE frame: one candidate of a longest-match list tried from `save`: when it matched and
// beats the best so far it becomes the best (`win` records it and moves the arena checkpoint past
// its node), else `lost` drops what it built; either way the position goes back to `save`.
// (a grammar with slash forms: one method, as the builder engine's; its NUD frames carry the trail's marks beside, and
// with the three statements in each TypeScript's nud_Expr passed 5,000 IR nodes, where Go's inliner cuts what it inlines into
// a function from cost 80 to 20: peek, matchTok and secondIn became calls, +3.8% of a parse. Measured: 5,104 nodes)
const lostGo = (rec = false) => `${SLASH_LC_GO || KEPT_GO ? `p.${goLib('dropE')}(sb, nb, kb)` : 'p.scratch = p.scratch[:sb]; p.nodes = p.nodes[:nb]; p.kids = p.kids[:kb]'}${rec ? '; p.tn = tn' : ''}`;
const lostGoW = (_recv: string) => dropGoW();
// A failure-memo site (parser-ir.ts planFailMemo; the building forms only): the attempt runs unless its
// failure here is kept (cfmIn: -1, the extent folded), and its outcome is offered to the memo (cfmEnd).
// In place it adds about 16 nodes to the function holding it, and Go calls a function of more than 5000 nodes (counted
// in the source, before inlining) 'big' and inlines nothing above cost 20 into it. The sites of typescript's Expr NUD
// pushed it over that line in both engines (its token helpers matchTok / peek / secondIn then became calls: measured
// +2.6% of a parse of checker.ts, +3% with the builder). So a site is a method of its own, one per site and attempt
// (`cm<n>`), started at the position, which takes the attempt's steps out of the function: every one in the builder
// engine; in the direct engine, whose functions are shorter, the long attempts only (memoLong), where the call is little
// beside the work (all as methods: +0.37% of a parse of gen-tm.ts, more stack at each level). Kept in goCmFns, printed
// beside the counted levels' methods (goLvFns).
// `km`: the demand log's length at the start (a grammar with slash forms).
// (`held`: the frame has the log's length in `lm`; a second local costs Go's inliner: LedLoop above)
const memoStartGo = (site: number, held = false) => `${SLASH_LC_GO && !held ? 'km := len(p.lg); ' : ''}ml := p.cfmIn(${site}); `;
const memoEndGo = (end: string, site: number, start: string, cond: string, held = false) => `ml >= 0 && p.${end}(${site}, ${start}, ${SLASH_LC_GO ? (held ? 'lm' : 'km') : '0'}, ml, ${cond})`;
const memoLong = (cond: string) => cond.length > 200 && !RECORDING_GO;
const memoOpenGo = (recv: string, site: number | null, cond: string, held = false) => (site === null || recv !== 'engine' || memoLong(cond) ? '' : memoStartGo(site, held));
const memoCondGo = (recv: string, site: number | null, cond: string, start: string, end = 'cfmEnd', held = false) => {
  if (site === null) return cond;
  return recv === 'engine' && !memoLong(cond) ? memoEndGo(end, site, start, cond, held) : memoFnGo(recv, site, cond, end);
};
// A site as a method of its own: in the builder engine every one (above), in both an attempt inside a step list (StepLowering.fmemo).
const memoFnGo = (recv: string, site: number, cond: string, end = 'cfmEnd'): string => {
  const key = `${recv}\0${site}\0${cond}\0${end}`;
  let f = goCmFns.get(key);
  if (!f) {
    const name = `cm${goCmFns.size}`;
    f = { name, text: `func (p *${recv}) ${name}() bool { s := p.pos; ${memoStartGo(site)}return ${memoEndGo(end, site, 's', cond)} }\n` };
    goCmFns.set(key, f);
  }
  return `p.${f.name}()`;
};
// A candidate that may read a slash (Cand.slash): its mark lm, the log's length at
// its start; its comparison settles it first (trail.algo.ts won) and the branch that did not take it undoes it (ended).
// Whether the grammar's errors name their exact place (ParserIR.guards; the TS target's PLACE): a candidate that wins gave nothing up.
let PLACE = false;
const wonBackGo = (at: string, went = false) => (PLACE ? `; ${wentGo(went, at)}p.${goLib('unread')}(${at})` : ''), lostBackGo = (at: string, went = false) => (PLACE ? `; ${wentGo(went, at)}p.back(${at}) }` : ` }; ${wentGo(went, at)}p.back(${at})`);
const candGo = (recv: string, c: Cand, win: string, lost: string) =>
  `{ ${lmGo(c.slash)}${memoOpenGo(recv, c.site, c.cond, c.slash)}if ${memoCondGo(recv, c.site, c.cond, 'save', 'cfmEnd', c.slash)} && ${beatsGo(c)} { ${win}${wonBackGo('save', c.went)} } else { ${lostSlGo(lost, c.slash)}${lostBackGo('save', c.went)} }`;
const lmGo = (sl: boolean) => (sl ? 'lm := len(p.lg); ' : '');
const beatsGo = (c: Cand) => (c.slash ? `p.${goLib('won')}(${beats(c, 'p.pos', BEST_GO)}, bestPos, lm)` : beats(c, 'p.pos', BEST_GO));
const lostSlGo = (lost: string, sl: boolean) => (sl ? `${lost}; p.${goLib('ended')}(lm)` : lost);
const endSlGo = (sl: boolean) => (sl ? `p.${goLib('ended')}(lm); p.back(save)` : 'p.back(save)');
// The lexer takes the parse's cursor (goSlashParam): a relex step passes none.
let SLASH_LC_GO = false;
let REC_MEMO_GO = false;   // (target-ts.ts REC_MEMO_TS)
// A recording rule is being printed (rdRuleGo): its sites stand in place, for a method would take a number the default
// emission's methods have (test/portable-lists.ts).
let RECORDING_GO = false;
// (Calls, which Go evaluates in order. The test is about 48 instructions an element of a valid HTML document, 0.4% of opening it.)
const memoRecGo = (site: number, cond: string) => `(p.${goLib('cfmTry')}(${site}) && p.cfmEnd(${site}, p.cfmAt(), ${SLASH_LC_GO ? 'p.cfmKm()' : '0'}, p.cfmGot(), ${cond}))`;
// A commit point's arm (PrattLowering.nudCut), first at its key (so its list is empty: `sb` is its
// start): the cut flag cleared, the arm run, the flag read and the one found put back. Set: matched,
// `ret` returns its node (commitSeq's hand-over); failed, the NUD fails (`fail`). Clear: candGo's frame.
// (with the trail: the committed arm that matched is settled and kept: won(true, ..))
const cutCandGo = (recv: string, c: Cand, win: string, lost: string, ret: string, fail: string) =>
  `{ ${lmGo(c.slash)}pc := p.cutHit; p.cutHit = false; ${memoOpenGo(recv, c.site, c.cond, c.slash)}ok := ${memoCondGo(recv, c.site, c.cond, 'save', 'cfmEndCut', c.slash)}; h := p.cutHit; p.cutHit = pc
\t\tif h { if ok { ${c.slash ? `p.${goLib('won')}(true, bestPos, lm); ` : ''}${ret} }; ${PLACE ? 'if bestPos > p.far { p.far = bestPos }; ' : ''}${wentGo(c.went, 'save')}${endSlGo(c.slash)}; ${lost}; ${fail} }
\t\tif ok && ${beatsGo(c)} { ${win}${wonBackGo('save', c.went)} } else { ${lostSlGo(lost, c.slash)}${lostBackGo('save', c.went)} }`;

// The Go spelling of an rd rule's shell (parser-ir.ts, ruleShell), common to its three forms.
// PREDICTIVE arms are joined on one line: Go's semicolon insertion after a line-final `}` would
// break `}` / `else if` across lines.
const goRuleBase = {
  ind: '\t',
  noTokens: 'len(p.toks) == 0',
  ifThen: (test: string, then: string) => `if ${test} ${then}`,
  armJoin: ' ',
  guard: (g: Guard, keyed: boolean, stmt: string) => { const c = guardCond(g, '_ft', keyed); return ifGo(c, stmt); },
  dispatch: dispatchGoL('_ft'),
  guardConds: (g: Guard) => guardCond(g, '_ft', false),
  commitSw: commitSwGo('_ft'),
};

// ── The recognize form (ParserIR.forms) ──
// A step that advances and reports whether it matched, building nothing, printed for one of the
// two engines (the native one, `engine`, or the builder one, `parserW`): each has its own cursor
// helpers, so each has its own recognizers, and the names below are those of both.
type GoEngine = {
  recv: string; w: '' | 'W';                       // w: the suffix of a building engine's rule methods and its step form (goSteps)
  peek: string; ahead: string; matchComp: string;
  bpFound: (name: string, bp: number | string) => string;   // a Pratt rule parsed at bp, its node dropped
  template: (hole: string) => string;              // an interpolated template matched, its node dropped
  parsed: (name: string) => string;                // a Pratt rule parsed, its node dropped
  mark: string; reset: string;                     // undo everything (a lookahead that builds: Forms.lookBuilds)
};
// ── The two building engines, as one printer per rule kind spells them ──
// The direct engine (`engine`) builds into its own arena: a node is an int32 id, -1 when nothing
// matched. The builder engine (`parserW`) builds through the Builder interface: a node is a
// `spanned` handle and whether it matched (why both exist: emitBuilderAddonGo). The rd and Pratt
// rule printers (rdRuleGo, prattRuleGo), the template matchers, the shared steps and the step
// frames are each ONE printer given one of these records; a field is how that engine spells one
// thing (`q`: spellings the two came to differ in that are no fact of the engine, below).
type GoBuild = GoEngine & {
  ty: 'int32' | '(spanned, bool)';               // a node-valued method's result type
  none: string;                                  // ... its result when nothing matched
  ok: (n: string) => string;                     // ... its result for the node n
  res: (v: string, ok: string) => string;        // the names a node-valued call's result is declared as
  hit: (v: string, ok: string) => string;        // ... whether it matched
  miss: (v: string, ok: string) => string;       // ... whether it did not
  push: (v: string) => string;                   // a matched call's node appended to the child list (the one way a node becomes a child)
  off: (v: string) => string;                    // a node's start offset (int)
  tokStart: (v: string) => string;               // a node's first token (int)
  fin: (rid: number, sb: string, off: string, tokStart: string) => string;   // the node over the child list from sb
  spans: boolean;                                // whether a leaf is given its span (the builder's Leaf)
  leaf: (tt: string | number, tok: string, end?: string) => string;   // the token tok at the position, a leaf of type tt
  kidTt: string;                                 // the leaf type of the token t, its kind
  ckpt: string;                                  // the arena's (the builder's) checkpoint into nb, kb
  ckptMove: string;                              // ... moved past what was just built (a best node that stays)
  drop: (rows?: boolean) => string;              // the child list and the arena back to sb, nb, kb (rows: and the row table to tn)
  undo: (rows: boolean) => GoUndo;               // a committed candidate's checkpoint and undo (commitBodyGo)
  resetTo: () => string;                         // everything back to a mark given as q, sb, nb, kb (the re-bind's, the re-parse's)
  lib: (name: string) => string;                 // a runtime method both engines print under one name (nudNone, nudOk, nudOkF)
  best: string;                                  // a longest match's best node and whether there is one, declared
  found: string;                                 // ... a node recorded as found (before the best position)
  bestRet: string;                               // ... returned
  leftLeaf: (words: string) => string;           // the left operand's head leaf is none of words (PrattLowering.led.notLeftLeaf)
  rows: boolean;                                 // whether its recording forms keep the row table's length in their frames
  entry: (steps: (f: GoForm) => StepLowering) => StepLowering;   // the entry rule's recording form's steps (an entry group)
  tables: boolean;                               // whether it prints a Pratt rule's operator tables (package-level: printed once)
  q: {
    // Spellings in which the two engines' printers came to differ though the engine does not (the
    // same value or statement written two ways). Kept so that this one printer's output is
    // byte-identical to the two it replaced; owed: one spelling each, its own landing measured by the
    // profile (offAt is a call with a bounds test, not a layout change).
    leadOff: string;                             // the start of a node whose first child is the leaf at save (a prefix operator, a template)
    tplNode: string;                             // the name of a template matcher's node in a Pratt rule
    postTpl: (hit: string, v: string, then: string) => string;   // a postfix template: the left operand and the template's node pushed
    nudCloseNote: string;                        // a line of comment before a NUD's close
    tplOpen: string;                             // a template matcher's opening (the start, the child list, the checkpoint)
  };
};
const ENGINE_GO: GoBuild = {
  recv: 'engine', w: '', peek: 'peek', ahead: 'ahead', matchComp: 'matchComp',
  bpFound: (n, bp) => `(p.bp_${n}(${bp}) >= 0)`, parsed: (n) => `p.parse${n}() >= 0`,
  template: (h) => `(p.matchTemplate_${h}() >= 0)`,
  mark: ckptGo, get reset() { return undoGo(); },
  ty: 'int32', none: '-1', ok: (n) => n,
  res: (v) => v, hit: (v) => `${v} >= 0`, miss: (v) => `${v} < 0`,
  push: (v) => `p.scratch = append(p.scratch, ${v})`,
  off: () => '', tokStart: (v) => `int(p.nodes[${v}].TokStart)`,
  // (no offset: a node without a child takes its first token's, engine.finish)
  fin: (rid, sb, _off, ts) => `p.finish(${rid}, ${sb}, ${ts})`,
  spans: false, leaf: (tt) => `p.${goLib('pushLeaf')}(${tt}, uint32(p.pos))`, kidTt: 'uint8(t.Kid)',
  ckpt: 'nb := len(p.nodes); kb := len(p.kids)', get ckptMove() { return SLASH_LC_GO ? `nb, kb = p.${goLib('arenaE')}()` : 'nb = len(p.nodes); kb = len(p.kids)'; },   // (one method with slash forms, as lostGo)
  drop: (rows = false) => lostGo(rows), undo: (rows) => (rows ? UNDO_GO_S : UNDO_GO),
  resetTo: () => `p.${goLib('reset')}(mark{q, sb, nb, kb})`,
  lib: (n) => goLib(n),
  best: 'best := int32(-1)', found: '', bestRet: 'best',
  leftLeaf: (ws) => `!${goLib('_inW')}(${ws}, p.${goLib('headLeafText')}(left))`,
  // (with nested sites the iteration's own calls are the recording forms: its rows hold theirs)
  rows: true, entry: (s) => (FLAT_SITES ? entrySteps(s(''), 'siteIter') : entrySteps(s('S'), 'site', true)),
  tables: true,
  q: {
    leadOff: 'int(t.Off)', tplNode: 'node',
    postTpl: (hit, v, then) => `\t\t\tif ${hit} { sb := len(p.scratch); p.scratch = append(p.scratch, left, ${v}); ${then} }`,
    nudCloseNote: '\t// A sub-parse may leave p.capped set: only a capped arm that won makes THIS node capped.\n',
    tplOpen: 'sb := len(p.scratch); nb := len(p.nodes); kb := len(p.kids); save := p.pos',
  },
};
const ENGINE_GO_W: GoBuild = {
  recv: 'parserW', w: 'W', peek: 'peek', ahead: 'ahead', matchComp: 'matchComp',
  bpFound: (n, bp) => `${goLib('parsedW')}(p.bpW_${n}(${bp}))`, parsed: (n) => `${goLib('parsedW')}(p.parse${n}W())`,
  template: (h) => `${goLib('parsedW')}(p.matchTemplateW_${h}())`,
  mark: `${ckptGoW('parserW')};`, get reset() { return undoGoW('parserW'); },
  ty: '(spanned, bool)', none: 'spanned{}, false', ok: (n) => `${n}, true`,
  res: (v, ok) => `${v}, ${ok}`, hit: (_v, ok) => ok, miss: (_v, ok) => `!${ok}`,
  push: (v) => `if ${v}.present { p.scratch = append(p.scratch, ${v}.h) }`,
  off: (v) => `int(${v}.off)`, tokStart: (v) => `int(${v}.tokStart)`,
  fin: (rid, sb, off, ts) => `p.finishW(${rid}, ${sb}, ${off}, ${ts})`,
  spans: true, leaf: (tt, tok, end) => `p.${goLib('pushLeafW')}(${tt}, uint32(p.pos), ${tok}.Off, ${end ?? `${tok}.End`})`, kidTt: 'uint16(t.Kid)',
  ckpt: 'nb, kb := p.b.Checkpoint()', ckptMove: 'nb, kb = p.b.Checkpoint()',
  drop: () => dropGoW(), undo: () => undoGoWc('parserW'),
  resetTo: () => `p.back(q); ${dropGoW()}`,
  lib: (n) => goLibAs(`${n}W`, n),
  best: 'var best spanned; found := false', found: 'found = true; ', bestRet: 'best, found',
  leftLeaf: (ws) => `!p.${goLib('nllBlockedW')}(${ws}, left)`,
  // The builder engine records an entry group's rows only (docs/REGIONS.md, Owed): its frames keep no
  // table length, and the entry rule's iteration calls its callees in their plain form.
  rows: false, entry: (s) => entrySteps(s('W'), 'siteIterW'),
  tables: false,
  q: {
    leadOff: 'p.offAt(save)', tplNode: 'n',
    postTpl: (hit, v, then) => `\t\t\tif ${hit} {\n\t\t\t\tsb := len(p.scratch)\n\t\t\t\t${ENGINE_GO_W.push('left')}\n\t\t\t\t${ENGINE_GO_W.push(v)}\n\t\t\t\t${then}\n\t\t\t}`,
    nudCloseNote: '',
    tplOpen: 'save := p.pos; sb := len(p.scratch); nb, kb := p.b.Checkpoint()',
  },
};
// A building engine's record by its receiver type.
const goBuildOf = (recv: string): GoBuild => (recv === ENGINE_GO.recv ? ENGINE_GO : recv === ENGINE_GO_W.recv ? ENGINE_GO_W : (() => { throw new Error(`goTarget: no building engine ${recv}`); })());
// The cursor's recognizers (Forms.cursorOnly) run no building form, so nothing here is called.
const CURSOR_GO: GoEngine = {
  recv: 'cursor', w: '', peek: 'peek', ahead: 'ahead', matchComp: 'matchComp',
  bpFound: () => { throw new Error('goTarget: a cursor recognizer runs no Pratt rule'); },
  parsed: () => { throw new Error('goTarget: a cursor recognizer runs no Pratt rule'); },
  template: () => { throw new Error('goTarget: a cursor recognizer matches no interpolated template'); },
  mark: '', reset: '',
};
const branchGoR = (cond: string, went = false) => `{ sp := p.pos; if ${cond} { return true }; ${wentGo(went, 'sp')}p.back(sp) }`;
// The step walk's Go spelling (parser-ir.ts, StepLowering) for one engine: the native engine
// building ('', receiver `engine`), the builder engine building ('W', receiver `recv`), or either
// one recognizing ('R', ParserIR.forms; e: whose recognizers). Go: a body or a step's statements
// are a func literal called in place. 'S': the native engine's recording form (SITES above): the
// native building form but for the calls of rules and shared steps that have a recording form, the
// site calls, and the table's length in the frames that undo.
type GoForm = '' | 'W' | 'R' | 'S';
// The forms with L frames (a leaves-only body's mark: the position and the scratch list): the building ones. The
// recognize form keeps no list, so its marked frames already undo the position alone.
const leafFramesGo = (f: GoForm): boolean => f !== 'R';
const MARK_GO: Record<MarkForm, string> = { none: 'C', leaves: 'L', full: '' };
// The low bits of a form (FORM_LOW), in a grammar with target contexts; the form itself otherwise.
const lowGo = (ir: { assignTargets?: AssignTargetsIR }, f: string): string => (ir.assignTargets ? `(${f} & 3)` : f);
// Declared target contexts' runtime on an engine type (as target-ts.ts targetRuntimeTs): the open
// container's accumulator `acc` (an enclosing one's is in its arm's frame: accRun), `accF` the form of the container
// arm that just matched; `nudOkF` a committed NUD arm with a form of its own.
const targetFieldsGo = (ir: ParserIR): string => (ir.assignTargets ? `\n\tacc, accF uint8${ir.assignTargets.demand ? '\n\trpAt1, rpN, rpOver int // the demand re-parse in progress (its start + 1; 0: none), the re-parses, those above the bound (src/ir/reparse-family.ts)' : ''}` : '');
function targetRuntimeGo(ir: ParserIR, recv: string, node: string): string {
  const t = ir.assignTargets;
  const ret = node === 'int32' ? 'n' : 'n, true';
  const w = recv === 'engine' ? '' : 'W';
  const nudOkF = goLibFn(`nudOkF${w}`, `func (p *${recv}) nudOkF(n ${node}, form uint8, tail, capped bool) (${node === 'int32' ? 'int32' : 'spanned, bool'}) { p.form = form; p.tail = tail; p.capped = capped; return ${ret} }`);
  // Without contexts a committed prefix-shaped NUD arm (FORM_UNARY, nudLowForm) is the one with a form of its own.
  if (!t) return hasUnaryNud(ir) && nudOkF ? `\n${nudOkF}` : '';
  return `
func (p *${recv}) accSwap(init uint8) uint8 { prev := p.acc; p.acc = init; return prev }
func (p *${recv}) accEnd(prev uint8, ok bool, low, last uint8) bool {
\tif ok { q := p.acc & ${t.passes}; p.accF = q | low | ((q << 1) & last) }
\tp.acc = prev
\treturn ok
}
func (p *${recv}) accK(m uint8) bool { p.acc = (p.acc &^ ((p.acc >> 1) & ${t.passes}) & (p.form | ^m) & ${t.passes}) | (p.form & (m << 1)); return true }
${goLibFn(`accS${w}`, `func (p *${recv}) accS() bool { p.acc &^= (p.acc >> 1) & ${t.passes}; return true }
`)}${nudOkF}`;
}
// The library helpers a grammar's plan may not call (the step combinators and their recognize /
// builder twins, the shared steps, the leaf pushes, the head-leaf words test, the alignment-meta
// accessors) are printed by need: the emission point that spells a call records the helper
// (goLib) and the library prints only those recorded (goNeed), so everything that may record is
// printed before the library is (emitParser, emitParserMethodsW); a helper records what it calls
// (GO_LIB_DEPS). The same mechanism as target-rust.ts rsLib / rsNeed, owed a merge: which
// library forms a plan calls is target-neutral (owed in src/ir: one record both printers read).
let goLibUses = new Set<string>();
const GO_LIB_DEPS: Record<string, string[]> = {
  sepByR: ['matchLitR'], sepByCR: ['matchLitR'], altLitR: ['matchLitR'], nllBlockedW: ['headLeafTextW'],
  follow: ['closeAt', 'followIn'], followIn: ['inTokenSet'], closeAt: ['bmAt', 'bmScan'], closesBefore: ['bmAt', 'bmScan'], bmScan: ['bmAt', 'bmPut', 'bmNoneOk', 'bmNoneSet'], starInR: ['ahead'], starInCR: ['ahead'], ctxWord: ['inCtxWords'], ahead: ['inTokenSet'], secondIn: ['inTokenSet'], nthIn: ['inTokenSet'], matchComp: ['gtOp'],
  untake: ['unread'], star: ['reset'], starIn: ['ahead', 'reset'], starInL: ['ahead'], starInC: ['ahead'], opt: ['reset'],
  sepBy: ['reset', 'matchLit'], sepByL: ['matchLit'], sepByC: ['matchLit'], altLit: ['matchLit'],
  starInW: ['ahead'], starInLW: ['ahead'], starInCW: ['ahead'],
  sepByW: ['litW', 'litTt'], sepByLW: ['litW', 'litTt'], sepByCW: ['litW', 'litTt'], altLitW: ['litW', 'litTt'],
};
const goLib = (name: string): string => { if (!goLibUses.has(name)) { goLibUses.add(name); for (const d of GO_LIB_DEPS[name] ?? []) goLib(d); } return name; };
const goNeed = (name: string): boolean => goLibUses.has(name);
// The bracket checks ask the slash tokens (cursor.algo.ts slashIn): a grammar with slash forms whose plan calls one.
const slashSkipsGo = (ir: ParserIR): boolean => hasSlashSkips(ir) && (goNeed('follow') || goNeed('closesBefore'));
// A helper both engines print under one Go name (`name`), recorded per engine (`key`: the builder's ends in W).
const goLibAs = (key: string, name: string): string => (goLib(key), name);
// A helper's text when the plan calls it.
const goLibFn = (name: string, text: string): string => (goNeed(name) ? text : '');
function goSteps(ids: LexIdPlan, f0: GoForm, recv: string, e: GoEngine, ar?: ArenaIdPlan, lvOut = false): StepLowering {
  const lvl = (call: string, to: CallTo): string => {
    const key = rec ? null : keyGo(recv, e, to), k = key === null ? null : `${key + Number(to.bp)}`;
    return lvOut ? lvOutGo(recv, 'bool', () => call, undefined, k) : levelGo(call, k);
  };
  const rec = f0 === 'S', f: '' | 'W' | 'R' = rec ? '' : f0;
  // A literal's leaf type (litTt, decided here): a word is a $keyword leaf, anything else $punct.
  const litTt = (lid: number) => (lid >= ids.kwLid ? ttIdOf(ar!, '$keyword') : ttIdOf(ar!, '$punct'));
  const fn = (cond: string) => `func() bool { return ${cond} }`;
  // A full-mark body in recording form: the combinator undoes the arena to its mark when the body
  // fails; the body itself puts the table's length back (the combinators are the plain form's).
  const fnM = (cond: string, mk: MarkForm) => (rec && mk === 'full' ? `func() bool { tm := p.tn; if ${cond} { return true }; p.tn = tm; return false }` : fn(cond));
  // Inside a body (a closure: star / opt / sep / an ordered choice) a level counts out of line
  // (lvOutGo), so the closure keeps its size under Go's inline budget and a site is one call.
  let inner: StepLowering | undefined;
  const L: StepLowering = {
    inner: () => (lvOut ? L : (inner ??= goSteps(ids, f0, recv, e, ar, true))),
    ids, form: { own: 'p.form', high: '(p.form &^ 3)', acc: 'p.accF' }, builds: f !== 'R', ...(rec ? { records: SITE_FORMS } : {}),
    shared: (id, r) => `p.${f === 'R' ? `sub${id}R` : goLib(`sub${id}${r ? 'S' : f}`)}()`,
    lit: (lid) => (f === 'W' ? `p.${goLib('litW')}(${lid}) && p.takeW(${litTt(lid)})` : `p.${goLib(`matchLit${f}`)}(${lid})`),
    comp: (lid) => `p.${goLib(e.matchComp)}(${lid})`,
    tok: (kid) => (f === 'W' ? `p.${goLib('tokW')}(${kid}) && p.takeW(${kid})` : `p.${goLib(`matchTok${f}`)}(${kid})`),
    template: (hole) => (f === 'R' ? e.template(hole) : f === 'W' ? `p.${goLib('callRuleW')}(p.matchTemplateW_${hole}())` : `p.${goLib('callRule')}(p.matchTemplate_${hole}())`),
    level: lvl,
    ...(KEPT_GO && !rec ? { went: KEPT_GO.counted.list } : {}),
    ...(f !== 'R' && (!rec || REC_MEMO_GO) ? { fmemo: (id: number, cond: string) => (rec ? memoRecGo(id, cond) : memoFnGo(recv, id, cond)) } : {}),
    rule: (name, r) => (r && SITE_PRATT_GO.has(name) ? onEditGo(`p.${goLib('callRule')}(p.parse${name}())`, `p.${goLib('callRule')}(p.sparse${name}())`) : f === 'R' ? `p.rec${name}()` : f === 'W' ? `p.${goLib('callRuleW')}(p.parse${name}W())` : `p.${goLib('callRule')}(p.${r ? 's' : ''}parse${name}())`),
    // A reuse site (the direct engine's recording form): the rule's site function (siteFnsGo).
    ...(rec ? { site: (name: string, rid: number, run?: boolean) => `p.site(func() bool { return p.${goLib('callRule')}(p.sparse${name}()) }, ${rid}, ${run === true})` } : {}),
    // Recognized, a Pratt rule runs its building form and its node is dropped (ParserIR.forms).
    ruleBp: (name, bp) => (f === 'R' ? e.bpFound(name, bp) : f === 'W' ? `p.${goLib('callRuleW')}(p.bpW_${name}(${bp}))` : rec && SITE_FORMS.rules.has(name) ? onEditGo(`p.${goLib('callRule')}(p.bp_${name}(${bp}))`, `p.${goLib('callRule')}(p.sbp_${name}(${bp}))`) : `p.${goLib('callRule')}(p.bp_${name}(${bp}))`),
    // Declared target contexts (assign-targets.ts). A container arm's steps run in a fresh
    // accumulator: accSwap's result, the enclosing one, is accEnd's argument (Go evaluates the calls
    // of an expression left to right), so it is kept in the frame, not on a stack.
    acc: (call, mask) => `(${call} && p.accK(${mask}))`,
    accSep: () => `p.${goLibAs(`accS${f}`, 'accS')}()`,
    // A demand twin's Pratt child (DemandIR): the position is read first (Go runs the calls of an
    // expression left to right).
    dfix: (call) => `p.dfix(p.rpPos(), ${call})`,
    moved: (cond) => `func() bool { q := p.pos; return (${cond}) && p.pos > q }()`,
    some: (cond, more) => `func() bool { q := p.pos; return (${cond}) && (p.pos == q || ${more}) }()`,
    assignTarget: (mask, since) => (PLACE ? `((p.form & ${mask}) != 0 || p.${goLib('untake')}(${since}))` : `(p.form & ${mask}) != 0`),
    accRun: (cond, af) => `p.accEnd(p.accSwap(${af.init}), ${cond}, ${af.low}, ${af.last})`,
    // A clean body (Step.clean) is attempted without a mark (starC / optC / sepByC). A body that
    // fails with leaves only (MarkForm 'leaves') takes the L forms: the position and the scratch
    // list, no arena or builder checkpoint.
    star: (body, g, mk) => `p.${goLib(`star${g === null ? '' : 'In'}${MARK_GO[mk]}${f}`)}(${g === null ? '' : `${g}, `}${fnM(body, mk)})`,
    opt: (body, mk) => `p.${goLib(`opt${MARK_GO[mk]}${f}`)}(${fnM(body, mk)})`,
    sep: (elem, delim, mk) => `p.${goLib(`sepBy${MARK_GO[mk]}${f}`)}(${fnM(elem, mk)}, ${delim})`,
    altlit: (lids) => `p.${goLib(`altLit${f}`)}([]uint16{${lids.join(', ')}})`,
    look: (id) => `p.look${id}()`,   // recognize form (lookFnsR)
    ahead: (set, is) => `p.${goLib(e.ahead)}(${set}, ${is})`,
    second: (set) => `p.${goLib('secondIn')}(${set})`,
    ctxWord: () => `p.${goLib('ctxWord')}()`,
    sameLine: (flag) => (flag === undefined ? `!p.${e.peek}().Nl` : `p.${e.peek}().Fl&${flag} == 0`),
    adjacent: () => `p.${goLib('adjacent')}()`,
    follow: (open, close, set) => `p.${goLib('follow')}(${open}, ${close}, ${set})`,
    retag: (sig, open) => `p.retag(${sig}, ${open})`,
    recode: (text, open, close) => `p.recode(${text}, ${open}, ${close})`,
    passed: () => 'p.cfmPassed()',
    cutAt: (x) => `p.${goLib('cutAt')}(${x})`,
    when: (mask, val) => `(p.ctx&${mask} == ${val})`,
    goalWhen: (mask, val) => `(p.gw&${mask} == ${val})`,
    inPlace: (_kind, stmts) => `func() bool { ${stmts} }()`,
    ret: (cond) => `return ${cond}`,
    // A `ctx` step's body is a boolean expression: no return path leaves between the two assignments.
    ctx: (keep, set, cond) => `_c := p.ctx; p.ctx = ${ctxWord(keep, set, '_c')}; _r := (${cond}); p.ctx = _c; return _r`,
    // A markup container (parser-ir.ts MkOp): the element-name register, saved and put back as ctx is.
    mk: (cond) => `_m := p.mk; _r := (${cond}); p.mk = _m; return _r`,
    mkTest: (op) => { const n = `mk${op[0]!.toUpperCase()}${op.slice(1)}`; return `p.${goLibAs(`${n}@${recv}`, n)}()`; },
    // A branch that fails clean (Step.clean) has nothing to undo: no frame.
    branch: (cond, clean, went) => (clean ? `{ if ${cond} { return true } }` : f === 'R' ? branchGoR(cond, went) : f === 'W' ? branchGoW(cond, recv, went) : rec ? branchGoS(cond) : branchGo(cond, went)),
    tokenIs: (by, id, choice) => `${choice ? '_ft' : 't'}.${by === 'lid' ? 'Lid' : 'Kid'} == ${id}`,
    peekChoice: `_ft := p.${e.peek}(); `,
    guarded: (test, branch) => `if ${test} ${branch}`,
    choice: (tries, total) => `${tries.join('; ')}${total ? '' : '; return false'}`,
    // A shared prefix's suffixes (parser-ir.ts AltShare): the best's children stay at c; a branch
    // that beats it is moved down over them, one that does not is undone to its mark.
    longest: (branches, went) => {
      const win = 'won = true; e = p.pos';
      // Recording (the direct engine): the winner's rows move down over the rows of the suffix it
      // beat, as its children do (by rows, not by slots: the test is the table's own lengths).
      const rows = rec ? `p.${goLib('rowsDown')}(ct, tm); ` : '';
      const tries = branches.map((b, i) => (f === 'R'
        ? `if ${b} && (!won || p.pos > e) { ${win}${PLACE ? `; ${wentGo(went[i]!, 'p0')}p.${goLib('unread')}(p0) } else { ${wentGo(went[i]!, 'p0')}p.back(p0) }` : ` }; ${wentGo(went[i]!, 'p0')}p.back(p0)`}`
        : `{ ${f === 'W' ? `${ckptGoW(recv)};` : ckptGo}${rec ? ' tm := p.tn;' : ''} if ${b} && (!won || p.pos > e) { if m.sb != c { p.scratch = append(p.scratch[:c], p.scratch[m.sb:]...) }; ${rows}${win}${wonBackGo('p0', went[i]!)} } else { ${PLACE ? wentGo(went[i]!, 'p0') : ''}${f === 'W' ? undoGoW(recv) : undoGo()}${rec ? '; p.tn = tm' : ''}${lostBackGo('p0', !PLACE && went[i]!)} }`));
      return `p0 := p.pos;${f === 'R' ? '' : ` c := len(p.scratch);${rec ? ' ct := p.tn;' : ''}`} won := false; e := p0; ${tries.join('; ')}; if !won { return false }; p.pos = e; return true`;
    },
    // Same-line `} else if`: newlines break Go ASI.
    predictive: (arms) => `t := p.${e.peek}(); ${arms.map((a) => `if ${a.test} ${a.branch}`).join(' else ')}; return false`,
  };
  return L;
}
const stepCondR = (s: Step, ids: LexIdPlan, e: GoEngine): string => walkExpr(s, goSteps(ids, 'R', e.recv, e));
// ParserIR.lookaheads, one method each, in recognize form: whether the body matches here. It
// undoes the position, and the scratch list and the arena / builder too when its body runs a
// Pratt rule's building form (Forms.lookBuilds).
function lookFnsR(ir: ParserIR, ids: LexIdPlan, e: GoEngine, onCursor: boolean): string {
  return ir.lookaheads.map((body, id) => {
    if (ir.forms.cursorOnly.looks[id] !== onCursor) return '';
    const builds = ir.forms.lookBuilds[id]!;
    // (with the place, as the TS target's: a lookahead's tokens nobody took, but where it says what is wanted and refuses)
    const flat = !PLACE || looksFlat(body), held = !flat && keepsReach(ir), wants = PLACE && looksWanted(ir, id) && !looksOne(body), undo = `${wentGo(KEPT_GO?.counted.list(body) ?? false, builds ? 'm.pos' : 'sp')}${builds ? e.reset : PLACE ? `p.${goLib('unread')}(sp)` : 'p.back(sp)'}`;
    return `func (p *${e.recv}) look${id}() bool { ${builds ? e.mark : 'sp := p.pos;'}${flat ? '' : ' f := p.far;'}${held ? ' p.looking++;' : ''} r := ${allOf(body.map((x) => stepCondR(x, ids, e)))}; ${held ? 'p.looking--; ' : ''}${wants ? `if !r { ${builds ? e.reset : 'p.back(sp)'}; return r }; ` : ''}${undo}${flat ? '' : '; p.far = f'}; return r }\n`;
  }).join('');
}
function sharedFnsR(ir: ParserIR, ids: LexIdPlan, e: GoEngine, onCursor: boolean): string {
  return ir.shared.map((s, id) => (ir.forms.recognizeShared[id] && ir.forms.cursorOnly.shared[id] === onCursor ? `func (p *${e.recv}) sub${id}R() bool { ${walkStmts(s, goSteps(ids, 'R', e.recv, e))} }\n` : '')).join('');
}
// A rule in recognize form: whether it matches here, advancing past it. An rd rule has rdRuleGo's
// control flow building nothing: its longest match compares end positions only (a tie only
// chooses which node, and none is built). A Pratt rule runs its building form and drops the node.
function ruleR(r: RdRule | PrattRule, ids: LexIdPlan, e: GoEngine, ir: ParserIR): string {
  if (r.kind === 'pratt') return `func (p *${e.recv}) rec${r.name}() bool { return ${e.parsed(r.name)} }`;
  const k = ir.memo?.findIndex((x) => x === r.name) ?? -1;
  // A kept rule (ParserIR.memo): its recognizer reads and keeps its end through the cursor's memo.
  const kept = k < 0 ? '' : `func (p *${e.recv}) rec${r.name}() bool {
\tat := p.memoAt(${k})
\tif at < 0 { return p.rec${r.name}Run() }
\tif h := p.pickHit(at); h >= 0 { return h > 0 }
\tml, b := p.maxLook, p.pickLend()
\tp.maxLook = 0
\tok := p.rec${r.name}Run()
\tp.pickKeep(at, ok, ml, b)
\treturn ok
}
`;
  return kept + ruleShell(r, ir, ids, {
    ...goRuleBase,
    steps: goSteps(ids, 'R', e.recv, e),
    fn: (lines) => `func (p *${e.recv}) rec${r.name}${k < 0 ? '' : 'Run'}() bool {\n${lines.join('\n')}\n}`,
    pick: null,
    accept: () => '{ return true }',
    open: () => '\tsave := p.pos',
    peekOrFail: `\tt := p.${e.peek}()`,
    fail: (_clean, went) => `\t${wentGo(went, 'save')}p.back(save)\n\treturn false`,
    openBest: () => '\tsave := p.pos; bestPos := save',
    peekOpt: `\t_ft := p.${e.peek}()`,
    cand: ({ cond, went }) => `{ if ${cond} && p.pos > bestPos { bestPos = p.pos${PLACE ? `; ${wentGo(went, 'save')}p.${goLib('unread')}(save) } else { ${wentGo(went, 'save')}p.back(save) }` : ` }; ${wentGo(went, 'save')}p.back(save)`} }`,
    closeBest: () => '\tp.pos = bestPos\n\treturn bestPos > save',
    commitPeek: `\t_ft := p.${e.peek}()`,
    committed: (conds, body) => commitGo(conds, body, 'return false'),
    commit: ({ cond, undo, nullable, went }) => `{ ${undo ? 'save := p.pos; ' : ''}if ${cond}${nullable ? ' && p.pos > save' : ''} { return true };${undo ? ` ${wentGo(went, 'save')}p.back(save)` : ''} }`,
    commitFail: '{ return false }',
  });
}
// ── The step frames: the run-time functions of star / opt / sep and altLit (goSteps), per form ──
// One printer, for the direct engine's frames (`engine`: star, opt, ...), the builder engine's
// (`parserW`: starW, ...) and the recognize form's (the cursor's: starR, ...). A frame whose body may
// fail with more than leaves undoes it to the form's mark (take / undo); an L frame (Step.leaves, in a
// building form: leafFramesGo) keeps the position and the child list only; a C frame (Step.clean)
// keeps nothing. Printed by need (goLibFn), each name recorded where a step is spelled.
type GoFrames = {
  recv: string; f: '' | 'W' | 'R';
  take: (n: string) => string;          // the form's mark, in locals suffixed n
  undo: (n: string) => string;          // ... everything back to it
  lit: (lid: string) => string;         // the literal lid matched, its leaf kept (building)
  q: {
    // Spellings the forms' frames came to differ in with no reason of the form's (as GoBuild.q), kept
    // so that the output is byte-identical; owed: one spelling, a layout-only landing.
    markLines: boolean;                 // the marked frames' statements one per line
    leavesNote: string;                 // the comment over the L frames
    delimParam: string;                 // the delimiter's parameter name in sepBy and sepByL
    trailNote: string;                  // a comment after sepBy's last undo
  };
};
const FRAMES_GO: GoFrames = {
  recv: 'engine', f: '', take: (n) => `m${n} := p.mark()`, undo: (n) => `p.reset(m${n})`, lit: (l) => `p.matchLit(${l})`,
  q: {
    markLines: false, delimParam: 'delimLid', trailNote: ' // trailing delim OK — keep delim',
    leavesNote: `// A body that fails with leaves only (Step.leaves) changes nothing but the position and the
// scratch list when it fails: its mark is those two, not the arena's lengths. Out of line
// (go:noinline) as the clean forms are: small enough to inline, they grew the frames of the large
// rule functions (jsx-corpus.jsx, direct engine: +7.1% instructions inlined).
`,
  },
};
const FRAMES_GO_W: GoFrames = {
  recv: 'parserW', f: 'W',
  take: (n) => `sp${n} := p.pos; sb${n} := len(p.scratch); nb${n}, kb${n} := p.b.Checkpoint()`, undo: (n) => `p.back(sp${n}); p.drop(sb${n}, nb${n}, kb${n})`,
  lit: (l) => `p.litW(${l}) && p.takeW(litTt(${l}))`,
  q: {
    markLines: true, delimParam: 'delim', trailNote: '',
    leavesNote: `// A body that fails with leaves only (Step.leaves) changes nothing but the position and the
// scratch list when it fails: its mark is those two, no builder checkpoint. Out of line, as the
// direct engine's are (go:noinline).
`,
  },
};
const framesGoR = (recv: string): GoFrames => ({
  recv, f: 'R', take: (n) => `sp${n} := p.pos`, undo: (n) => `p.back(sp${n})`, lit: (l) => `p.matchLitR(${l})`,
  q: { markLines: false, delimParam: 'delimLid', trailNote: '', leavesNote: '' },
});
function stepFramesGo(F: GoFrames): string {
  const fn = (name: string, sig: string, body: string, noinline = false) => goLibFn(`${name}${F.f}`, `${noinline ? '//go:noinline\n' : ''}func (p *${F.recv}) ${name}${F.f}(${sig}) bool ${body}\n`);
  const not = (x: string) => (x.includes(' && ') ? `!(${x})` : `!${x}`);
  // A marked frame's loop body: the mark, then the attempt undone when it fails.
  const undo = (n: string) => `${wentGo(true, F.f === '' ? `m${n}.pos` : `sp${n}`)}${F.undo(n)}`;
  const marked = (attempt: string) => (F.q.markLines ? `{\n\t\t${F.take('')}\n\t\tif !${attempt}() { ${undo('')}; break }\n\t}` : `{ ${F.take('')}; if !${attempt}() { ${undo('')}; break } }`);
  const dl = F.q.delimParam;
  return `${fn('star', 'once func() bool', `{
\tfor ${marked('once')}
\treturn true
}`)}${fn('starIn', 'k int, once func() bool', `{
\tfor p.ahead(k, true) ${marked('once')}
\treturn true
}`)}${leafFramesGo(F.f) ? `${F.q.leavesNote}${fn('starL', 'once func() bool', `{
\tfor { sp, sb := p.pos, len(p.scratch); if !once() { p.back(sp); p.scratch = p.scratch[:sb]; break } }
\treturn true
}`, true)}${fn('starInL', 'k int, once func() bool', `{
\tfor p.ahead(k, true) { sp, sb := p.pos, len(p.scratch); if !once() { p.back(sp); p.scratch = p.scratch[:sb]; break } }
\treturn true
}`, true)}${fn('optL', 'body func() bool', `{
\tsp, sb := p.pos, len(p.scratch); if !body() { p.back(sp); p.scratch = p.scratch[:sb] }; return true
}`, true)}${fn('sepByL', `elem func() bool, ${dl} uint16`, `{
\tsp0, sb0 := p.pos, len(p.scratch)
\tif !elem() { p.back(sp0); p.scratch = p.scratch[:sb0]; return true }
\tfor {
\t\tif ${not(F.lit(dl))} { break } // a failed delimiter match changes nothing: no mark before it
\t\tsp2, sb2 := p.pos, len(p.scratch)
\t\tif !elem() { p.back(sp2); p.scratch = p.scratch[:sb2]; break }
\t}
\treturn true
}`, true)}` : ''}// A clean body (Step.clean) leaves no trace when it fails: no mark, nothing to undo. Kept out of
// line (go:noinline), as the marked forms already are by Go's inline budget: inlined, these small
// helpers and their closures grew the frames of the large rule functions, and every call of those
// paid for it on paths that never run the helper (dense-semi: parseStmtW / parseDeclW +7.5
// instructions per call, Go builder Ir +5.3%).
${fn('starC', 'once func() bool', `{
\tfor once() {}
\treturn true
}`, true)}${fn('starInC', 'k int, once func() bool', `{
\tfor p.ahead(k, true) && once() {}
\treturn true
}`, true)}${fn('optC', 'body func() bool', '{ body(); return true }', true)}${fn('sepByC', 'elem func() bool, delim uint16', `{
\tif elem() { for ${F.lit('delim')} && elem() {} }
\treturn true
}`, true)}${fn('opt', 'body func() bool', F.q.markLines ? `{
\t${F.take('')}
\tif !body() { ${undo('')} }
\treturn true
}` : `{
\t${F.take('')}; if !body() { ${undo('')} }; return true
}`)}${fn('sepBy', `elem func() bool, ${dl} uint16`, `{
\t${F.take('0')}
\tif !elem() { ${undo('0')}; return true }
\tfor {
\t\tif ${not(F.lit(dl))} { break } // a failed delimiter match changes nothing: no mark before it
\t\t${F.take('2')}
\t\tif !elem() { ${undo('2')}; break }${F.q.trailNote}
\t}
\treturn true
}`)}${fn('altLit', 'lids []uint16', `{
\tfor _, lid := range lids { if ${F.lit('lid')} { return true } }
\treturn false
}`)}`;
}
// The recognize forms of the cursor helpers (the same tokens examined, nothing built).
const recognizeHelpersGo = (recv: string) => `${emitCursorFamily(goLoweringFor('p', recv), (f) => (f === 'matchLitR' || f === 'matchTokR') && goNeed(f), false, true)}
${stepFramesGo(framesGoR(recv))}`;

/** Emit kid/lid lookup tables into generated lexer source. */
// The token constructor and the text-to-literal-id functions are called by some lexers and not by
// others (an indentation lexer builds its tokens elsewhere; a Doc keeps its tokens and looks no id
// up): the ones a module calls nowhere are not printed, to a fixpoint (lidOf is the only caller of
// lidOfPunct in some modules).
const GO_OPTIONAL_FNS = ['mkTok', 'lidOf', 'lidOfWord', 'lidOfKw', 'lidOfPunct', 'lidKeyIsLiteral'];
function goDropUncalled(src: string): string {
  for (let changed = true; changed;) {
    changed = false;
    for (const name of GO_OPTIONAL_FNS) {
      const def = new RegExp(`(?:^//.*\\n)*^func ${name}\\(.*(?:\\{\\n(?:.*\\n)*?\\}|\\})\\n`, 'm').exec(src);
      if (!def) continue;
      const rest = src.slice(0, def.index) + src.slice(def.index + def[0].length);
      if (new RegExp(`\\b${name}\\(`).test(rest)) continue;
      src = rest; changed = true;
    }
  }
  return src;
}
function renderIdTablesGo(ids: LexIdPlan): string {
  const kidsLit = ids.kids.map(J).join(', ');
  const lidsLit = ids.lids.map(J).join(', ');
  const pf = buildLidPrefilter(ids, UNITS);
  const bitsLit = [...pf.firstByLenBits].join(', ');
  // The literal table as two string switches (words, the rest: buildLidTables), which the Go
  // compiler turns into a search by length and value; no map is built at load time.
  const tables = buildLidTables(ids, UNITS);
  const cases = (half: [number, { text: string; id: number }[]][]) => half.flatMap(([, ents]) => ents).map((e) => `\tcase ${J(e.text)}:\n\t\treturn ${e.id}\n`).join('');
  // The byte test of lidWordByte, as ranges of consecutive bytes (a package-level table would be mutable state).
  const wordTest: string[] = [];
  for (let b = 0; b < 256; b++) {
    if (!lidWordByte(b) || lidWordByte(b - 1)) continue;
    let e = b;
    while (e < 255 && lidWordByte(e + 1)) e++;
    wordTest.push(e === b ? `b == ${b}` : `(b >= ${b} && b <= ${e})`);
  }
  return `var kindStr = []string{${kidsLit}}
var _lids = []string{${lidsLit}}
const _lidMaxLen = ${pf.maxLen}
var _lidFirstBits = [...]byte{${bitsLit}}

// lidKeyIsLiteral is the length x first-byte prefilter: false when no literal has the text's key.
func lidKeyIsLiteral(text string) bool {
\tn := len(text)
\tif n == 0 || n > _lidMaxLen { return false }
\tb0 := text[0]
\treturn _lidFirstBits[n*32+(int(b0)>>3)]&(1<<(b0&7)) != 0
}
// lidOf is the literal id of a text (0: no literal): the prefilter, then the table half of its first byte.
func lidOf(text string) uint16 {
\tif !lidKeyIsLiteral(text) { return 0 }
\tif b := text[0]; ${wordTest.join(' || ')} { return lidOfKw(text) }
\treturn lidOfPunct(text)
}
${goLibFn('lidOfWord', `// lidOfWord is lidOf for a token whose kind can equal word literals only (shared.tokenLiterals).
func lidOfWord(text string) uint16 {
\tif !lidKeyIsLiteral(text) { return 0 }
\treturn lidOfKw(text)
}
`)}${goLibFn('wordLid', `// wordLid is the literal id of a named token: a word's, never a sign's (free text spelled like one).
func wordLid(lid uint16) uint16 {
\tif lid < lidKw { return 0 }
\treturn lid
}
`)}func lidOfKw(text string) uint16 {
\tswitch text {
${cases(tables.word)}\t}
\treturn 0
}
func lidOfPunct(text string) uint16 {
\tswitch text {
${cases(tables.rest)}\t}
\treturn 0
}
func tokKind(t *Tok) string { return kindStr[t.Kid] }
func tokText(src string, t *Tok) string { return src[t.Off:t.End] }
func mkTok(off, end int, nl bool, kid, lid uint16) Tok { return Tok{Off: uint32(off), End: uint32(end), Kid: kid, Lid: lid, Nl: nl} }
`;
}

/** Emit TT_NAMES / RULE_NAMES lookup tables for arena slim encoding. */
function renderArenaTablesGo(ar: ArenaIdPlan, ids: LexIdPlan): string {
  return `var TT_NAMES = []string{${ar.ttNames.map(J).join(', ')}}
var RULE_NAMES = []string{${ar.ruleNames.map(J).join(', ')}}
// lidKw: the first word lid (LexIdPlan.kwLid). A literal from here on is a $keyword leaf, one
// before it a $punct leaf; litTt is its leaf type id.
const lidKw = ${ids.kwLid}
${goLibFn('litTt', `func litTt(lid uint16) uint16 { if lid >= lidKw { return ${ttIdOf(ar, '$keyword')} }; return ${ttIdOf(ar, '$punct')} }
`)}`;
}

// The literal id of a token whose text is `text`, given the literals its kind can be
// (shared.tokenLiterals): 0 when it can be none.
const lidCallGo = (lits: string[], text: string): string => (lits.length === 0 ? '0' : lits.every((l) => lidWordByte(firstUnit(l, UNITS))) ? `${goLib('lidOfWord')}(${text})` : `lidOf(${text})`);
// The same for a token of kind t, by the literal-id rule (lex-family.ts signLiterals): a sign's id is not its own. A word begins with
// a word's byte, so only words are looked up here, and the one table holds the signs that begin with such a byte: `@`.
const tokLidGo = (shared: SharedAlgorithms, ir: ParserIR, t: LexTok, ids: LexIdPlan, text: string): string => {
  const lits = ids.lids.slice(1), inWords = (l: string): boolean => lidWordByte(firstUnit(l, UNITS)), words = shared.tokenLiterals(ir, t, lits), call = lidCallGo(words, text);
  return words.length && shared.signLiterals(ir, t, lits).some(inWords) ? `${goLib('wordLid')}(${call})` : call;
};

// Whether a skipped token's text holds a line terminator (LF, CR, U+2028, U+2029): byte searches,
// no decode.
// The row table, too short for rows: as long as the rest of the text asks for (roomFor), the first token of its last row telling how
// far the parse has come.
// The last row's place (z) is relative to the end of the tokens (negative) in the part after an edit.
const siteGrowGo = (w: number): string => `	if n, k := rows*${w}, len(t.tb); n > k {
		m := n + k/2 + ${w * 64}
		if k >= 1024 {
			z := int(t.tb[(k/${w}-1)*${w}])
			if z < 0 { z += t.rSd }
			m = max(n, roomFor(k, z, t.rSd, 2))
		}
		g := make([]int32, m); copy(g, t.tb); t.tb = g
	}`;
// The lists a parse grows itself (the tokens, the nodes, the kid lists), made larger by what the rest of
// the input needs (room.algo.ts).
const goRoom = (edits: boolean): string => `${emitRoomFamily(goLoweringFor('', ''), edits)}
// grown is s, full, with room for at least need more elements: \`done\` of the input's \`total\` units are read (most: roomFor).
//go:noinline
func grown[T any](s []T, need, done, total, most int) []T {
	g := make([]T, len(s), max(roomFor(len(s), done, total, most), len(s)+need))
	copy(g, s)
	return g
}
// nodeRoom makes room for one more node of need kids.
//go:noinline
func nodeRoom[N any](nodes *[]N, kids *[]int32, need, done, total int) {
	if len(*nodes) == cap(*nodes) { *nodes = grown(*nodes, 1, done, total, 8) }
	if need > cap(*kids)-len(*kids) { *kids = grown(*kids, need, done, total, 8) }
}
`;
// lexInto over a lexFrom whose state is \`state\` (name, Go type or '' for a stack of lexStacks, start). A kept
// buffer is lexed into in one call: it fits as a rule, and \`append\` grows it where it does not. A fresh one is
// lexed in parts of its room (lexFrom's limit), each made by the density of the part before (grown). The
// limit is lexFrom's own test: a test of the room inside its loop cost every token of every parse
// (+2.5% of a parse), at the append itself the emit's inlining (+12%).
const lexIntoGo = (state: [name: string, type: string, start: string][]): string => {
  const own = state.filter(([, t]) => t !== ''), stacks = state.filter(([, t]) => t === '');
  const v = ([n, t]: [string, string, string]): string => (t === '' ? `stk.${n}` : n);
  return `func lexAll(src string) ([]Tok, *lexErr) { return lexInto(src, nil, &lexStacks{}) }
// lexInto lexes src into buf[:0], reusing its capacity (a reused builder's token buffer), and
// likewise the stacks in stk. A fresh buffer is lexed in parts of its room, each made by the
// density of the part before.
func lexInto(src string, buf []Tok, stk *lexStacks) ([]Tok, *lexErr) {
\tout := buf[:0]
\tvar err *lexErr
\tpos, nl, limit := 0, false, 0
${[...new Set(own.map(([, t, x]) => `${t}|${x}`))].map((k) => { const g = own.filter(([, t, x]) => `${t}|${x}` === k), [, t, x] = g[0]!; return `\tvar ${g.map(([n]) => n).join(', ')} ${t}${x ? ` = ${g.map(() => x).join(', ')}` : ''}\n`; }).join('')}${stacks.map(([n]) => `\tstk.${n} = stk.${n}[:0]\n`).join('')}\tfor {
\t\tif cap(buf) == 0 {
\t\t\tif len(out) == cap(out) { out = grown(out, 1, pos, len(src), 2) }
\t\t\tlimit = cap(out) - len(out)
\t\t}
\t\tpos, nl, ${state.map((x) => `${v(x)}, `).join('')}err = lexFrom(src, pos, nl, ${state.map((x) => `${v(x)}, `).join('')}&out, limit)
\t\tif err != nil || pos >= len(src) { return out, err }
\t}
}`;
};
const RX_STATE_GO: [string, string, string][] = [['pl', 'uint16', ''], ['pk', 'uint16', ''], ['bl', 'uint16', ''], ['hp', 'bool', ''], ['hp2', 'bool', ''], ['parenHead', '', ''], ['lc', 'bool', ''], ['lb', 'bool', '']];
// A node over the scratch entries from sb, in two parts. First its slot n and the place k of its kids,
// with room for both made before anything else is live (a call later in the function costs a spill of
// every value it crosses). Then the kids by an element loop (a node has about two; a call to copy them
// cost more than they do) and the record field by field into its slot.
const nodeSlotGo = (nodes: string, kids: string, count: string, at: string): string => `\tn, k := len(${nodes}), len(${kids})
\tif n == cap(${nodes}) || ${count} > cap(${kids})-k { nodeRoom(&${nodes}, &${kids}, ${count}, ${at}) }
`;
// off: the offset of a node without a child, which such a node keeps as its (empty) kid range's start.
const putNodeGo = (nodes: string, kids: string, tokStart: string, tokEnd: string, off: string): string => putGo(nodes, kids) + `\tnd.RuleId, nd.KidStart, nd.KidCount, nd.TokStart, nd.TokEnd = ruleId, uint32(k), uint32(len(s)), ${tokStart}, ${tokEnd}
\tif len(s) == 0 { nd.KidStart = ${off}${VOIDS_GO ? `; nd.Void, ${nodes.slice(0, nodes.indexOf('.'))}.voids = true, true } else if last := s[len(s)-1]; last < 0 { nd.Void = false } else { nd.Void = ${nodes}[last].Void }` : ' }'}
`;
// A SlimBuilder's node: its span is its own (the builder drops tokens at the ends of a node).
const putSlimGo = (): string => putGo('b.Nodes', 'b.Kids') + '\tnd.RuleId, nd.KidStart, nd.KidCount, nd.TokStart, nd.TokEnd, nd.Offset, nd.End = ruleId, uint32(k), uint32(len(s)), tokStart, tokEnd, off, end\n';
const putGo = (nodes: string, kids: string): string => `\tto := ${kids}[:k+len(s)]
\t${kids} = to
\tto = to[k:]; to = to[:len(s)] // (its length is s's: no bounds test per kid)
\tfor i := range to { to[i] = s[i] }
\t${nodes} = ${nodes}[:n+1]
\tnd := &${nodes}[n]
`;
const GO_HAS_LINE_TERM = `// lexHasLineTerm is whether s holds a line terminator (LF, CR, U+2028, U+2029).
func lexHasLineTerm(s string) bool {
\treturn strings.IndexByte(s, '\\n') >= 0 || strings.IndexByte(s, '\\r') >= 0 || strings.Contains(s, "\\u2028") || strings.Contains(s, "\\u2029")
}
`;

/** uni-ident.ts's identifier classes and their lookup. Go's `unicode` package has the general
 *  categories but no ID_Start / ID_Continue (Other_ID_Start, Pattern_Syntax), hence the table;
 *  a const string, since Go has no compile-time evaluation to decode a denser form into. */
function goUniIdentTables(ir: ParserIR): string {
  const p = uniIdentPlan(ir.identClasses);
  const l = uniLookup(p, (k) => `uint32(_uniT[${k}])`);
  return `const _uniT = "${p.data.replace(/\\/g, '\\\\')}"
// uni-ident.ts's class of r: 0 neither, 1 IdentifierPart only, 2 IdentifierStart too.
func uniClass(r rune) uint32 {
	cp := uint32(r)
	if cp < ${p.flatLen} { return ${l.flat} }
	if ${l.top} >= ${p.topLen} { return 0 }
	var i uint32
${l.steps.map((e) => `\ti = ${e}\n\tif i < ${l.uniform} { return i }\n`).join('')}\treturn ${l.result}
}
`;
}

const goLexErr = () => `// lexErr is a lexer error (relex-family.ts): its kind, offset and end; lexError spells its message.
type lexErr struct { Kind, Off, End int }
`;
// A lexer error (relex-family.ts LexErr): recorded, and the lex ends: a jump to the loop's exit,
// `lexFail`. Go: an error path that continued the loop would carry err around every iteration
// (a loop phi); the jump leaves the loop's own state as it was.
const goFail = (kind: string, off: string, end: string): string => `err = &lexErr{Kind: ${kind}, Off: ${off}, End: ${end}}; goto lexFail`;

// One token at a dispatch site: the shared scanner, spliced in, says where it ends; the lexer
// records it.
function scanTok(ir: ParserIR, t: LexTok, shared: SharedAlgorithms, stateful: boolean, ids: LexIdPlan, rxTok: string | undefined, identLike: Set<string>, recovery: boolean): string {
  const name = t.name;
  const kid = kidOf(ids, name);
  // A skipped token (comment) records a newline it spans, so `sameLine` sees it; one that cannot
  // hold a line terminator (a line comment: lex-family.ts mayHoldLineTerm) is not read for one.
  const push = t.skip
    ? (shared.mayHoldLineTerm(t) ? `if lexHasLineTerm(src[pos:e]) { pendingNl = true }; ` : '')
    : `${stateful ? 'emit' : 'pushTok'}(pos, e, ${kid}, ${tokLidGo(shared, ir, t, ids, 'src[pos:e]')}); `;
  // Identifier(-prefixed) token: fold a trailing non-ASCII ID_Continue run into the match
  // (caf|é → café), mirroring the interpreter's uniIdentContReY extension (lexer.ts).
  // (A root region extends none: its tag tokens take every unit beyond ASCII first, parser-ir.ts elementPlanOf.)
  const ext = identLike.has(name) && !ir.elements?.root ? 'e = lxExt(src, e); ' : '';
  const body = shared.scanInline(ir, name, { s: 'src', p: 'pos', out: 'e' });
  // An identifier whose escapes spell no IdentifierName is the lexer error -2 - e (lex-family.ts);
  // a total lex records it and delivers the identifier (its diagnostic: lexDiags).
  const escTotal = recovery ? `if total { e = -2 - e; err = &lexErr{Kind: 1, Off: pos, End: e}; ${ext}${push}pos = e; continue }; ` : '';
  const escErr = shared.readsEscapes(ir, t) ? [`if e < -1 { ${escTotal}${goFail('1', 'pos', '-2 - e')} }`] : [];
  const cut = recovery ? shared.quoteCut(ir, name) : null, cutE = cut === null ? [] : [`if total && (e < 0 || e < len(src) && src[e] > 32 && src[e] != ${cut.end}) { if z := ${cut.fn}(src, pos, e); z >= 0 { e = z; err = &lexErr{Kind: 4, Off: pos, End: e} } }`];
  const scan = ['{', ...goBlock([...body, ...cutE, `if e >= 0 { ${ext}${slashRecGo(ir, name)}${push}pos = e; continue }`, ...escErr]), '}'];
  // With slash forms the parser's demand at this offset, if any, decides instead (trail.algo.ts rxAt),
  const g = shared.tokenAsks(ir, t);
  if (g) {
    // (goGates: the rest of the test and the scan)
    const args = [...(g.mask ? ['gw'] : []), ...(g.first ? ['pendingNl || !hasPrev'] : [])].map((a) => `, ${a}`).join('');
    return `\t\t${g.next !== null ? `if pos+1 < n && src[pos+1] == ${g.next} { ` : ''}if e := lexGate${name}(src, pos${args}); e >= 0 { ${push}pos = e; continue }${g.next !== null ? ' }' : ''}`;
  }
  const lines = rxTok !== undefined && name === rxTok ? [`if ${ir.slash ? `rxLc(lg, pos, !prevIsValue())` : '!prevIsValue()'} {`, ...goBlock(scan), '}'] : scan;
  return lines.map((l) => `\t\t${l}`).join('\n');
}

// What a gated token (ParserIR.gates) asks after its second unit, and its scan: where it ends, or -1. Not inlined, like rxLc: its reads of the
// goal and the scan in lexFrom cost every lex of a file without one 2 % (the registers of the loop).
const goGates = (ir: ParserIR, shared: SharedAlgorithms): string => shared.scannedTokens(ir).map((t) => {
  const g = shared.tokenAsks(ir, t);
  if (!g) return '';
  const params = [...(g.mask ? ['gw uint8'] : []), ...(g.first ? ['first bool'] : [])].map((a) => `, ${a}`).join('');
  return `// ${t.name} where one may stand: its end, or -1.
//go:noinline
func lexGate${t.name}(src string, pos int${params}) int {
\tif ${[...(g.mask ? [`gw&${g.mask} != ${g.val}`] : []), ...(g.first ? ['!first'] : [])].join(' || ')} { return -1 }
${goBlock(shared.scanInline(ir, t.name, { s: 'src', p: 'pos', out: 'e' })).join('\n')}
\treturn e
}
`;
}).join('');

// An unterminated token (a total lex; lex-family.ts openForm): where no token matched, its form,
// before punctuation; delivered as its kind, recorded as the lex's last error.
function openTok(ir: ParserIR, t: LexTok, shared: SharedAlgorithms, stateful: boolean, ids: LexIdPlan): string {
  const push = t.skip
    ? (shared.mayHoldLineTerm(t) ? `if lexHasLineTerm(src[pos:e]) { pendingNl = true }; ` : '')
    : `${stateful ? 'emit' : 'pushTok'}(pos, e, ${kidOf(ids, t.name)}, ${tokLidGo(shared, ir, t, ids, 'src[pos:e]')}); `;
  const scan = `if total { if e := ${shared.openScanner(t.name)}(src, pos); e >= 0 { err = &lexErr{Kind: 4, Off: pos, End: e}; ${slashRecGo(ir, t.name)}${push}pos = e; continue } }`;
  return `\t\t${scan}`;
}
// The record of a slash token (cursor.algo.ts slAt): its index, where the grammar's bracket checks ask
// them (hasSlashSkips) and the token is the regex token or a slash literal (ParserIR.slash). lexFrom
// appends it to sl (goSlashParam).
const slashRecGo = (ir: ParserIR, name: string, lit = false): string => (hasSlashSkips(ir) && (lit ? ir.slash!.lits.includes(name) : name === ir.slash!.regex) ? `if sl != nil { *sl = append(*sl, int32(len(*acc))) }; ` : '');
// The record of the bracket after `<Name>`: a signature's, or a tag's text the lexer guessed to be one (retag).
const sigRecGo = (ir: ParserIR, ids: LexIdPlan, p: string): string => (hasSlashSkips(ir) && ir.elements?.signature?.open === p
  ? `if n := len(*acc); sl != nil && ${beforeTest(slashToks(ir, ids).at(-1)!, { tok: (k, f) => (k === 1 && f === 'lid' ? 'prevLid' : `(*acc)[n-${k}].${f === 'kid' ? 'Kid' : 'Lid'}`), eq: '==', room: 'n > 2' })} { *sl = append(*sl, int32(len(*acc))) }; ` : '');
// A lexer that records the state after each token (SharedAlgorithms.metaAfter): lexFrom takes the list of metas, ms, before acc. Given one it
// goes on where it would have stopped at limit; the test is made there alone. There both lists get their room too (grown), on the one test
// that append would make: the states have room for one less than the tokens, so they are full when the tokens are (a test for each list beside
// append's cost 2% of opening a small file, one test beside it 1%). ms is an array of no list or of one, a type parameter: the
// compiler makes a lexFrom of each from this text, and in a parse's len(ms) is the constant 0, so nothing is left of the record there (as a
// pointer that may be nil it cost up to 2.5% of a parse, in registers). With elements inside code (TSX) a lexFrom with a type parameter costs
// a parse 1.5% though nothing uses it, so such a grammar's lexer records nothing (stepsElements).
function goRecords(shared: SharedAlgorithms, ir: ParserIR, text: string): string {
  const m = shared.metaAfter(ir);
  if (m === null) return text;
  const el = ir.elements !== null, full = el ? 'es[esFull]' : 'full';
  const args = m.args.map((a) => (a === 't' ? '(*acc)[len(*acc)-1]' : a === 'elEnded' ? 'len(*acc) == elEndAt' : a === 'laEnd' ? 'es[esLook]' : a));
  const step = `if len(*acc) >= ${full} { if len(ms) == 0 { break }; one := 0; to := ms[one]; k := len(*to); if k == cap(*to) { if len(*acc) == cap(*acc) { *acc = grown(*acc, 1, pos, n, 2) }; *to = append(make([]alignMeta, 0, max(cap(*acc)-1, k+1)), *to...) }; *to = (*to)[:k+1]; (*to)[k] = ${m.fn}(${args.join(', ')}); ${full}++ }`;
  const rules: [RegExp, string][] = [
    [/func lexFrom(\([^)]*)(?=acc \*\[\]Tok, limit int\))/, 'func lexFrom[M [0]*[]alignMeta | [1]*[]alignMeta]$1ms M, '], [/( = lexFrom\([^\n]*)(?=&out, limit\))/, '$1[0]*[]alignMeta{}, '],
    ...(el ? [[/if !\(pos < n && len\(\*acc\) < es\[esFull\]\) \{\n\t*break\n\t*\}/, `if pos >= n { break }\n\t\t${step}`] as [RegExp, string]]
      : [[/\tbase := len\(\*acc\)\n/, '\tfull := int(^uint(0) >> 1) // no limit\n\tif limit > 0 { full = len(*acc) + limit }\n'] as [RegExp, string],
        [/for pos < n && \(limit <= 0 \|\| len\(\*acc\)-base < limit\) \{/, `for pos < n {\n\t\t${step}`] as [RegExp, string]]),
  ];
  for (const [at] of rules) if (text.match(new RegExp(at, 'g'))?.length !== 1) throw new Error('go: a lexer that records metas needs one lexFrom with a limit, and a lexInto that calls it (goRecords)');
  return rules.reduce((t, [at, to]) => t.replace(at, to), text);
}
// A grammar with slash forms: lexFrom takes the parse's log (its demands decide a slash's form: rxLc;
// nil, a lex with no parse, takes the context's guess) and, where the bracket checks ask them
// (hasSlashSkips), the list it records its slash tokens in (before acc; a relex window passes nil for
// both: a pointer to the log's view, since a slice's three words were stored at every step of a document's lex), and lexInto passes its stacks' own (stk.lv over stk.lg; stk.sl, emptied first), which the engine entries
// that lex into a workspace read. The log, not the cursor: a cursor pointer in the stacks, which lexInto
// leaks, moved a one-shot parse's engine to the heap (lexer-reservation, CI 50670045529).
function goSlashParam(ir: ParserIR, text: string): string {
  if (!ir.slash) return text;
  const sk = hasSlashSkips(ir);
  const from = /(func lexFrom[^(]*\([^)]*)acc \*\[\]Tok, limit int\)/;
  const into = /(func lexInto\(src string, buf \[\]Tok, stk \*lexStacks\) \(\[\]Tok, \*lexErr\) \{\n\tout := buf\[:0\]\n\tvar err \*lexErr\n)([\s\S]*?= lexFrom\([^\n]*)&out, limit\)/;
  if (!from.test(text) || !into.test(text)) throw new Error('go: a lexer with slash forms needs lexFrom and a lexInto that calls it (goSlashParam)');
  return `${text.replace(from, `$1lg *logView, ${sk ? 'sl *[]int32, ' : ''}acc *[]Tok, limit int)`).replace(into, `$1\tstk.lv = logView{lg: stk.lg}\n${sk ? '\tstk.sl = stk.sl[:0]\n' : ''}$2&stk.lv, ${sk ? '&stk.sl, ' : ''}&out, limit)`)}
// rxLc: the slash${ir.elements?.signature ? ' (or tagOpen)' : ''} at offset o in the log's form, else d (trail.algo.ts rxAt).
//
// Not inlined: in lexFrom it cost every lex 1% (the registers of the loop), and only a slash asks.
//
//go:noinline
func rxLc(lg *logView, o int, d bool) bool { if lg == nil || len(lg.lg) == 0 { return d }; return lg.rxAt(o, d) }
// logView: a parse's log as one lex reads it, with the copy sorted by offset (trail.algo.ts).
type logView struct { lg, so []int; soK int }
func (v *logView) lgLen() int { return len(v.lg) }
func (v *logView) lgAt(k int) int { return v.lg[k] }
func (v *logView) soLen() int { return len(v.so) }
func (v *logView) soAt(k int) int { return v.so[k] }
func (v *logView) soSet(k, x int) { v.so[k] = x }
func (v *logView) soPush(x int) { v.so = append(v.so, x) }
${emitTrailFamily(goLoweringFor('cu', 'logView'), hasFailMemo(ir), LEXER_TRAIL)}`;
}
// scanMetaToks's last result (relex-family.ts RelexMode.slash: the slash tokens' list) where it is called: into `to`, or dropped.
const slResGo = (ir: ParserIR, to = '_'): string => (hasSlashSkips(ir) ? `, ${to}` : '');
// No token begins here: the lex stops. A total lex (the recovery module's, total parsing's) records
// it as its last error and delivers the character as a token of no kind and no literal, which no rule
// accepts, so total parsing skips it with its diagnostic.
const goUnexpected = (recovery: boolean, pushFn: string): string => (recovery
  ? `\t\tif total {
\t\t\terr = &lexErr{Kind: 0, Off: pos, End: pos}
\t\t\t_, w := utf8.DecodeRuneInString(src[pos:]); ${pushFn}(pos, pos + w, 0, 0); pos += w; continue
\t\t}
\t\t${goFail('0', 'pos', 'pos')}`
  : `\t\t${goFail('0', 'pos', 'pos')}`);
// The recovery module's lexer takes `total`, a trailing variadic flag of lexFrom and lexInto (absent:
// false), so every other call is the default module's: its strict entries lex as it does.
// lexInto as the parses call it: the lexer (renamed), and no tokens but an error for a text of more than a leaf can name.
function goLexFull(text: string, total: boolean): string {
  const head = /func lexInto\(src string, buf \[\]Tok, [a-z_]+ \*lexStacks/;
  if (!head.test(text)) throw new Error('go: no lexInto to bound');
  return `${text.replace(head, (h) => h.replace('lexInto', 'lexIntoAll'))}
func lexInto(src string, buf []Tok, stk *lexStacks${total ? ', total ...bool' : ''}) ([]Tok, *lexErr) {
\tif long := tooLong(src); long != nil { return buf[:0], long }
\ttoks, e := lexIntoAll(src, buf, stk${total ? ', total...' : ''})
\tif full := tooMany(toks); full != nil { return toks[:0], full }
\treturn toks, e
}`;
}
// A grammar with gated tokens (ParserIR.gates): lexFrom takes the goal word after its limit, and lexInto passes the one its stacks
// hold (lexStacks.gw; 0, the zero value: no goal), so every other call of lexInto is the one of a grammar without.
function goGoalParam(ir: ParserIR, text: string): string {
  if (!lexReadsGoal(ir)) return text;
  const from = /(func lexFrom[^(]*\([^)]*limit int)\)/, call = /( = lexFrom\([^\n]*, limit)\)/;
  if (!from.test(text) || !call.test(text)) throw new Error('go: a lexer with gated tokens needs lexFrom and a lexInto that calls it (goGoalParam)');
  return text.replace(from, '$1, gw uint8)').replace(call, '$1, stk.gw)');
}
// The stacks a lex begins with: what `given` sets, and the goal word (a Goal's, `goal`) where the lexer reads it.
const goStacks = (ir: ParserIR, goal: string, given = ''): string => `lexStacks{${[...(given ? [given] : []), ...(lexReadsGoal(ir) ? [`gw: goalWords[${goal}]`] : [])].join(', ')}}`;
// The goal word as an argument of the relex family (an int), where the lexer reads it.
const gwGo = (ir: ParserIR, goal: string): string => (lexReadsGoal(ir) ? `, int(goalWords[${goal}])` : '');
function goTotalParam(text: string): string {
  const from = /(func lexFrom[^(]*\([^)]*limit int(?:, gw uint8)?)\) (\([^)]*\)) \{\n/;
  // (a total lex goes on after an error, its last one the result: in one call, not in parts)
  const into = /(func lexInto\(src string, buf \[\]Tok, stk \*lexStacks)\) (\(\[\]Tok, \*lexErr\) \{\n[\s\S]*?if cap\(buf\) == 0)( \{\n[\s\S]*?= lexFrom\([\s\S]*?, limit(?:, stk\.gw)?)\)/;
  // (a lexer whose loop is lexInto's own: lexInto takes the flag)
  const loopInto = /(func lexInto\(src string, buf \[\]Tok, [a-z_]+ \*lexStacks)\) (\(\[\]Tok, \*lexErr\)) \{\n/;
  if (!from.test(text)) {
    if (!loopInto.test(text)) throw new Error('go: no lexFrom / lexInto to give `total`');
    return text.replace(loopInto, '$1, totalOpt ...bool) $2 {\n\ttotal := len(totalOpt) > 0 && totalOpt[0]\n');
  }
  if (!into.test(text)) throw new Error('go: no lexInto to give `total`');
  return text.replace(from, '$1, totalOpt ...bool) $2 {\n\ttotal := len(totalOpt) > 0 && totalOpt[0]\n').replace(into, '$1, total ...bool) $2 && len(total) == 0$3, total...)');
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
// `heads`: per ASCII byte, code that runs first in that byte's arm (and nowhere else), for a test
// only that byte can pass; a byte no candidate starts with gets an arm of its own.
// Indent mode: the lexer is the shared family's (src/ir/indent-family.ts); here its ints become
// tokens, a token's flags beyond nl its own field (Tok.Fl), read by the flag steps (goSteps sameLine).
// recovery: lexInto takes `total` (goTotalParam).
// The names of an identifier token beyond ASCII (uni-ident.ts): the lexers' tests, and the ones the shared functions call.
function nameHelpersGo(ir: ParserIR, shared: SharedAlgorithms): string {
  return `${goUniIdentTables(ir)}func scanUniIdent(src string, pos int) (int, bool) {
	r, w := utf8.DecodeRuneInString(src[pos:])
	if uniClass(r) != 2 { return pos, false }
	return lxExtRun(src, pos+w), true
}
${shared.uniClass(ir) ? `func ${shared.uniClass(ir)}(cp int) int { return int(uniClass(rune(cp))) }
` : ''}${shared.uniIdent(ir) ? `func ${shared.uniIdent(ir)}(s string, p int) int {
	if p >= len(s) { return -1 }
	if e, ok := scanUniIdent(s, p); ok { return e }
	return -1
}
` : ''}${ir.elements?.root ? '' : `// Extend an identifier token that the ASCII pattern cut short at a non-ASCII
// ID_Continue char (caf|é → café), mirroring lexer's uniIdentContReY extension.
func ${shared.uniExt(ir) ?? 'lxExt'}(src string, e int) int {
	if e >= len(src) || src[e] < 0x80 { return e }
	return lxExtRun(src, e)
}
`}func lxExtRun(src string, e int) int {
	for e < len(src) {
		r, w := utf8.DecodeRuneInString(src[e:])
		if uniClass(r) == 0 { break }
		e += w
	}
	return e
}
`;
}

function indentLexerGo(head: string, recovery: boolean, window: boolean): string {
  // the window's lexer of a document (relex-family.ts indFromExtern)
  const from = (total: boolean): string => `
func ${IND_FROM}${total ? 'Total' : ''}(src string, at []int, lim int) ([]Tok, []int, *lexErr) {
\tr := ${INDENT_LEX_FN}(src, at, lim${recovery ? `, ${total}` : ''})
\tfrom, tail := 0, len(r) - ${IND_TAIL.sp}
\tif len(at) > 0 { from = 1 }
\tif lim >= 0 { tail -= r[len(r)-${IND_TAIL.sp}] }
\ttoks, err := indToks(r, nil, from)
\treturn toks, r[tail:], err
}`;
  return `${head}func lexAll(src string) ([]Tok, *lexErr) { return lexInto(src, nil, &lexStacks{}) }
// lexInto lexes src into buf[:0], reusing its capacity (a reused builder's token buffer).
func lexInto(src string, buf []Tok, _ *lexStacks) ([]Tok, *lexErr) {
\treturn indToks(${INDENT_LEX_FN}(src, nil, -1${recovery ? ', total' : ''}), buf, 0)
}
// indToks is the lexer's list r as tokens (from its first token, or after the resumed one) in buf[:0], or in a list of their number where
// buf is smaller; and its error.
func indToks(r []int, buf []Tok, from int) ([]Tok, *lexErr) {
\tn := len(r)
\tm := r[n-1] - from
\tif m < 0 { m = 0 }
\tif cap(buf) < m { buf = make([]Tok, m, m+1) } // (room for the end token: setToks)
\ttoks := buf[:m]
\tfor i := range toks {
\t\tc := r[4*(from+i):][:4:4]
\t\tkf := c[2]
\t\ttoks[i] = Tok{Off: uint32(c[0]), End: uint32(c[1]), Kid: uint16(kf >> 3), Lid: uint16(c[3]), Nl: kf&1 != 0, Fl: uint8(kf & ${TOK_COMMENT | TOK_FLOW})}
\t}
\tif r[n-4] >= 0 { return toks, &lexErr{Kind: r[n-4], Off: r[n-3], End: r[n-2]} }
\treturn toks, nil
}${window ? from(false) + (recovery ? from(true) : '') : ''}`;
}
// The lexer of a grammar with an element region (ElementPlan): the frame stack is the template
// stack, and the frame decisions are the shared family's (lex-family.ts elementFns); what is here
// is their placement in the dispatch loop and the token push.
function elementLexerGo(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, p: {
  recovery: boolean; head: string; scans: string; rxStateFrom: string; nlWs: string; lexCodes: string[]; lexFirsts: (LexFirstBytes | null)[];
  tplCloseTest: string; tplOpenTest: string; uniIdentFallbackGo: string; loopPanicGo: string; goBoolArr: (name: string, flags: boolean[]) => string; tplEof: string;
}): string {
  const el = ir.elements!, rx = ir.regexCtx, tpl = ir.tpl, sig = el.signature, raw = elementTagAt(el), ia = elementInertAt(el), ir_ = !!el.root?.inert, dirs = !!el.directives;
  const operand = el.entry === 'operand', root = el.root;
  // A total lex ends a raw body at an unfinished close tag (lex-family.ts lexElCut): its last error. In a root region the element
  // ends there as its close tag ends it.
  const cut = p.recovery && shared.hasCut(ir), nameGo = 'int((*acc)[i].Off), int((*acc)[i].End)';
  // (target-ts.ts elementLexerTS: the open tag asks the raw functions for the kind alone in a total lex)
  const cutEnd = cut && !el.rawText.some((r) => r.unless !== null), at0 = cut && root ? 'fe+at' : 'fe', posAt = cutEnd ? 'at := 0; if total { at = len(src) - pos }; ' : '';
  const feAt = cut && root ? 'at := 0; if total { at = len(src) - 1 - fe }; ' : '';
  const cutSaw = `es[esLook] = max(es[esLook], ${shared.elementFn('blanks')}(src, fe+${tlen(el.tagOpen + el.closeMarker)}+int((*acc)[i].End-(*acc)[i].Off))+1)`;
  const cutLook = (kind: string): string => (cut ? `if !total { es[esLook] = rl } else if ${kind} != 0 { ${cutSaw} }` : 'es[esLook] = rl');
  const cutPush = (test: string): string => (cut && root ? `${test} && (!total || ${shared.elementFn('cutAt')}(src, ${nameGo}, fe))` : test);
  const cutStep = !cut ? '' : `
\t\t\tif total { re, es[esLook] = ${shared.elementFn('cut')}(src, ${nameGo}, pos, es[esLook]) }
\t\t\tif total && ${shared.elementFn('cutAt')}(src, ${nameGo}, re) {
\t\t\t\terr = &lexErr{4, pos, re}${root?.raw ? `
\t\t\t\ttemplateStack[0], _, _${ir_ ? ', inertRoot' : ''} = ${shared.elementFn('root')}(src, templateStack[0], 2, int((*acc)[i].Kid), ${nameGo}, 0, 0, re, es[esLook]${ir_ ? ', inertRoot' : ''})` : root?.inert ? `
\t\t\t\tif templateStack[0] >= ${EL_INERT} { templateStack[0], inertRoot = ${shared.elementFn('inertEnd')}(templateStack[0], 2, int((*acc)[i].Kid), 0, inertRoot) }` : ''}
\t\t\t}`;
  if (operand && !rx) throw new Error('portable: an operand element entry needs the regex context (prevIsValue)');
  const L = tlen(el.tagOpen);
  // (a root region has no holes and is never entered from code)
  const consts = `const lidElOpen uint16 = ${lidOf(ids, el.tagOpen)}
const lidElClose uint16 = ${lidOf(ids, el.tagClose)}
const (esAngle = iota; esLook; esFull)
${root ? `const lidElMark uint16 = ${lidOf(ids, el.closeMarker)}` : `const lidHoleOpen uint16 = ${lidOf(ids, el.holeOpen)}
const lidHoleClose uint16 = ${lidOf(ids, el.holeClose)}`}${elementReadsEq(el) ? `\nconst lidEq uint16 = ${lidOf(ids, '=')}` : ''}
`;
  // prevIsValue: in a tag nothing is a regex; the token that ended an element is a value.
  const prevIsValue = p.rxStateFrom.replace('\tprevIsValue := func() bool {\n', `\tprevIsValue := func() bool {
\t\tif len(*acc) <= valueTo { return true }
`);
  // where an operand may start (an operand element entry): not after a value, nor after a member
  // accessor (regexContext.memberAccessTexts: a name follows it, so \`a?.<T>(x)\` opens no element)
  const operandStarts = operand ? `\toperandStarts := func() bool { return !prevIsValue() && !(hasPrev && _mem[prevLid]) }
` : '';
  const rxParams = rx ? 'prevLid, prevKid, bpLid uint16, hasPrev, hasPrev2 bool, parenHead []bool, lastClose, lastBang bool, ' : '';
  const rxRet = rx ? 'uint16, uint16, uint16, bool, bool, []bool, bool, bool, ' : '';
  const rxNames = rx ? 'prevLid, prevKid, bpLid, hasPrev, hasPrev2, parenHead, lastClose, lastBang, ' : '';
  // hot: whether the loop head has work (an element or raw frame on top of the frame stack),
  // kept by every change of the stack's top; elEndAt: the token
  // count after the token that ended an element (that token is a value).
  const hotState = `\tes := [3]int{tagAngle, laEnd, int(^uint(0) >> 1)}
\thot, elEndAt${rx ? ', valueTo' : ''} := false, -1${rx ? ', -1' : ''}
\tif elEnded { elEndAt = len(*acc) }
`;
  // valueTo: to which token count the previous token is a value (in a tag: every; else the token
  // that ended an element, while it is the last).
  const refreshFn = `\trefresh := func() {
\t\ttop := 0
\t\tif len(templateStack) > 0 { top = templateStack[len(templateStack)-1] }
\t\thot = top&2 != 0
${rx ? `\t\tvalueTo = elEndAt
\t\tif top&3 == 2 && top&12 != 0${dirs ? ' && top&12 != 12' : ''} { valueTo = int(^uint(0) >> 1) }
` : ''}\t}
\trefresh()
`;
  // a root region: the token at a tag's name position (the root frame's EL_NAME_AT bit) ends it,
  // unless it is a closeMarker; in an open tag a void name is of the void kind
  const nameAt = root ? `\t\tif rf := templateStack[0]; ${root.raw || root.inert ? `rf&${EL_NAME_AT} != 0` : `rf >= ${EL_NAME_AT}`} && (kid != 0 || lid != lidElMark) {
\t\t\ttemplateStack[0] = rf - ${EL_NAME_AT}
${root.voids ? `\t\t\tif kid == ${kidOf(ids, root.tagName)} && (rf>>2)&3 == 1 && ${shared.elementFn('void')}(src, off, end) { kid = ${kidOf(ids, root.voids.token)} }\n` : ''}\t\t}
` : '';
  const emitFn = `\temit := func(off, end int, kid, lid uint16) {
${nameAt}${rx ? `\t\tif lid == lidLParen {
\t\t\tisMember := hasPrev2 && _mem[bpLid]
\t\t\tparenHead = append(parenHead, !isMember && prevKid == kidIdent && _phK[prevLid])
\t\t} else if lid == lidRParen {
\t\t\tif len(parenHead) > 0 { lastClose = parenHead[len(parenHead)-1]; parenHead = parenHead[:len(parenHead)-1] } else { lastClose = false }
\t\t}
\t\tif _pav[lid] { lastBang = prevIsValue() }
` : ''}\t\t*acc = append(*acc, mkTok(off, end, pendingNl, kid, lid)); pendingNl = false${rx ? '\n\t\tbpLid = prevLid; hasPrev2 = hasPrev; prevKid = kid; prevLid = lid; hasPrev = true' : ''}
\t}
\t_ = emit
`;
  // The entry from code, in the tagOpen byte's dispatch arm (outside element frames: inside one
  // the frame step lexes every tagOpen).
  const enter = `\t\t\ttemplateStack = append(templateStack, 6); refresh(); bound = 0; emit(pos, pos + ${L}, 0, lidElOpen);${raw ? ' tagAt = append(tagAt, len(*acc)-1);' : ''} es[esAngle] = 0; pos += ${L}; continue\n`;
  // a tagOpen that opens no tag (tagStart) is the ordinary scan's
  // (in a directive head, code inside an element frame, a tagOpen opens no element; nor in a tag
  // where the grammar puts none: the ordinary scan lexes it there, grammar-analysis.ts tagOpenInTag)
  const opensTag = `strings.HasPrefix(src[pos:], ${J(el.tagOpen)})${el.tagStart ? ` && ${shared.elementFn('tagStart')}(src, pos + ${L})` : ''}${dirs || !el.tagOpenInTag ? ' && (len(templateStack) == 0 || templateStack[len(templateStack)-1]&3 != 2)' : ''}`;
  const entry = !operand ? `\t\tif ${opensTag} {\n${enter}\t\t}\n`
    : !el.head ? `\t\tif ${opensTag} && operandStarts() {\n${enter}\t\t}\n`
    : `\t\tif ${opensTag} && operandStarts() {
\t\t\top, re := ${shared.elementFn('opens')}(src, pos)
\t\t\tif re > es[esLook] { es[esLook] = re }
\t\t\tif op == 1${sig ? ' && es[esAngle] == 0 && rxLc(lg, pos, true)' : ''} {
${enter}\t\t\t}
\t\t}
`;
  // An element hole's closer at brace count 0 ends it (the closer is lexed inside the frame).
  const holeClose = `\t\tif len(templateStack) > 0 && templateStack[len(templateStack)-1] == 1 && strings.HasPrefix(src[pos:], ${J(el.holeClose)}) {
\t\t\temit(pos, pos + ${tlen(el.holeClose)}, 0, lidHoleClose); templateStack = templateStack[:len(templateStack)-1]; refresh(); if hot { bound = 0 }; pos += ${tlen(el.holeClose)}; continue
\t\t}
`;
  const inName = elementInnerName(el, ids, 'len(*acc)', (i, f) => `(*acc)[len(*acc)-${i}].${f[0]!.toUpperCase() + f.slice(1)}`);
  const inner = `\t\tif len(templateStack) > 0 && templateStack[len(templateStack)-1]&3 == 2 && templateStack[len(templateStack)-1]&12 != 0 && es[esAngle] == 0 && ${inName} {
\t\t\tie, ik, il := ${shared.elementFn('inner')}(src, pos, es[esLook])
\t\t\tes[esLook] = il
\t\t\tif ie >= 0 { emit(pos, ie, uint16(ik), 0); pos = ie; continue }
\t\t}
`;
  const heads = new Map<number, string>();
  const headByte = (t: string) => { const b = Buffer.from(t, 'utf8')[0]!; return b < 128 && ![9, 10, 11, 12, 13, 32].includes(b) ? b : null; };
  let pre = '';
  const place = (lit: string, code: string) => { const u = headByte(lit); if (u === null) pre += code; else heads.set(u, (heads.get(u) ?? '') + code); };
  if (!root) { place(el.tagOpen, entry); place(el.holeClose, holeClose); }
  for (const u of shared.elementInner(ir)) place(String.fromCharCode(u), inner);
  if (tpl) { place(tpl.interpClose, p.tplCloseTest); place(tpl.open, p.tplOpenTest); }
  const cascade = renderLexByteDispatchGo(p.lexCodes, p.lexFirsts, '\t', heads);
  // The text step: the frame of `<Name>` goes where its text is code, since its three tokens are the same in both readings;
  // a text a parameter list can begin in is recorded with the slash tokens (the parser may read it as code).
  // (a unit the frame has nothing for is the ordinary scan's at once)
  const plain = shared.elementPlain(ir);
  const frameStep = `\t\tif len(templateStack) > 0 && templateStack[len(templateStack)-1]&3 == 2${plain ? ` && !${plain}(templateStack[len(templateStack)-1], int(src[pos]))` : ''} {
\t\t\tfr := templateStack[len(templateStack)-1]
\t\t\tfe, fk, fl, ft, fp, fa, fla${ia ? ', fia' : ''} := ${shared.elementFn('frame')}(src, pos, fr, es[esAngle], ${elementReadsEq(el) ? `len(*acc) > 0 && (*acc)[len(*acc)-1].Lid == lidEq, ` : ''}${inName !== null && !innerInArm(el) ? `${inName}, ` : ''}es[esLook]${ia ? ', inertAt' : ''}${dirs ? ', len(parenHead)' : ''})
\t\t\tes[esLook] = fla${ia ? '; inertAt = fia' : ''}
\t\t\tif fe >= 0 {
${dirs ? `\t\t\t\t// a directive opener: its frame (or a code block's hole) is pushed before its token
\t\t\t\tif fe == pos { templateStack = append(templateStack, fp);${raw ? ' if fp&3 == 2 { tagAt = append(tagAt, -1) };' : ''} refresh(); continue }
` : ''}${elementSkipsText(ir) || el.tagBlank ? `\t\t\t\t// a skipped text token (a comment in text)${el.tagBlank ? ' or a tag\'s whitespace' : ''}: no token
\t\t\t\tif fk < 0 { if lexHasLineTerm(src[pos:fe]) { pendingNl = true };${root ? ' templateStack[len(templateStack)-1] = ft;' : ''} pos = fe; continue }
` : ''}${sig ? `\t\t\t\t// text after \`<Name>\`: code where the guess or the parser's demand says so (REGIONS.md, typeParameters)
\t\t\t\tif n3 := len(*acc) - 3; fk == ${kidOf(ids, el.text!)} && n3 >= 0 && (*acc)[n3+2].Lid == lidElClose {
\t\t\t\t\tgv, gr := ${shared.elementFn('guess')}(src, pos)
\t\t\t\t\tif (*acc)[n3+1].Kid == ${kidOf(ids, ir.identToken!)} && (*acc)[n3].Lid == lidElOpen && (len(templateStack) < 2 || templateStack[len(templateStack)-2]&3 != 2) {
\t\t\t\t\t\t// (only here do the tokens depend on the read: an edit's relex may not see three tokens elsewhere)
\t\t\t\t\t\tif gr > es[esLook] { es[esLook] = gr }
\t\t\t\t\t\tif !rxLc(lg, int((*acc)[n3].Off), gv < 2) { templateStack = templateStack[:len(templateStack)-1];${raw ? ' tagAt = tagAt[:len(tagAt)-1];' : ''} refresh(); continue }
\t\t\t\t\t}
${hasSlashSkips(ir) ? '\t\t\t\t\tif gv > 0 && sl != nil { *sl = append(*sl, int32(len(*acc))) }\n' : ''}\t\t\t\t}
` : ''}\t\t\t\temit(pos, fe, uint16(fk), uint16(fl))
${raw ? `\t\t\t\t// each element frame's current tag: the index of its tagOpen token (the name is the next)
\t\t\t\tif uint16(fl) == lidElOpen { if fp == 6 { tagAt = append(tagAt, len(*acc)-1) } else if (fr>>2)&3 == 0 { tagAt[len(tagAt)-1] = len(*acc) - 1 } }
${dirs ? '\t\t\t\tif fp == 10 { tagAt = append(tagAt, -1) }\n' : ''}` : ''}\t\t\t\tif ft < 0 { templateStack = templateStack[:len(templateStack)-1];${raw ? ' tagAt = tagAt[:len(tagAt)-1];' : ''}${dirs ? ' if ft == -1 { elEndAt = len(*acc) }' : ' elEndAt = len(*acc)'} } else { templateStack[len(templateStack)-1] = ft }
\t\t\t\tif fp != 0 { templateStack = append(templateStack, fp) }
${root?.inert && !root.raw ? `\t\t\t\t// a tag of an inert element ended (the root word holds inert state): the open elements of the inert
\t\t\t\t// subtree, from the tag's name token and the token before its tagClose (lexElInertEnd)
\t\t\t\tif uint16(fl) == lidElClose && fr >= ${EL_INERT} && (fr>>2)&3 != 0 {
\t\t\t\t\tsb := (fr >> 2) & 3; i := tagAt[0] + sb; last := len(*acc) - 1; k := 0
\t\t\t\t\tif i < last { k = int((*acc)[i].Kid) }
\t\t\t\t\ttemplateStack[0], inertRoot = ${shared.elementFn('inertEnd')}(templateStack[0], sb, k, int((*acc)[last-1].Lid), inertRoot)
\t\t\t\t}
` : ''}${root?.raw ? `\t\t\t\t// a root tag ended: the root's element count and the raw body it opens (lexElRoot); the
\t\t\t\t// attribute condition walks the tag's tokens (lexElAttr)
\t\t\t\tif uint16(fl) == lidElClose && (fr>>2)&3 != 0 {
\t\t\t\t\tsb := (fr >> 2) & 3; i := tagAt[0] + sb; last := len(*acc) - 1; cs := 0
\t\t\t\t\tk, na, nb := 0, 0, 0
\t\t\t\t\tif i < last { k = int((*acc)[i].Kid); na = int((*acc)[i].Off); nb = int((*acc)[i].End) }
${root.raw.some((r) => r.unless) ? `\t\t\t\t\tif i < last && sb == 1 && ${root.inert ? `fr&${EL_INERT - 1}` : 'fr'} < ${EL_ROOT_STEP} { for j := i + 1; j <= last; j++ { cs = ${shared.elementFn('attr')}(src, cs, int((*acc)[j].Off), int((*acc)[j].End), int((*acc)[j-1].End), int((*acc)[j].Lid)) } }
` : ''}\t\t\t\t\t${feAt}rw, rp, rl${ir_ ? ', rb' : ''} := ${shared.elementFn('root')}(src, templateStack[0], sb, k, na, nb, int((*acc)[last-1].Lid), cs, ${at0}, es[esLook]${ir_ ? ', inertRoot' : ''})
\t\t\t\t\ttemplateStack[0] = rw; ${cutLook('rp')};${ir_ ? ' inertRoot = rb;' : ''} if ${cutPush('rp != 0')} { templateStack = append(templateStack, rp) }
\t\t\t\t}
` : el.rawText.length ? `\t\t\t\t// an open tag ended: a raw-text name gives its body to a raw frame (kind 3), lexed next
\t\t\t\tif uint16(fl) == lidElClose && (fr>>2)&3 == 1 && es[esAngle] == 0 {
\t\t\t\t\tif i := tagAt[len(tagAt)-1] + 1; i < len(*acc)-1 {
\t\t\t\t\t\t${cut && root ? `if total { if re, rk, _ := ${shared.elementFn('raw')}(src, ${nameGo}, len(src)-1, es[esLook]); rk != 0 {
\t\t\t\t\t\t\t${cutSaw}; if re > fe && ${shared.elementFn('cutAt')}(src, ${nameGo}, fe) { templateStack = append(templateStack, 3) }
\t\t\t\t\t\t} } else {
\t\t\t\t\t\t` : ''}re, rk, rl := ${shared.elementFn('raw')}(src, ${nameGo}, fe, es[esLook]); ${root ? 'es[esLook] = rl' : cutLook('rk')}
\t\t\t\t\t\tif rk != 0 && re > fe { templateStack = append(templateStack, 3) }${cut && root ? '\n\t\t\t\t\t\t}' : ''}
\t\t\t\t\t}
\t\t\t\t}
` : ''}\t\t\t\trefresh(); es[esAngle] = fa; pos = fe; continue
\t\t\t}
${root?.noSelf.length ? `\t\t\t// in a raw-text open tag that ignores a self-close, the closeMarker before its tagClose is no token
\t\t\tif (fr>>2)&3 == 1 {
\t\t\t\tif i := tagAt[len(tagAt)-1] + 1; i < len(*acc) {
\t\t\t\t\tif ne := ${shared.elementFn('noSelf')}(src, int((*acc)[i].Off), int((*acc)[i].End), pos); ne >= 0 { pendingNl = false; pos = ne; continue }
\t\t\t\t}
\t\t\t}
` : ''}\t\t}
${el.rawText.length ? `\t\tif len(templateStack) > 0 && templateStack[len(templateStack)-1] == 3 {
\t\t\ti := tagAt[len(tagAt)-1] + 1
\t\t\t${posAt}re, rk, rl := ${shared.elementFn('raw')}(src, int((*acc)[i].Off), int((*acc)[i].End), ${cutEnd ? 'pos+at' : 'pos'}, es[esLook]); ${cut ? 'if !total { es[esLook] = rl }' : 'es[esLook] = rl'}${cutStep}
\t\t\t${cut && !root ? 'if re > pos { ' : ''}emit(pos, re, uint16(rk), 0)${cut && !root ? ' }' : ''}; templateStack = templateStack[:len(templateStack)-1]; refresh(); pos = re; continue
\t\t}
` : ''}${root?.raw ? `\t\tif len(templateStack) > 0 && templateStack[len(templateStack)-1] == ${EL_ROOT_RAW} {
\t\t\ti := tagAt[0] + 1
\t\t\t${posAt}re, rk, rl := ${shared.elementFn('rootRaw')}(src, int((*acc)[i].Off), int((*acc)[i].End), ${cutEnd ? 'pos+at' : 'pos'}, es[esLook]); ${cut ? 'if !total { es[esLook] = rl }' : 'es[esLook] = rl'}${cutStep}
\t\t\t${cut && !root ? 'if re > pos { ' : ''}emit(pos, re, uint16(rk), 0)${cut && !root ? ' }' : ''}; templateStack = templateStack[:len(templateStack)-1]; refresh(); pos = re; continue
\t\t}
` : ''}`;
  // Code outside element frames pays one test per round (hot); the loop condition is the plain
  // lexer's.
  // The plain rounds (code outside element frames) are the inner loop, whose only bound is
  // \`bound\`: the input's end while no element work is pending, so its condition is the plain
  // lexer's; one round (pos + 1) after the frame step lexed nothing; 0 once a round makes work (an
  // element entered or back on top). The work (hot, kept by every change of the
  // frame stack's top) is the outer loop's, so no plain round tests it.
  // A lexer error jumps to lexFail (goFail).
  // es: the type-argument depth in the tag, the look end and the token count the lex stops at. An array, so that
  // Go keeps them in memory: as variables they lived in registers through the loop, and the source pointer was
  // reloaded and registers shuffled on every round (Callgrind: jsx-corpus.tsx +3.6%, gen-tm.tsx +4.7%).
  const more = `pos < n && len(*acc) < es[esFull]`;
  const loop = `\tfor {
\t\tif !(${more}) {
\t\t\tbreak
\t\t}
\t\tbound := n
\t\tif hot {
${frameStep}\t\tbound = pos + 1
\t\t}
\tfor pos < bound && len(*acc) < es[esFull] {
\t\tc := int(src[pos])
${p.nlWs}${pre}${cascade}
${p.uniIdentFallbackGo}${p.loopPanicGo}
\t}
\t}
`;
  return `${p.head}${consts}${p.scans}func lexFrom(src string, pos int, pendingNl bool, ${rxParams}templateStack []int, elEnded bool, tagAngle, laEnd int, ${raw ? 'tagAt []int, ' : ''}${ia ? 'inertAt int, ' : ''}${ir_ ? 'inertRoot int, ' : ''}acc *[]Tok, limit int) (int, bool, ${rxRet}[]int, bool, int, int${raw ? ', []int' : ''}${ia ? ', int' : ''}${ir_ ? ', int' : ''}, *lexErr) {
\tn := len(src)
\tvar err *lexErr
${root ? `\t// the root frame, at the bottom of the stack: the file is its children
\tif len(templateStack) == 0 { templateStack = append(templateStack, ${EL_ROOT_FRAME});${raw ? ' tagAt = append(tagAt, -1);' : ''} }
` : ''}${hotState}${prevIsValue}${operandStarts}${refreshFn}${emitFn}\tif limit > 0 { es[esFull] = len(*acc) + limit }
${loop}${p.tplEof}lexFail:
\treturn pos, pendingNl, ${rxNames}templateStack, len(*acc) == elEndAt, es[esAngle], es[esLook]${raw ? ', tagAt' : ''}${ia ? ', inertAt' : ''}${ir_ ? ', inertRoot' : ''}, err
}
${lexIntoGo([...(rx ? RX_STATE_GO : []), ['templateStack', '', ''], ['ee', 'bool', ''], ['ta', 'int', ''], ['la', 'int', ''], ...(raw ? [[root ? 'tagAt' : 'tags', root ? '' : '[]int', ''] as [string, string, string]] : []), ...(ia ? [['ia', 'int', '-1'] as [string, string, string]] : []), ...(ir_ ? [['io', 'int', '-1'] as [string, string, string]] : [])])}`;
}

function renderLexByteDispatchGo(codes: string[], firsts: (LexFirstBytes | null)[], indent: string, heads: Map<number, string> = new Map()): string {
  const { arms, fallbackIndices } = buildLexDispatchPlan(firsts);
  const fallback = fallbackIndices.map((i) => codes[i]).join('\n');
  let switchArms = '';
  for (const [byte, code] of heads) if (!arms.some((a) => a.bytes.includes(byte))) switchArms += `${indent}\tcase ${byte}:\n${code}`;
  for (const arm of arms) {
    switchArms += `${indent}\tcase ${arm.bytes.join(', ')}:\n`;
    switchArms += [...new Set(arm.bytes.map((b) => heads.get(b) ?? ''))].join('');
    switchArms += arm.indices.map((i) => codes[i]).join('\n') + '\n';
  }
  return `${indent}if c >= 128 {
${fallback}
${indent}} else {
${indent}\tswitch c {
${switchArms}${indent}\t}
${indent}}`;
}

// Newline mode: every line break outside flow delimiters is a NEWLINE token spanning the break.
function newlinePartsGo(nl: NewlineCfg, pushFn: string, ids: LexIdPlan): { state: string; stateFrom: string; table: string; ws: string; hooks: string } {
  const kidNl = kidOf(ids, nl.token);
  return {
    state: `\tflowDepth := 0
`,
    stateFrom: '',
    table: `var _flowD = [${ids.lids.length}]int8{${lidDeltaTable(ids, nl.flowOpen, nl.flowClose).join(', ')}}
`,
    ws: `\t\tif c == 32 || c == 9 || c == 11 || c == 12 {
\t\t\tpos++
\t\t\tfor pos < n { if d := src[pos]; d != 32 && d != 9 && d != 11 && d != 12 { break }; pos++ }
\t\t\tcontinue
\t\t}
\t\tif c == 10 || c == 13 {
\t\t\ts := pos
\t\t\tpos++; if c == 13 && pos < n && src[pos] == 10 { pos++ }
\t\t\tif flowDepth == 0 { ${pushFn}(s, pos, ${kidNl}, 0) }
\t\t\tpendingNl = true
\t\t\tcontinue
\t\t}
\t\tif c >= 0x80 {
\t\t\t// LS/PS excluded: they fall to the unexpected-character panic, matching the interpreter.
\t\t\tr, w := utf8.DecodeRuneInString(src[pos:])
\t\t\tif isJsWs(r) && r != 0x2028 && r != 0x2029 { pos += w; continue }
\t\t}
`,
    hooks: `\t\tif kid == 0 { if d := int(_flowD[lid]); d != 0 { flowDepth += d; if flowDepth < 0 { flowDepth = 0 } } }
`,
  };
}

function lexer(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, recovery: boolean): string {
  const scanFns = shared.lexScan(ir, recovery);
  const scans = `${scanFns ? scanFns + '\n' : ''}${goGates(ir, shared)}`;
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
  const pushPunct = stateful
    ? (p: string) => `emit(pos, pos + ${tlen(p)}, 0, ${lidOf(ids, p)})`
    : (p: string) => `pushTok(pos, pos + ${tlen(p)}, 0, ${lidOf(ids, p)})`;
  // An element grammar's hole braces count where they are lexed as punctuation (elementBraceSteps).
  const braceSteps = el ? elementBraceSteps(ir) : new Map<string, { delta: number; kinds: number[] }>();
  const braceStep = (p: string): string => {
    const b = braceSteps.get(p);
    return b ? `if k := len(templateStack) - 1; k >= 0 && ${b.kinds.length === 2 ? 'templateStack[k]&2 == 0' : `templateStack[k]&3 == ${b.kinds[0]}`} { templateStack[k] ${b.delta > 0 ? '+=' : '-='} ${Math.abs(b.delta)} }; ` : '';
  };
  const notBefore = (p: string): string => { const c = shared.punctNotBefore(ir, p, 'src', `pos+${tlen(p)}`); return c ? ` && !${c}` : ''; };
  const punctLine = (p: string) =>
    `\t\tif strings.HasPrefix(src[pos:], ${J(p)})${notBefore(p)} { ${braceStep(p)}${slashRecGo(ir, p, true)}${sigRecGo(ir, ids, p)}${pushPunct(p)}; pos += ${tlen(p)}; continue }`;
  const { codes: lexCodes, firsts: lexFirsts } = buildLexCandidates(ir, shared, stateful, ids, rx?.regexToken, punctLine, recovery);
  const goBoolArr = (name: string, flags: boolean[]) =>
    `var ${name} = []bool{${flags.map((b) => (b ? 'true' : 'false')).join(', ')}}`;
  const vt = rx ? shared.valueTables(ir, ids) : null;
  const valueGo = (kid: string, lid: string, member: string, lc: string, lb: string): string => shared.valueRule({ postfix: `_pav[${lid}]`, lb, ident: `${kid} == kidIdent`, word: `_rxT[${lid}]`, member, close: `${lid} == lidRParen`, lc, kind: `_divK[${kid}]`, text: `_divT[${lid}]` });
  const rxBitTables = rx ? `${goBoolArr('_divT', vt!.divT)}
${goBoolArr('_divK', vt!.divK)}
${goBoolArr('_rxT', vt!.rxT)}
${goBoolArr('_phK', lidFlagTable(ids, rx.parenHeadKw))}
${goBoolArr('_mem', lidFlagTable(ids, rx.memberAccess))}
${goBoolArr('_pav', lidFlagTable(ids, rx.postfixAfterValue))}
const kidIdent uint16 = ${kidOf(ids, rx.identToken)}
const lidLParen uint16 = ${lidOf(ids, '(')}
const lidRParen uint16 = ${lidOf(ids, ')')}
${shared.relexAsksValue(ir, recovery) ? `// ${VALUE_FN}: whether a token is a value, after which a slash divides (k, l: its kind and literal id; bp: the literal id of the token before it, 0: none; lc, lb: what the lexer knew after it).
func ${VALUE_FN}(k int, l int, bp int, lc bool, lb bool) bool {
	kid, lid := uint16(k), uint16(l)
	return ${valueGo('kid', 'lid', '_mem[bp]', 'lc', 'lb')}
}
` : ''}` : '';
  const tplLidConsts = tpl ? `const lidBraceOpen uint16 = ${lidOf(ids, tpl.braceOpen)}
const lidInterpClose uint16 = ${lidOf(ids, tpl.interpClose)}
` : '';
  const rxModuleConsts = `${rxBitTables}${tplLidConsts}`;
  const rxState = rx ? `\tprevLid, prevKid, bpLid := uint16(0), uint16(0), uint16(0)
\thasPrev, hasPrev2 := false, false
\tparenHead := stk.parenHead[:0]
\tlastClose, lastBang := false, false
\tprevIsValue := func() bool {
\t\treturn hasPrev && (${valueGo('prevKid', 'prevLid', '(hasPrev2 && _mem[bpLid])', 'lastClose', 'lastBang')})
\t}
` : '';
  const tplState = tpl ? `\ttemplateStack := stk.templateStack[:0]
` : '';
  const emitHooks = [
    rx ? `\t\tif lid == lidLParen {
\t\t\tisMember := hasPrev2 && _mem[bpLid]
\t\t\tparenHead = append(parenHead, !isMember && prevKid == kidIdent && _phK[prevLid])
\t\t} else if lid == lidRParen {
\t\t\tif len(parenHead) > 0 { lastClose = parenHead[len(parenHead)-1]; parenHead = parenHead[:len(parenHead)-1] } else { lastClose = false }
\t\t}
\t\tif _pav[lid] { lastBang = prevIsValue() }` : '',
    tpl ? `\t\tif len(templateStack) > 0 { if lid == lidBraceOpen { templateStack[len(templateStack)-1]++ } else if lid == lidInterpClose { templateStack[len(templateStack)-1]-- } }` : '',
    nl ? newlinePartsGo(nl, 'emit', ids).hooks : '',
  ].filter(Boolean).join('\n');
  const emitTail = rx ? `\n\t\tbpLid = prevLid; hasPrev2 = hasPrev; prevKid = kid; prevLid = lid; hasPrev = true` : '';
  const emitFn = stateful ? `\temit := func(off, end int, kid, lid uint16) {
${emitHooks}
\t\ttoks = append(toks, mkTok(off, end, pendingNl, kid, lid)); pendingNl = false${emitTail}
\t}
\t_ = emit
` : '';
  const rxStateFrom = rx ? `\tprevIsValue := func() bool {
\t\treturn hasPrev && (${valueGo('prevKid', 'prevLid', '(hasPrev2 && _mem[bpLid])', 'lastClose', 'lastBang')})
\t}
` : '';
  const emitRxOnly = rx ? `\temit := func(off, end int, kid, lid uint16) {
\t\tif lid == lidLParen {
\t\t\tisMember := hasPrev2 && _mem[bpLid]
\t\t\tparenHead = append(parenHead, !isMember && prevKid == kidIdent && _phK[prevLid])
\t\t} else if lid == lidRParen {
\t\t\tif len(parenHead) > 0 { lastClose = parenHead[len(parenHead)-1]; parenHead = parenHead[:len(parenHead)-1] } else { lastClose = false }
\t\t}
\t\tif _pav[lid] { lastBang = prevIsValue() }
\t\t*acc = append(*acc, mkTok(off, end, pendingNl, kid, lid)); pendingNl = false
\t\tbpLid = prevLid; hasPrev2 = hasPrev; prevKid = kid; prevLid = lid; hasPrev = true
\t}
\t_ = emit
` : '';
  const emitTplOnly = tpl ? `\temit := func(off, end int, kid, lid uint16) {
\t\tif len(templateStack) > 0 { if lid == lidBraceOpen { templateStack[len(templateStack)-1]++ } else if lid == lidInterpClose { templateStack[len(templateStack)-1]-- } }
\t\t*acc = append(*acc, mkTok(off, end, pendingNl, kid, lid)); pendingNl = false
\t}
\t_ = emit
` : '';
  const emitRxTpl = (rx && tpl) ? `\temit := func(off, end int, kid, lid uint16) {
\t\tif lid == lidLParen {
\t\t\tisMember := hasPrev2 && _mem[bpLid]
\t\t\tparenHead = append(parenHead, !isMember && prevKid == kidIdent && _phK[prevLid])
\t\t} else if lid == lidRParen {
\t\t\tif len(parenHead) > 0 { lastClose = parenHead[len(parenHead)-1]; parenHead = parenHead[:len(parenHead)-1] } else { lastClose = false }
\t\t}
\t\tif _pav[lid] { lastBang = prevIsValue() }
\t\tif len(templateStack) > 0 { if lid == lidBraceOpen { templateStack[len(templateStack)-1]++ } else if lid == lidInterpClose { templateStack[len(templateStack)-1]-- } }
\t\t*acc = append(*acc, mkTok(off, end, pendingNl, kid, lid)); pendingNl = false
\t\tbpLid = prevLid; hasPrev2 = hasPrev; prevKid = kid; prevLid = lid; hasPrev = true
\t}
\t_ = emit
` : '';
  // The template tests can pass only at their delimiter's first byte: when that byte is ASCII
  // (and not whitespace, which is consumed before the dispatch) the test is made in that byte's
  // dispatch arm, before the arm's own candidates, not in every round.
  const tplHeads = new Map<number, string>();
  const tplLits = shared.templateLiterals(ir, ids.lids.slice(1));
  const headByte = (t: string) => { const b = Buffer.from(t, 'utf8')[0]!; return b < 128 && ![9, 10, 11, 12, 13, 32].includes(b) ? b : null; };
  // The span itself is the shared family's scanner; this reads which delimiter ended it (or its
  // lexer error).
  // The element lexer keeps whether the frame stack's top has work (its refresh).
  const elRefresh = ir.elements ? 'refresh(); ' : '';
  // a closer can bring an element frame back on top: the round ends the plain rounds (bound)
  const elRefreshClose = ir.elements ? 'refresh(); if hot { bound = 0 }; ' : '';
  // A total lex delivers a piece the input ends inside (the whole template, or the tail after a
  // hole) as its kind, to the end of input (its diagnostic: lexDiags).
  // The lexer scans every piece leniently: an escape's validity is the parser's (a `cooked` reference).
  const tplSpanGo = (from: string, piece: string): string => `\t\t\tq := ${shared.tplSpan(tpl!).call('src', from, 'false')}
${recovery ? `\t\t\tif q == -1 && total { emit(pos, n, ${kidOf(ids, piece)}, ${lidCallGo(piece === '$templateTail' ? tplLits.tail : tplLits.whole, 'src[pos:n]')}); err = &lexErr{Kind: 4, Off: pos, End: n}; ${elRefresh}pos = n; continue }\n` : ''}\t\t\tif q < 0 { err = &lexErr{Kind: 2, Off: n}; goto lexFail }
\t\t\tinterp, e := strings.HasPrefix(src[q:], ${J(tpl!.interpOpen)}), q + ${tlen(tpl!.open)}
\t\t\tif interp { e = q + ${tlen(tpl!.interpOpen)} }
`;
  const tplCloseTest = tpl ? `\t\tif len(templateStack) > 0 && strings.HasPrefix(src[pos:], ${J(tpl.interpClose)}) && templateStack[len(templateStack)-1] == 0 {
\t\t\ttemplateStack = templateStack[:len(templateStack)-1]
${tplSpanGo('pos + ' + tlen(tpl.interpClose), '$templateTail')}\t\t\tif interp { emit(pos, e, ${kidOf(ids, '$templateMiddle')}, ${lidCallGo(tplLits.middle, 'src[pos:e]')}); templateStack = append(templateStack, 0) } else { emit(pos, e, ${kidOf(ids, '$templateTail')}, ${lidCallGo(tplLits.tail, 'src[pos:e]')}) }
\t\t\t${elRefreshClose}pos = e; continue
\t\t}
` : '';
  const tplOpenTest = tpl ? `\t\tif strings.HasPrefix(src[pos:], ${J(tpl.open)}) {
${tplSpanGo('pos + ' + tlen(tpl.open), tpl.token)}\t\t\tif interp { emit(pos, e, ${kidOf(ids, '$templateHead')}, ${lidCallGo(tplLits.head, 'src[pos:e]')}); templateStack = append(templateStack, 0) } else { emit(pos, e, ${kidOf(ids, tpl.token)}, ${lidCallGo(tplLits.whole, 'src[pos:e]')}) }
\t\t\t${elRefresh}pos = e; continue
\t\t}
` : '';
  // A total lex closes each template hole still open at the end of input with a zero-width tail
  // there (its diagnostic: lexDiags), innermost first; an element frame stops it.
  const tplEof = (el: boolean): string => (recovery && tpl ? `\tif total && pos >= n { for len(templateStack) > 0${el ? ' && templateStack[len(templateStack)-1]&3 == 0' : ''} { templateStack = templateStack[:len(templateStack)-1]; emit(n, n, ${kidOf(ids, '$templateTail')}, ${lidCallGo(tplLits.tail, '""')}); err = &lexErr{Kind: 4, Off: n, End: n} } }\n` : '');
  let tplDispatch = '';
  if (tpl) for (const [t, code] of [[tpl.interpClose, tplCloseTest], [tpl.open, tplOpenTest]] as const) {
    const hb = headByte(t);
    // Two tests at one byte keep their order; a test whose byte has no arm of its own stays here.
    if (hb !== null && tplDispatch === '') tplHeads.set(hb, (tplHeads.get(hb) ?? '') + code);
    else tplDispatch += code;
  }
  const cascade = renderLexByteDispatchGo(lexCodes, lexFirsts, '\t', tplHeads);
  const identNameGo = ir.identToken;
  const identKidGo = identNameGo ? kidOf(ids, identNameGo) : 0;
  const lexGoHelpers = (nl ? newlinePartsGo(nl, 'emit', ids).table : '') + (shared.readsSkippedLineTerms(ir) ? GO_HAS_LINE_TERM : '') + ((identNameGo || ir.identLike.length) ? `func isJsWs(r rune) bool {
	if r == 0xA0 || r == 0x1680 || r == 0x2028 || r == 0x2029 || r == 0x202F || r == 0x205F || r == 0x3000 || r == 0xFEFF {
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}
${nameHelpersGo(ir, shared)}` : `func isJsWs(r rune) bool {
	if r == 0xA0 || r == 0x1680 || r == 0x2028 || r == 0x2029 || r == 0x202F || r == 0x205F || r == 0x3000 || r == 0xFEFF {
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}
`);
  const nlState = nl ? newlinePartsGo(nl, stateful ? 'emit' : 'pushTok', ids).state : '';
  const nlStateFrom = nl ? newlinePartsGo(nl, 'pushTok', ids).stateFrom : '';
  // A whitespace run is consumed in one dispatch round (see the Rust target): per byte only "is
  // it still whitespace"; a run after a line break also takes further breaks.
  const nlWs = nl ? newlinePartsGo(nl, stateful ? 'emit' : 'pushTok', ids).ws : `\t\tif c == 32 || c == 9 || c == 11 || c == 12 {
\t\t\tpos++
\t\t\tfor pos < n { if d := src[pos]; d != 32 && d != 9 && d != 11 && d != 12 { break }; pos++ }
\t\t\tcontinue
\t\t}
\t\tif c == 10 || c == 13 {
\t\t\tpendingNl = true
\t\t\tpos++
\t\t\tfor pos < n { if d := src[pos]; d != 32 && (d < 9 || d > 13) { break }; pos++ }
\t\t\tcontinue
\t\t}
\t\tif c >= 0x80 {
\t\t\tr, w := utf8.DecodeRuneInString(src[pos:])
\t\t\tif isJsWs(r) { if r == 0x2028 || r == 0x2029 { pendingNl = true }; pos += w; continue }
\t\t}
`;
  const pushHooks = nl && !stateful ? newlinePartsGo(nl, 'pushTok', ids).hooks : '';
  const pushTokFn = stateful ? '' : nl
    ? `\tpushTok := func(off, end int, kid, lid uint16) {
${pushHooks}\t\ttoks = append(toks, mkTok(off, end, pendingNl, kid, lid)); pendingNl = false
\t}
\t_ = pushTok
`
    : `\tpushTok := func(off, end int, kid, lid uint16) { toks = append(toks, mkTok(off, end, pendingNl, kid, lid)); pendingNl = false }\n\t_ = pushTok\n`;
  const uniIdentPushGo = stateful ? 'emit' : 'pushTok';
  const uniIdentFallbackGo = identNameGo
    ? `\t\tif c >= 0x80 {
\t\t\tif e, ok := scanUniIdent(src, pos); ok {
\t\t\t\t${uniIdentPushGo}(pos, e, ${identKidGo}, lidOf(src[pos:e])); pos = e; continue
\t\t\t}
\t\t}
`
    : '';
  const loopPanicGo = goUnexpected(recovery, stateful ? 'emit' : 'pushTok');
  const pushTokAccFn = nl && !stateful
    ? `\tpushTok := func(off, end int, kid, lid uint16) {
${pushHooks}\t\t*acc = append(*acc, mkTok(off, end, pendingNl, kid, lid)); pendingNl = false
\t}
\t_ = pushTok
`
    : `\tpushTok := func(off, end int, kid, lid uint16) { *acc = append(*acc, mkTok(off, end, pendingNl, kid, lid)); pendingNl = false }
\t_ = pushTok
`;
  const loopBody = `\t\tc := int(src[pos])
${nlWs}${tplDispatch}${cascade}
${uniIdentFallbackGo}${loopPanicGo}`;
  const idTables = renderIdTablesGo(ids);
  // The lexer's bracket-head and template-depth stacks, bounded by nesting depth: lexInto reuses
  // the capacity of the ones in stk (a reused builder's) and leaves them there.
  // (a root region's tag records too: its root frame holds one from the first token on)
  const stkFields = [lexReadsGoal(ir) ? '\tgw uint8 // the goal of the lex\n' : '', rx ? '\tparenHead []bool\n' : '', (tpl && !ir.indent) || el ? '\ttemplateStack []int\n' : '', el?.root && elementTagAt(el) ? '\ttagAt []int\n' : '', hasSlashSkips(ir) ? '\tsl []int32 // the last lex\'s slash tokens (cursor.algo.ts slAt)\n' : '', ir.slash ? '\tlg []int // the parse\'s log (rxLc)\n\tlv logView // the log as the running lex reads it\n' : ''].join('');
  const lexStacks = `// lexStacks are the lexer's transient stacks, kept across lexes by a reused builder.
type lexStacks struct {${stkFields ? `\n${stkFields}` : ''}}
${goRoom(hasSites(ir) || hasEntrySites(ir))}${goLexErr()}`;
  if (ir.indent) return indentLexerGo(`${idTables}${lexStacks}${ir.identLike.length ? nameHelpersGo(ir, shared) : ''}${scans}`, recovery, shared.relexTakes(ir));
  if (el) return elementLexerGo(ir, ids, shared, { recovery, head: `${idTables}${lexStacks}${lexGoHelpers}${rxModuleConsts}`, scans, rxStateFrom, nlWs, lexCodes, lexFirsts, tplCloseTest, tplOpenTest, uniIdentFallbackGo, loopPanicGo, goBoolArr, tplEof: tplEof(true) });
  if (rxOnly) {
    return `${idTables}${lexStacks}${lexGoHelpers}${rxModuleConsts}${scans}func lexFrom(src string, pos int, pendingNl bool, prevLid, prevKid, bpLid uint16, hasPrev, hasPrev2 bool, parenHead []bool, lastClose, lastBang bool, acc *[]Tok, limit int) (int, bool, uint16, uint16, uint16, bool, bool, []bool, bool, bool, *lexErr) {
\tn := len(src)
\tvar err *lexErr
${rxStateFrom}${emitRxOnly}\tbase := len(*acc)
\tfor pos < n && (limit <= 0 || len(*acc)-base < limit) {
${loopBody}
\t}
lexFail:
\treturn pos, pendingNl, prevLid, prevKid, bpLid, hasPrev, hasPrev2, parenHead, lastClose, lastBang, err
}
${lexIntoGo(RX_STATE_GO)}`;
  }
  if (tplOnly) {
    return `${idTables}${lexStacks}${lexGoHelpers}${rxModuleConsts}${scans}func lexFrom(src string, pos int, pendingNl bool, templateStack []int, acc *[]Tok, limit int) (int, bool, []int, *lexErr) {
\tn := len(src)
\tvar err *lexErr
${emitTplOnly}\tbase := len(*acc)
\tfor pos < n && (limit <= 0 || len(*acc)-base < limit) {
${loopBody}
\t}
${tplEof(false)}lexFail:
\treturn pos, pendingNl, templateStack, err
}
${lexIntoGo([['templateStack', '', '']])}`;
  }
  if (rxTpl) {
    return `${idTables}${lexStacks}${lexGoHelpers}${rxModuleConsts}${scans}func lexFrom(src string, pos int, pendingNl bool, prevLid, prevKid, bpLid uint16, hasPrev, hasPrev2 bool, parenHead []bool, lastClose, lastBang bool, templateStack []int, acc *[]Tok, limit int) (int, bool, uint16, uint16, uint16, bool, bool, []bool, bool, bool, []int, *lexErr) {
\tn := len(src)
\tvar err *lexErr
${rxStateFrom}${emitRxTpl}\tbase := len(*acc)
\tfor pos < n && (limit <= 0 || len(*acc)-base < limit) {
${loopBody}
\t}
${tplEof(false)}lexFail:
\treturn pos, pendingNl, prevLid, prevKid, bpLid, hasPrev, hasPrev2, parenHead, lastClose, lastBang, templateStack, err
}
${lexIntoGo([...RX_STATE_GO, ['templateStack', '', '']])}`;
  }
  if (rxOrTpl) {
    return `${idTables}${lexStacks}${lexGoHelpers}${rxModuleConsts}${scans}func lexAll(src string) ([]Tok, *lexErr) { return lexInto(src, nil, &lexStacks{}) }
// lexInto lexes src into buf[:0], reusing its capacity (a reused builder's token buffer), and
// likewise the stacks in stk.
func lexInto(src string, buf []Tok, stk *lexStacks) ([]Tok, *lexErr) {
\ttoks := buf[:0]
\tn := len(src)
\tpos := 0
\tpendingNl := false
\t_ = pendingNl
\tvar err *lexErr
${rxState}${tplState}${nlState}${emitFn}${pushTokFn}\tfor pos < n {
${loopBody}
\t}
${tplEof(false)}lexFail:
${rx ? '\tstk.parenHead = parenHead\n' : ''}${tpl ? '\tstk.templateStack = templateStack\n' : ''}\treturn toks, err
}`;
  }
  if (newlineOnly) {
    return `${idTables}${lexStacks}${lexGoHelpers}${scans}func lexFrom(src string, pos int, pendingNl bool, flowDepth int, acc *[]Tok, limit int) (int, bool, int, *lexErr) {
\tn := len(src)
\tvar err *lexErr
${nlStateFrom}${pushTokAccFn}\tbase := len(*acc)
\tfor pos < n && (limit <= 0 || len(*acc)-base < limit) {
${loopBody}
\t}
lexFail:
\treturn pos, pendingNl, flowDepth, err
}
${lexIntoGo([['fd', 'int', '']])}`;
  }
  return `${idTables}${lexStacks}${lexGoHelpers}${scans}func lexFrom(src string, pos int, pendingNl bool, acc *[]Tok, limit int) (int, bool, *lexErr) {
\tn := len(src)
\tvar err *lexErr
${pushTokAccFn}\tbase := len(*acc)
\tfor pos < n && (limit <= 0 || len(*acc)-base < limit) {
${loopBody}
\t}
lexFail:
\treturn pos, pendingNl, err
}
${lexIntoGo([])}`;
}

// The operator row of a Pratt rule (parser-ir prattOpRow) at the lid in \`lid\`: the index masked
// to the table's power-of-two length, so the compiler proves it in range (no bounds check).
const goRowAt = (r: PrattRule, ids: LexIdPlan, lid: string): string => `row_${r.name}[${lid}&${prattOpRow(r, ids).size - 1}]`;
// The binary operator read through the row (`row`, loaded at the loop's top: PrattLowering.opRow):
// the composite read (gtOp) only at a lead lid (the row's lead bit), then that operator's row; lbp 0
// is no operator (every lbp is >= 1, minBp >= 0).
function goRowOpRead(r: PrattRule, ids: LexIdPlan, withEnd: boolean, formLid: boolean): string {
  // opLid is read by the composite read and where the forms read it (prattForms lid) only
  const lid = ids.gtComps.length > 0 || formLid;
  const head = `\t\t${lid ? 'opLid, ' : ''}opN${withEnd ? ', opEnd' : ''} := ${lid ? 't.Lid, ' : ''}1${withEnd ? ', t.End' : ''}
`;
  const lead = ids.gtComps.length === 0 ? '' : `\t\tif row&${OP_ROW.lead} != 0 {
\t\t\topLid, opN, ${withEnd ? 'opEnd' : '_'} = gtOp(p.toks, p.pos)
\t\t\tif e := p.pos + opN + 1; e > p.maxLook { p.maxLook = e }
\t\t\trow = ${goRowAt(r, ids, 'opLid')}
\t\t}
`;
  return `${head}${lead}\t\tlbp := int(row & ${OP_ROW.bpMask})
\t\tif lbp <= minBp { break }
\t\tinfoTgt, infoNoUnary, infoRbp := row&${OP_ROW.test} != 0, row&${OP_ROW.noUnary} != 0, int((row >> ${OP_ROW.rbpShift}) & ${OP_ROW.bpMask})`;
}
// A parse's look extent: one past the furthest token its parse examined. A read past
// the current token (secondIn, a composed '>') records into maxLook at once; a peek records only
// peekEnd, one past its token. Between two moves back the position only grows, so the latest peek
// is the furthest since the last move back: back() folds it into maxLook before the position
// returns, and lookEnd() folds in the stretch since. Every move of the position to an earlier
// token goes through back().
// The token cursor: what every recognizer reads and moves (the position, the tokens, the look
// extent and the context word in force). Both engine types embed it, so the cursor's
// helpers and every recognizer that runs no building form (Forms.cursorOnly) are printed once, as
// its methods, and called through either engine (Go promotes the embedded methods).
const CURSOR_LOWERING_GO = (): Lowering => goLoweringFor('p', 'cursor');
// backOutside: whether code outside the cursor calls back (an entry-group grammar's may not: the old entry
// driver was its one caller in a grammar whose rules never undo).
// The nesting limit (parser-ir.ts DepthPlan), as the TS target's (target-ts.ts depthRuntimeTs: the
// budget, the slow path, the reset), on the cursor every engine embeds.
function depthRuntimeGo(ir: ParserIR, recovery: boolean): string {
  // (no deep in a grammar without a counted rule and without total parsing: nothing would call it)
  const reset = `// depReset: a parse's start (depth 0, nothing past the limit).
// failed is the error of a parse of src that gave no tree: its lex error e, or where it stopped.
func (p *cursor) failed(src string, e *lexErr) *SyntaxError {
	if e != nil { return lexError(src, e) }
${PLACE ? `	to, rest := p.pos, false
	if p.deepAt < 0 { x := &engine{cursor: *p, src: src${ir.entries ? ', entry: p.began' : ''}}; ${hasBracketCells(ir) ? 'x.bm, x.bmLog = append([]int32(nil), p.bm...), append([]int32(nil), p.bmLog...); ' : ''}${hasFailMemo(ir) ? 'x.cfmStore = cfmStore{}; ' : ''}to = x.place(); rest = p.eok && to == p.pos }
	at, why := rejectAt(src, p.toks, to, p.deepAt, rest)` : `	at, why := rejectAt(src, p.toks, p.pos, p.deepAt${ir.slash ? ', p.conf' : ''})`}
	return &SyntaxError{Offset: at, Message: fmt.Sprintf("Parse error at offset %d: %s", at, why)}
}
func (p *cursor) depReset() { p.bud, p.room, p.deepAt = ${ir.depth.limit}, 0, -1${ir.slash ? '; p.conf = 0' : ''}${ir.calls ? '; p.cfmOn = 2' : ''} }${ir.calls ? ' // (calls are kept by a budget moved: a new one ends it, cfmMay)' : ''}
`;
  if (ir.depth.sites === 0 && !recovery) return reset;
  return `${reset}// deep: the slow path of the nesting limit's count (w levels entered, the budget ran out): more
// budget within the limit (a document's site), else past it: nothing entered, every later entry fails.
// Never inlined: cold, and a site's cost to Go's inliner is then the call's, not this body's.
//go:noinline
func (p *cursor) deep(w int) bool {
${ir.calls ? '\tif p.cfmDeep() { return true }\n' : ''}\tif p.bud+p.room >= 0 { k := p.room; if k > ${deepQuant(ir)} { k = ${deepQuant(ir)} }; p.bud += k; p.room -= k; return true }
\tp.bud += w
\tif p.deepAt < 0 { p.deepAt = p.pos; p.bud -= ${DEPTH_STICKY} }
\treturn false
}
${goLibFn('dec', `// dec / leave: a level around a counted call site (levelGo: \`(p.dec() || p.deep(1))\` then
// the call, then leave; a Pratt rule's sites call lvOutGo's methods instead).
func (p *cursor) dec() bool { p.bud--; return p.bud >= 0 }
`)}${goLibFn('leave', 'func (p *cursor) leave(ok bool) bool { p.bud++; return ok }\n')}`;
}
// A counted call site (parser-ir.ts DepthPlan) as one level: a boolean call (the step lowering's)
// as an expression; a call of a node (int32: -1 none; or spanned, bool) as the declaration of its
// results, the failure's when the level is refused (past the limit: the call is not made). The
// entry is spelled at the site, `p.dec() || p.deep(1)`, not as one method: a method holding the
// call of deep costs Go's inliner more than the 20 it allows inside a big function (and its
// closures), where it was then called out of line; dec and leave cost a few each.
const enterGo = (): string => `(p.${goLib('dec')}() || p.deep(1))`;
// A kept call (k: its key) that finds the budget spent is made or answered by callOn, which leaves what it came to in cfmOk.
const levelGo = (call: string, k: string | null = null): string => (k === null ? `(${enterGo()} && p.${goLib('leave')}(${call}))` : `((p.${goLib('dec')}() || p.${goLib('callOn')}(${k})) && p.${goLib('leave')}(${call}) || p.cfmOk && p.callOk())`);
// The first key of a kept call made on the engine e (its receiver: recv), null: not kept.
function keyGo(recv: string, e: GoEngine, to: CallTo): number | null {
  const k = keptCall(KEPT_GO, to);
  if (k === null) return null;
  const { kind, rule, recognized } = k.run, bp = `k & ${OP_ROW.bpMask}`, runs = KEPT_GO!.runs;
  if (!runs.has(recv)) runs.set(recv, []);
  // (one id for a call on every receiver: a record the cursor's recognizer made answers an engine's call of it)
  runs.get(recv)![k.id] = kind === 'rule' ? (recognized ? `p.rec${rule}()` : `p.parse${rule}${e.w}()`) : kind === 'power' ? (recognized ? e.bpFound(rule, bp) : `p.bp${e.w}_${rule}(${bp})`)
    : recognized ? e.template(rule) : `p.matchTemplate${kind === 'cooked' ? 'Ck' : ''}${e.w}_${rule}()`;
  return k.key;
}
// What candmemo.algo.ts KEPT CALLS asks of a receiver. The cursor's recognizers build nothing and touch no engine's flags (4: a record of theirs).
function keptRuntimeGo(ir: ParserIR, recv: string): string {
  const K = KEPT_GO;
  if (K === null) return '';
  const on = recv === 'cursor', W = recv === 'parserW', S = Math.log2(OP_ROW.bpMask + 1), state = !on && K.state, runs = K.runs.get(recv) ?? [];
  const cases = runs.flatMap((x, id) => (x === undefined ? [] : [`\tcase ${id}: ${id & 1 ? `return ${x}` : W ? `n, ok := ${x}; p.kn = n; return ok` : `n := ${x}; p.kn = n; return n >= 0`}\n`])).join('');
  return `
// callRun runs a kept call (kept-calls.ts) by its key${on ? '' : ', its node in kn; kh: the nodes of the records'}.
func (p *${recv}) callRun(k int) bool {
	switch k >> ${S} {
${cases}	}
	return false
}
func (p *${recv}) callKeep(r int, ok bool) int {
	f := ${on ? 4 : 0}
	if ok { f |= 1 }
${on ? '' : `	if ok && (p.cfmRGet(r, 1)-${ir.failMemo.n})>>${S}&1 == 0 {
		for len(p.kh) <= r { p.kh = append(p.kh, p.kn) }
		p.kh[r] = p.kn
		${W ? 'p.keepFloor()' : 'p.koN, p.koK = len(p.nodes), len(p.kids)'}
	}
`}${state ? '	if p.capped { f |= 2 }\n' : ''}	return f${state ? ' | int(p.form)<<3' : ''}
}
func (p *${recv}) callTake(r, f int) bool {
${state ? '	if f&4 == 0 { p.capped, p.form = f&2 != 0, uint8(f>>3) }\n' : ''}${on ? '' : '	if f&1 != 0 && r < len(p.kh) { p.kn = p.kh[r] }\n'}	return f&1 != 0
}
// callB: a kept call whose budget is spent${on ? '' : ', its node pushed; callN: its node'}. callOn: levelGo.
//go:noinline
func (p *${recv}) callB(k int) bool {
	${on ? 'return p.cfmCall(k)' : `if !p.cfmCall(k) { return false }
	if k>>${S}&1 == 0${W ? ' && p.kn.present' : ''} { p.scratch = append(p.scratch, p.kn${W ? '.h' : ''}) }
	return true`}
}
${on || !goNeed('callN') ? '' : `//go:noinline
func (p *${recv}) callN(k int) ${W ? '(spanned, bool)' : 'int32'} {
	if !p.cfmCall(k) { return ${W ? 'spanned{}, false' : '-1'} }
	return p.kn${W ? ', true' : ''}
}
`}${goLibFn('callOn', `//go:noinline
func (p *${recv}) callOn(k int) bool {
	if p.cfmOn != 1 { return p.deep(1) }
	p.cfmOk = p.callB(k)
	return false
}
`)}${on ? `${goLibFn('callOn', 'func (p *cursor) callOk() bool { p.cfmOk = false; return true }\n')}func (p *cursor) callDrop() {}
` : ''}${emitCandMemoFamily(goLoweringFor('p', recv), ir, [], false, KEPT_ON_RECV)}${W ? `// keepBuilder is the builder while calls are kept: it restores no node that is kept (both numbers of a checkpoint grow with what is built).
type keepBuilder struct { Builder; n, k int }
func (b *keepBuilder) Restore(n, k int) { b.Builder.Restore(max(n, b.n), max(k, b.k)) }
func (p *parserW) keepFloor() {
	b, is := p.b.(*keepBuilder)
	if !is { b = &keepBuilder{Builder: p.b}; p.b = b }
	b.n, b.k = b.Checkpoint()
}
` : ''}`;
}
// The algorithms that run a call: printed for each receiver, as what they run is the receiver's.
const KEPT_ON_RECV = ['cfmCall', 'cfmKept'];
// A Pratt rule's counted call sites (its nud and led arms, the closures in them, its operand calls:
// the prefix operator's operand, a binary operator's right side where its row's lv bit is set,
// binRhsCounted) count out of line: one never-inlined method per distinct call (lvOutGo), so a site
// is one call, as on a grammar without the limit. Why: Go's inliner calls a function of more than
// 5000 nodes 'big' and inlines nothing above cost 20 into it, and inline levels pushed the builder
// engine's nud of typescript's Expr over that line (its token helpers takeW / tokW / peek /
// secondIn then became calls: measured +3.8% of a parse); the closures of the arms likewise
// crossed the inline budget of 80. A site inside a closure (a body of star / opt / sep, an ordered
// choice: goSteps' inner) counts out of line too, for the same budget of 80: inline, a closure that
// was inlined grew (its frame, its spills), and a copy Go compiled of it out of line called dec and
// leave as two calls. The rule functions' own sites stay inline (levelGo).
// call: the call over `p` of its argument (arg: a local of the site, passed as the method's
// parameter `a`; none: a call without one); ty: its result type; past the limit the call is not
// made and the result is the failure's.
let goLvFns = new Map<string, { name: string; text: string }>();
let goCmFns = new Map<string, { name: string; text: string }>();
let goPathFns = new Map<string, { name: string; text: string }>();
type LvTyGo = 'bool' | 'int32' | '(spanned, bool)';
const failGo = (ty: LvTyGo): string => (ty === 'bool' ? 'false' : ty === 'int32' ? '-1' : 'spanned{}, false');
// k: the key of a kept call (with an argument, the key of its power 0), which finds the budget spent.
const lvOutGo = (recv: string, ty: LvTyGo, call: (a: string) => string, arg?: string, k: string | null = null): string => {
  const c = call('a'), key = `${recv}\0${ty}\0${c}\0${arg === undefined ? 0 : 1}\0${k}`;
  let f = goLvFns.get(key);
  if (!f) {
    const name = `lv${goLvFns.size}`;
    const body = ty === '(spanned, bool)' ? `n, ok := ${c}; p.bud++; return n, ok` : `r := ${c}; p.bud++; return r`;
    f = { name, text: `//go:noinline\nfunc (p *${recv}) ${name}(${arg === undefined ? '' : 'a int'}) ${ty} { if !p.${goLib('dec')}()${k === null ? ` && !p.deep(1) { return ${failGo(ty)} }` : ` { return p.${goLib(ty === 'bool' ? 'callB' : 'callN')}(${k}${arg === undefined ? '' : '+a'}) }`}; ${body} }\n` };
    goLvFns.set(key, f);
  }
  return `p.${f.name}(${arg ?? ''})`;
};
const lvDeclGo = (recv: string, on: true | undefined, names: string, ty: LvTyGo, call: (a: string) => string, arg?: string, k: string | null = null): string =>
  `\t\t${names} := ${on ? lvOutGo(recv, ty, call, arg, k) : call(arg ?? '')}`;
// A binary operator's right operand: a level only where the operator row's lv bit is set (binRhsCounted).
const lvBinDeclGo = (recv: string, on: true | undefined, names: string, ty: LvTyGo, call: (a: string) => string, arg: string, k: string | null = null): string =>
  on ? `\t\t${names} := ${ty === 'int32' ? 'int32(-1)' : failGo(ty)}\n\t\tif row&${OP_ROW.lv} == 0 { ${names} = ${call(arg)} } else { ${names} = ${lvOutGo(recv, ty, call, arg, k)} }` : `\t\t${names} := ${call(arg)}`;
// The slash trail's state (trail.algo.ts; a grammar with slash forms), on the cursor both engines embed.
// (st, the document's row table, is set once on a Doc's engine (newDocCst), never in parse: a pointer into the
// engine taken there moved a one-shot parse's engine to the heap, as a cursor pointer in the lexer's stacks did;
// the lexer reads the log slice instead. With slash forms parseText reads the tokens before a lex error: lexEnd.)
// Its fields: lg, the log (a demand per entry, offset * 2 + form; the lexer reads it: rxLc); lgAny, a demand made in
// this parse; tx, the text the parse reads (a demand relexes it); lxBad, the list stops at a lex error and the parse reads the tokens before it (set by the entry: a strict
// lex's error leaves the tokens before it, the parse demanding forms that may lex); lxK, that error (a parse that demands no form ends with it, not lexing again); lxE, the text's lex error in
// the forms the last parse demanded (lexEnd; nil: it lexes); rlx, the relexes made (rbCapped: whether the list
// changed under its cap); st, the document's row table (an adopting parse stops adopting at its first demand, and
// siteTab.dem keeps none of its rows: they are over a stream the document's lists are not); cf, the whole list while
// a capped operand reads a prefix of it, cc the innermost cap's offset (-1: none open; capOpen / capClose: the
// prefix before token i, and after it the same list where no demand relexed it (rlx), else the whole new list, or
// it cut again at the outer cap); tot, the list is a total lex's (a demand there lexes the whole
// text totally again); lgi, the id of each entry of the log (gid, the last given: recovery-family.ts enGen). A Doc of a text whose lex fails parses the tokens before the
// error, as Parse does; its error is the lex's in the forms the parse demanded, its lists stay empty.
const trailFieldsGo = (ir: ParserIR, recovery: boolean): string => `\tlg []int // the trail's log (trail.algo.ts)
\tlgAny bool${REC_ROWS_GO ? '\n\tsoftIn bool // parse reads the total lex\'s tokens of a text it found an error in' : ''}
\ttx string
\tlxBad bool
\tlxE, lxK *lexErr${relexCuts(ir) ? '\n\tcutAsk, cutOpen bool' : ''}
\trlx int
\tgm, mt []alignMeta // the states and long readers of a document's list (gm, gl), and the parse's own from its first demand on (mt, ml)
\tgl, ml []int
${SITES ? '\tst *siteTab\n' : ''}${hasRebind(ir) ? '\tcf []Tok\n\tcc int\n' : ''}${recovery ? '\ttot bool // the list is a total lex\'s\n\tkp []keptToks\n\tkl []int\n\tkg int' + (hasMend(ir) ? '\n\tmd bool // the recovering parse reads the mending lex (mend-family.ts), which goes back at went\n\twent []int' : '') + '\n\tlgi []int\n\tgid int\n\tlim *lexErr // set where a list a demand lexed has too many tokens (tooMany)\n' : ''}`;
// The trail's externs (trail.algo.ts) and the parse's edges, in Go (the family's receiver is `cu`: the
// algorithm names a local p). In a document's parse a demand relexes a window (winLex: the document's own step over
// copies of its states and long readers); in any other, or where the window meets a lex error, the WHOLE text with the
// log (the stream is a pure function of text and log, so the two are equal); the prefix and suffix
// it returns are the old and new lists' common ends. The relex's list is new (never a document's or a
// builder's buffer), a whole one's with its slash list. A re-bind's capped operand reads a prefix of the list (rbCapped):
// a demand there relexes the whole list (cf) and cuts it again at the innermost cap's offset (cc; capCut, given the whole list: it keeps that as cf);
// a cut list's common suffix with the old is none. toksNew: the caches by token index start again.
// lgOpen / lexEnd: a parse's start (its text) and end (lxE: the text's lex error in the forms it demanded,
// nil where those lex; the demands at or past where it ended read no token it took and are undone first, as a
// candidate's are; the log emptied: the lexer reads it only in a parse).
// Whether the emission checks each re-lex (trail.algo.ts `verify`; set by emitParser).
let TRAIL_VERIFY = false;
function trailRuntimeGo(ir: ParserIR, recovery: boolean, guessFn: string): string {
  const rb = hasRebind(ir), sk = hasSlashSkips(ir), tf = tplCookedUsed(ir), mend = recovery && hasMend(ir);
  // the text's tokens in the forms of the log: the mending lex's in a recovering parse that reads it (md)
  const lexLg = (lg: string, tot: string): string => (mend ? `p.lexT(${lg}, ${tot})` : `lexIntoAll(p.tx, nil, &${goStacks(ir, 'p.goal', `lg: ${lg}`)}, ${tot})`);
  return `${mend ? `func (p *cursor) lexT(lg []int, tot bool) ([]Tok, *lexErr) { if p.md { t, _, _ := mendToks(p.tx${gwGo(ir, 'p.goal')}, &logView{lg: lg}, false, p.went); return t, nil }; return lexIntoAll(p.tx, nil, &${goStacks(ir, 'p.goal', 'lg: lg')}, tot) }
` : ''}${recovery ? `func (p *cursor) enGen() int { if len(p.lg) == 0 { return 0 }; return p.lgi[len(p.lg)-1] }
func (p *cursor) enOff(i int) int { l := p.toks; ${rb ? 'if p.cc >= 0 { l = p.cf; for _, h := range p.hid { if i >= 0 && i < len(l) && h.at == &l[i] { return int(h.t.Off) } } }; ' : ''}if i < 0 { return -1 }; if i < len(l) { return int(l[i].Off) }; return 2147483647 }
func (p *cursor) enAt(o int) int { a, b := 0, len(p.toks); for a < b { m := (a + b) >> 1; if int(p.toks[m].Off) < o { a = m + 1 } else { b = m } }; return a }
func (p *cursor) lgGen(m int) int { if m == 0 { return 0 }; return p.lgi[m-1] }
func (p *cursor) kpGen(e int) int { return p.kp[e].g }
func (p *cursor) kpOld(m, _, _ int) { t, _ := ${lexLg('p.lg[:m:m]', 'p.tot')}; p.kp = append(p.kp, keptToks{0, append([]int(nil), p.lg[:m]...), p.lgGen(m), t}) }
func (p *cursor) kpToks(e int) int { return len(p.kp[e].t) }
func (p *cursor) kpTok(e, i int) int { return int(p.kp[e].t[i].Off) }
` : ''}func (p *cursor) lgLen() int { return len(p.lg) }${recovery ? '\nfunc (p *cursor) lgNow() int { return len(p.lg) }' : ''}
func (p *cursor) lgAt(k int) int { return p.lg[k] }
func (p *cursor) lgSet(k, v int) { p.lg[k] = v${recovery ? '; p.gid++; p.lgi[k] = p.gid' : ''} }
${relexCuts(ir) ? `// Not an error of the text: an edit's lexing stopped here, where the parser has refused the text already.
func cutOff(e *lexErr) bool { return e != nil && e.Kind == ${E_CUT} }
func (p *cursor) cutEnd() bool { return cutOff(p.lxK) }${TRAIL_VERIFY ? `
// Such a list is no claim about the text's error: it is the text's first tokens, in the lexer's own reading (a demand made over it re-lexed nothing).
func (p *cursor) cutCheck() {
	t, _ := lexInto(p.tx, nil, &${goStacks(ir, 'p.goal', 'lg: nil')})
	for i := range p.toks { if i >= len(t) || t[i] != p.toks[i] { panic("a kept lexer error: the tokens of a text cut there are not the first of the text") } }
}` : ''}` : 'func (p *cursor) cutEnd() bool { return false }'}
func (p *cursor) lgPush(v int) { ${relexCuts(ir) ? 'if p.cutEnd() { p.cutAsk = true; p.lg = append(p.lg, v); return }; ' : ''}if !p.lgAny { p.lgAny = true${SITES ? '; if p.st != nil { p.st.ob, p.st.dem = nil, true }' : ''} }; p.lg = append(p.lg, v)${recovery ? '; p.gid++; p.lgi = append(p.lgi[:len(p.lg)-1], p.gid)' : ''} }
func (p *cursor) lgCut(n int) { p.lg = p.lg[:n] }
${ir.elements?.signature ? `func (p *cursor) lgSig(o int) int { v, re := ${guessFn}(p.tx, o); k := p.pos; for k < len(p.toks) && int(p.toks[k].Off) < re { k++ }; if k >= p.maxLook { p.maxLook = k + 1 };${STAY_GO ? ' p.sigAsk = true;' : ''} return v }\n` : ''}func (p *cursor) relexWin(o int) (int, int) {
${relexCuts(ir) ? '\tif p.cutEnd() { return len(p.toks), 0 }\n' : ''}${rb ? '\tcut := p.cc >= 0; for len(p.hid) > 0 { p.show() }\n' : ''}${recovery ? `\t// (the failure registers are token indices: mapped by the offset they stood at)\n\tdpo${tf ? ', tfo' : ''} := p.enOff(p.deepAt)${tf ? ', p.enOff(p.tfEnd-1)' : ''}\n` : ''}${rb ? '\tif cut { p.toks = p.cf }\n' : ''}${recovery ? `\tif p.tot {
\t\tq := p.relexKept(); p.rlx++
\t\tif p.deepAt >= 0 { p.deepAt = p.enAt(dpo) }${tf ? '; if p.tfEnd > 0 { p.tfEnd = p.enAt(tfo) + 1 }' : ''}
${rb ? '\t\tif cut { p.toks = p.capCut(p.toks) }\n' : ''}\t\tp.toksNew()
\t\treturn q, 0
\t}
` : ''}\tu := p.toks\n\tt, q, r := p.winLex(o)
${sk ? '\tvar sl []int32\n' : ''}\tif t == nil {
\t\tstk := ${goStacks(ir, 'p.goal', 'lg: p.lg')}
\t\tvar err *lexErr
\t\tt, err = lexIntoAll(p.tx, nil, &stk${recovery ? ', false' : ''})
\t\tfor q < len(u) && q < len(t) && u[q] == t[q] { q++ }
\t\tif err != nil { p.lxBad = true } else { for r < len(u)-q && r < len(t)-q && u[len(u)-1-r] == t[len(t)-1-r] { r++ } }${sk ? '\n\t\tsl = stk.sl' : ''}
\t}
\tp.setToks(t); p.rlx++${recovery ? '\n\tp.kp = append(p.kp, keptToks{0, nil, p.kg, u}); p.kg = p.enGen(); p.kpTrim() // (HELD EXTENTS: a strict parse leaves whole lists, the first included: in the first run of parseTotal it is that of a total lex, and a text rejected there is parsed again)' : ''}
${recovery ? `\tif p.deepAt >= 0 { p.deepAt = p.enAt(dpo) }${tf ? '; if p.tfEnd > 0 { p.tfEnd = p.enAt(tfo) + 1 }' : ''}\n` : ''}${rb ? '\tif cut { p.toks, r = p.capCut(p.toks), 0 }\n' : ''}\tp.toksNew()${sk ? '; if sl != nil { p.sl, p.slOk = sl, true }' : ''}
\treturn q, r
}
// winLex: the live list relexed over a window at o (a new list, with room for the end token, and its common ends with the live one); nil: this
// parse has no states.
func (p *cursor) winLex(o int) (t []Tok, q, r int) {
\tif p.gm == nil { return }
\tif p.mt == nil { p.mt, p.ml = append(p.mt, p.gm...), append(p.ml, p.gl...) }
${TRAIL_VERIFY ? `\tif len(p.mt) != len(p.toks) { panic("the lexer states are not one per token") }\n` : ''}\tvar err *lexErr
\tp.mt, t, p.ml, _, q, r, _, err, _ = windowRelexStep(p.tx, p.mt, append(make([]Tok, 0, max(len(p.toks)+8, len(p.te))), p.toks...), p.ml, p.tx, o, o+1, "/", false${relexCuts(ir) ? ', 0, false' : ''}, &logView{lg: p.lg}${gwGo(ir, 'p.goal')})
\tif err != nil { p.gm = nil; return nil, 0, 0 }
\treturn
}
${recovery ? `// The kept lists of a total parse (trail.algo.ts relexKept); kl: the log the live list was lexed in.
type keptToks struct { o int; l []int; g int; t []Tok }
func (p *cursor) kpEnd() { p.kp, p.kl, p.kg = nil, nil, 0 }
func (p *cursor) rxNone(pos int) bool {
	if !p.tot { return false }
	src := p.tx
${goBlock(goTarget.shared.scanInline(ir, ir.slash!.regex, { s: 'src', p: 'pos', out: 'e' })).join('\n')}
	return e < 0
}
func (p *cursor) kpCount() int { return len(p.kp) }
func (p *cursor) kpOff(e int) int { return p.kp[e].o }
func (p *cursor) kpSum() int { n := 0; for _, x := range p.kp { n += len(x.t) }; return n }
func (p *cursor) kpLen(e int) int { if e < 0 { return len(p.kl) }; return len(p.kp[e].l) }
func (p *cursor) kpAt(e, k int) int { if e < 0 { return p.kl[k] }; return p.kp[e].l[k] }
func (p *cursor) kpKeep(o, i int) { p.kp = append(p.kp, keptToks{o, p.kl, p.kg, append([]Tok(nil), p.toks[i:]...)}) }
func (p *cursor) kpTake(e, c int) {
	t := make([]Tok, 0, max(c+len(p.kp[e].t)+1, len(p.te))); t = append(t, p.toks[:c]...); p.setToks(append(t, p.kp[e].t...))
	p.kp = append(append([]keptToks(nil), p.kp[:e]...), p.kp[e+1:]...)
}
func (p *cursor) kpLex() int { u, q := p.toks, 0; t, _ := ${lexLg('p.lg', 'true')}; p.setToks(t); for q < len(u) && q < len(p.toks) && u[q] == p.toks[q] { q++ }; return q }
func (p *cursor) kpSame(i int) int { t, q := p.kp[len(p.kp)-1].t, i; for q < len(p.toks) && q-i < len(t) && p.toks[q] == t[q-i] { q++ }; return q }
func (p *cursor) kpNow() { p.kl, p.kg = append([]int(nil), p.lg...), p.enGen() }
func (p *cursor) kpCut() { p.kp = append([]keptToks(nil), p.kp[1:]...) }
${TRAIL_VERIFY ? `func (p *cursor) kpCheck() { t, _ := ${lexLg('p.lg', 'true')}; if len(t) != len(p.toks) { panic("a kept token list is not what the text lexes to") }; for i := range t { if t[i] != p.toks[i] { panic("a kept token list is not what the text lexes to") } } }\n` : ''}` : ''}func (p *cursor) toksNew() {${rb ? ' p.rbmNew();' : ''}${hasBracketCells(ir) ? ` p.${goLib('bmOpen')}();` : ''}${sk ? ' p.slLo, p.slHi, p.slRan, p.slOk = 0, 0, 0, false' : ''} }
${rb ? `func (p *cursor) capCut(full []Tok) []Tok { p.cf, p.toks = full, full; k := p.rbAt(p.cc); p.hide(k); return full[:k] }
func (p *cursor) capOpen(i int) (full []Tok, c, r int) { full, c, r = p.toks, p.cc, p.rlx; if c < 0 { p.cf = full }; p.cc = p.rbOff(i); p.hide(i); p.toks = full[:i]; return }
func (p *cursor) capClose(full []Tok, c, r int) { p.cc = c; p.show(); if p.rlx == r { p.toks = full } else if c < 0 { p.toks = p.cf } else { p.toks = p.capCut(p.cf) } }
` : ''}func (p *cursor) lgConflict(o int) { if p.deepAt < 0 { k := 0; for k < len(p.toks) && int(p.toks[k].Off) < o { k++ }; p.deepAt = k; p.bud -= ${DEPTH_STICKY}; p.conf = 1 } }
func (p *cursor) lgOpen(src string) { p.tx, p.lg, p.lgAny = src, p.lg[:0], false${rb ? '; p.cc = -1' : ''}${recovery ? '; p.tot = false; p.kpEnd()' : ''} }
func (p *cursor) lexEnd() bool { p.settle(0, 0);${relexCuts(ir) ? ' if p.cutEnd() { p.cutOpen, p.cutAsk = p.cutAsk || max(p.pos, p.lookEnd()) >= len(p.toks), false };' : ''}${recovery ? ' p.kpEnd();' : ''}${sk ? ' p.slOk = false;' : ''} p.lxE = nil; if p.lxBad { p.lxBad = false; if p.lxK != nil && !p.lgAny { p.lxE = p.lxK } else { _, p.lxE = lexInto(p.tx, nil, &${goStacks(ir, 'p.goal', 'lg: p.lg')}) }${TRAIL_VERIFY ? `; ${relexCuts(ir) ? 'if cutOff(p.lxE) { p.cutCheck() } else ' : ''}if _, e := lexInto(p.tx, nil, &${goStacks(ir, 'p.goal', 'lg: p.lg')}); (e == nil) != (p.lxE == nil) || e != nil && *e != *p.lxE { panic("a kept lexer error is not the one its text gives") }` : ''} }; p.lxK = nil; if f := tooMany(p.toks); f != nil { p.lxE = f }; p.lg = p.lg[:0]; return p.lxE == nil }`;
}
// Whether token i, in t, is a slash token (cursor-family.ts slashToks).
const slashToksGo = (ir: ParserIR, ids: LexIdPlan, guessFn: string): string => slashTokTest(ir, ids, { tok: (k, f) => `${k === 0 ? 't' : `p.toks[i-${k}]`}.${f === 'kid' ? 'Kid' : 'Lid'}`, eq: '==', room: 'i > 2', guess: `func() bool { v, _ := ${guessFn}(p.tx, int(t.Off)); return v > 0 }()` });
function cursorGo(ir: ParserIR, ids: LexIdPlan, guessFn: string, recovery: boolean, backOutside = true): string {
  // The cursor-only recognizers record what they call before the recognize helpers are printed (goLib).
  const own = `${lookFnsR(ir, ids, CURSOR_GO, true)}${sharedFnsR(ir, ids, CURSOR_GO, true)}${ir.rules.filter((r) => ir.forms.cursorOnly.rules.includes(r.name)).map((r) => ruleR(r as RdRule, ids, CURSOR_GO, ir) + '\n').join('')}${ir.rules.filter((r): r is RdRule => r.kind === 'rd' && r.pick !== undefined && ir.forms.buildRules.includes(r.name)).map((r) => pickFnGo(r, ids) + '\n').join('')}`;
  return `${GOALS ? goalsGo(ir) : ''}type cursor struct {
\ttoks []Tok
\tte []Tok // toks with end tokens behind it, up to the longest list of this parse and one: the token at pos is read here (setToks)
${hasRebind(ir) ? '\thid []hidTok // the tokens hidden by the capped stretches that are open (hide)\n' : ''}\tpos, maxLook int
${keepsReach(ir) ? '\tfs []int32 // reachIn\n\tcfmReach int\n\tlooking int // the lookaheads open (candmemo.algo.ts HOW FAR)\n' : ''}${PLACE ? '\tfar int // the furthest position held (back)\n\teok bool // whether the last parse matched its entry rule\n' : ''}${PLACE && hasFollowSteps(ir) ? '\tplacing int // in a run for the place of an error more than 0 (place, opened)\n' : ''}${PLACE && ir.entries ? '\tbegan Entry // that rule\n' : ''}\tpeekEnd int // one past the token of the latest peek (see back)
${TOTAL_GO && endsLoops(ir) ? '\trepairs bool // a broken text is being recovered (parser-ir.ts binaryForms `strict`)\n' : ''}${hasNudCuts(ir) ? '\tcutHit bool // a commit point reached (cursor.algo.ts cutAt; parser-ir.ts PrattRule.nudCut)\n' : ''}${STAY_GO && ir.elements?.signature ? '\tsigAsk bool // lgSig answered from the text: an edit inside a token may change the answer (TotalDoc.stay)\n' : ''}${hasSlashSkips(ir) ? '\tsl []int32 // the slash tokens\' indices (cursor.algo.ts slAt), the lexer\'s where slOk, else made from toks when asked (slLen)\n\tslOk bool\n\tslLo, slHi, slRan int // the stretch between them (cursor.algo.ts slashIn, slashSeek)\n' : ''}${ir.slash ? trailFieldsGo(ir, recovery) : ''}\tctx uint8 // the context word in force (a bit per context parameter; see parser-ir.ts's context word)${G('\n\tgoal Goal // the goal the parse begins in (enterGoal)')}${G('\n\tgw  uint8 // the goal word (enterGoal)')}
\tbud, room, deepAt int // the nesting limit (parser-ir.ts DepthPlan; target-ts.ts depthRuntimeTs): levels left before the slow path, levels past them, the token where the first entry past the limit began (-1: none)${ir.slash ? '\n\tconf int // 1: the parse stopped at deepAt for a slash read in two forms (lgConflict), 0: at the nesting limit' : ''}
${hasFailMemo(ir) ? `\tcfmStore // the failure memo (candmemo-family.ts): its store, kept from parse to parse where the engine is\n${ir.calls ? '\tcfmOk bool // what a kept call came to (callOn)\n' : ''}${goNeed('cfmTry') ? '\tcfmMl int // cfmTry\n' : ''}\tcfmHi${ir.failMemo.n > 0 ? ', cfmFar, cfmSeen' : ''}${hasSharedStart(ir) ? ', cfmStart' : ''}${hasRebind(ir) ? ', cfmOff' : ''}${ir.calls ? ', cfmOn, cfmGone, cfmLow, cfmR' : ''}${ir.slash ? ', cfmLn, cfmLs' : ''} int // one past the furthest start kept this run, the furthest place a failed site stopped${hasRebind(ir) ? ', the re-bind caps open' : ''}${ir.slash ? ', the log\'s state as last asked' : ''}\n` : ''}${hasRebind(ir) ? '\trbm []int32 // rbLed\'s memo (rebind-family.ts), 5 per (token, site)\n\trbmDepth, rbmEpoch, rbmCap int // rbLed\'s calls open, the epoch of the outermost, the capped operands open\n' : ''}${tplCookedUsed(ir) && recovery ? '\ttfEnd, tq int // one past the farthest template piece a `cooked` reference refused (0: none), and the backslash it refused at (rejectDiag)\n' : ''}${ir.container ? '\tmk int // a markup container\'s element-name register: its name token\'s index (parser-ir.ts MkOp)\n' : ''}${hasBracketCells(ir) ? '\tbm, bmLog []int32 // the bracket matches\' cells and the ones written since bmOpen (cursor.algo.ts bmAt)\n\tbmNone int // the shortest token count a -1 cell was written over (bmOpen: none yet)\n' : ''}${memoFieldsGo(ir)}}
${memoHelpersGo(ir)}
${depthRuntimeGo(ir, recovery)}${[...goLvFns.values(), ...goCmFns.values(), ...goPathFns.values()].map((f) => f.text).join('')}
// endTok stands behind the last token of a parser's list (cursor-family.ts END_TOKEN): every test of it fails.
func endTok() Tok { return Tok{Off: ${END_TOKEN.off}, End: ${END_TOKEN.end}, Kid: ${END_TOKEN.kid}, Lid: ${END_TOKEN.lid}, Nl: ${END_TOKEN.nl}${ir.indent ? `, Fl: ${END_TOKEN.fl}` : ''}} }
// endRoom is t with room behind it for the end token (a document's list, so that a keystroke does not move it).
func endRoom(t []Tok) []Tok { return append(t, endTok())[:len(t)] }
// setToks makes t the parser's list: the only way it is changed (a capped stretch, a window on the list, aside: hide).
func (p *cursor) setToks(t []Tok) {
\te := t
\tfor n := max(len(t)+1, len(p.te)); len(e) < n; { e = append(e, endTok()) }
\tp.toks, p.te = e[:len(t)], e
}
${goNeed('matchLitR') || goNeed('matchTokR') ? 'func (p *cursor) here() *Tok { return &p.te[p.pos] }\n' : ''}${hasRebind(ir) ? `// A capped stretch reads the list as if it ended before token k: the end token stands in k's place until show puts it back.
type hidTok struct { at *Tok; t Tok }
func (p *cursor) hide(k int) { at := &p.te[k]; p.hid = append(p.hid, hidTok{at, *at}); *at = endTok() }
func (p *cursor) show() { n := len(p.hid) - 1; *p.hid[n].at = p.hid[n].t; p.hid = p.hid[:n] }
` : ''}func (p *cursor) peek() *Tok {
\tp.peekEnd = p.pos + 1
\treturn &p.te[p.pos]
}
${emitCursorFamily(CURSOR_LOWERING_GO(), (f) => (f === 'back' && (backOutside || /\.back\(/.test(own))) || f === 'lookReset' || (f === 'lookEnd' && (recovery || SITES || relexCuts(ir))) || ((f === 'adjacent' || f === 'follow' || f === 'closeAt' || f === 'closesBefore' || f === 'bmScan' || f === 'cutAt') && goNeed(f)) || ((f === 'slashIn' || f === 'slashFrom' || f === 'slashSeek') && slashSkipsGo(ir)) || PLACE && (f === 'lookEnd' || f === 'opened' && goNeed('follow') || (f === 'untake' || f === 'unread') && goNeed(f)), !!ir.slash, true, PLACE)}${PLACE ? placeCellsGo(ir, ids) : ''}${slashSkipsGo(ir) ? `\nfunc (p *cursor) slAt(k int) int { return int(p.sl[k]) }\nfunc (p *cursor) slHas() bool { return p.slOk }\nfunc (p *cursor) slashTok(i int) bool { t := &p.toks[i]; return ${slashToksGo(ir, ids, guessFn)} }\nfunc (p *cursor) slLen() int {\n\tif !p.slOk { p.sl = p.sl[:0]; for i := range p.toks { if p.slashTok(i) { p.sl = append(p.sl, int32(i)) } }; p.slOk = true }\n\treturn len(p.sl)\n}` : ''}${ir.slash ? `\n${trailRuntimeGo(ir, recovery, guessFn)}\n${emitTrailFamily(goLoweringFor('cu', 'cursor'), hasFailMemo(ir), (f) => !LEXER_TRAIL(f) && (f === 'lgBack' ? goNeed(f) : recovery || !['wonOf', 'won', 'ended'].includes(f) || goNeed(f === 'wonOf' ? 'won' : f)), false, TRAIL_VERIFY, recovery, ir.elements?.signature != null)}${TRAIL_VERIFY ? `\nfunc (cu *cursor) lgMoved(o int) { panic(fmt.Sprintf("a re-lexed slash changed a token before it, at offset %d", o)) }` : ''}` : ''}
${goLibFn('ahead', `func (p *cursor) ahead(k int, is bool) bool { return inTokenSet(k, p.peek()) == is }
`)}${goLibFn('ctxWord', `// ctxWord: whether the next token is a word the context in force reserves; outside every context it reads nothing.
func (p *cursor) ctxWord() bool { if p.ctx&${ctxWordBits(ir)} == 0 { return false }; return inCtxWords(p.ctx, p.peek()) }
`)}${goLibFn('secondIn', `// secondIn: whether the token after the current one is in tokenSets[k] (a candidate's SECOND guard).
func (p *cursor) secondIn(k int) bool { i := p.pos + 1; if i >= p.maxLook { p.maxLook = i + 1 }; return i < len(p.toks) && inTokenSet(k, &p.toks[i]) }
`)}${goLibFn('nthIn', `// nthIn: whether the token n after the current one is in tokenSets[k] (Guard.paths).
func (p *cursor) nthIn(n int, k int) bool { i := p.pos + n; if i >= p.maxLook { p.maxLook = i + 1 }; return i < len(p.toks) && inTokenSet(k, &p.toks[i]) }
`)}${goLibFn('followIn', `// followIn: whether token i is in tokenSets[k] (the bracket check's follow, cursor.algo.ts).
func (p *cursor) followIn(k int, i int) bool { return inTokenSet(k, &p.toks[i]) }
`)}${goLibFn('bmOpen', `// bmOpen: the bracket matches' cells opened over the tokens (cursor.algo.ts bmAt): the ones the last
// parse wrote cleared, so it costs what that parse found, not the token count. A cursor made afresh
// is given its workspace's cells (none for a parse with no workspace) and opens them.
func (p *cursor) bmOpen() { for _, j := range p.bmLog { p.bm[j] = 0 }; p.bmLog = p.bmLog[:0]; p.bmNone = 0x7fffffff }
`)}${goLibFn('bmAt', `func (p *cursor) bmAt(i int) int { if i < len(p.bm) { return int(p.bm[i]) }; return 0 }
`)}${goLibFn('bmPut', `func (p *cursor) bmPut(i int, v int) {
\tif i >= len(p.bm) { p.bmGrow(i) }
\tif p.bm[i] == 0 { p.bmLog = append(p.bmLog, int32(i)) }
\tp.bm[i] = int32(v)
}
// (out of line: bmPut stays within Go's inline budget)
//go:noinline
func (p *cursor) bmGrow(i int) {
\tg := make([]int32, max(i+1, len(p.toks), 2*len(p.bm)))
\tcopy(g, p.bm)
\tp.bm = g
}
`)}${goLibFn('bmNoneOk', `func (p *cursor) bmNoneOk() bool { return len(p.toks) <= p.bmNone }
`)}${goLibFn('bmNoneSet', `func (p *cursor) bmNoneSet() { if len(p.toks) < p.bmNone { p.bmNone = len(p.toks) } }
`)}func (p *cursor) offAt(i int) int { if i < len(p.toks) { return int(p.toks[i].Off) }; return 0 }
${goLibFn('matchComp', `func (p *cursor) matchComp(lid uint16) bool {
\tp.peekEnd = p.pos + 1
\tif p.pos >= len(p.toks) { return false } // (gtOp reads the list from pos)
\tc, n, _ := gtOp(p.toks, p.pos)
${compLeadLids(ids).length > 0 ? `\t// (the composite read examined the token after it, matched or not: TS's _opLid)
\tif ${goLeadIs(ids, 'p.toks[p.pos].Lid')} { if e := p.pos + n + 1; e > p.maxLook { p.maxLook = e } }
` : ''}\tif c != lid { return false }
${compLeadLids(ids).length > 0 ? '' : `\tif e := p.pos + n + 1; e > p.maxLook { p.maxLook = e }
`}\tp.pos += n; return true
}
`)}${recognizeHelpersGo('cursor')}${own}`;
}
// Recognize, then build (parser-ir.ts markPicks): the cells of the kept ends of the rules in ParserIR.memo
// (pick.algo.ts), the token list they were found over, the epoch and the live frames' depth (pickIn).
function memoFieldsGo(ir: ParserIR): string {
  if (!ir.memo?.length) return '';
  return '\tmm []int32 // the kept ends (see memoAt)\n\tmmToks []Tok // the token list they were found over\n\tpkEpoch, pkDepth int\n';
}
function memoHelpersGo(ir: ParserIR): string {
  const n = ir.memo?.length ?? 0;
  if (n === 0) return '';
  const w = pickCells(ir);
  return `func (p *cursor) mmSame() bool { return len(p.mmToks) == len(p.toks) && (len(p.toks) == 0 || &p.mmToks[0] == &p.toks[0]) }
// pickIn: a live frame begins; the outermost one (or one over another token list) begins an epoch.
func (p *cursor) pickIn() {
\tif p.pkDepth == 0 || !p.mmSame() {
\t\tp.mmToks = p.toks
\t\tif p.pkEpoch == ${pickEpochEnd(ir)} { clear(p.mm); p.pkEpoch = 0 }
\t\tp.pkEpoch++
\t}
\tp.pkDepth++
}
// memoAt: the cell of kept rule k at the position, or -1 where nothing is kept (no live frame, another token list).
func (p *cursor) memoAt(k int) int {
\tif p.pkDepth == 0 || !p.mmSame() { return -1 }
\tat := (p.pos*${n} + k) * ${w}
\tif at >= len(p.mm) { g := make([]int32, (len(p.toks)+1)*${n * w}); copy(g, p.mm); p.mm = g }
\treturn at
}
func (p *cursor) mmGet(at int) int { return int(p.mm[at]) }
func (p *cursor) mmPut(at, v int) { p.mm[at] = int32(v) }${inKey(ir, 'picks', 'word') ? '\nfunc (p *cursor) mmCtx() int { return int(p.ctx) }' : ''}
${emitPickFamily(goLoweringFor('p', 'cursor'), ir)}
`;
}
// The frame of a building engine around a rule's pick function (parser-ir.ts PickLowering).
const pickGo = (r: RdRule): PickLowering => ({
  frame: (cases, walk) => `\tpi := p.pick${r.name}()\n\tif pi != -2 {\n\tswitch pi {\n${cases.map((c) => `\tcase ${c.i}: ${c.stmt}`).join('\n')}\n\t}\n\tp.pkDepth--\n\t} else {\n${walk}\n\t}`,
});
// A rule's pick function (parser-ir.ts pickShell), a cursor method: its candidates reach no Pratt
// rule (markPicks), so their recognizers are the cursor's (Forms.cursorOnly).
function pickFnGo(r: RdRule, ids: LexIdPlan): string {
  return pickShell(r, ids, { ...goRuleBase, steps: goSteps(ids, 'R', CURSOR_GO.recv, CURSOR_GO) }, {
    fn: (lines) => `func (p *cursor) pick${r.name}() int {\n${lines.join('\n')}\n}`,
    open: '\tsave := p.pos\n\tbestPos := save; pi := -1\n\t_ft := p.peek()',
    live: (alts) => `\tif !(${alts.map((c) => (c.length ? `(${c.join(' && ')})` : 'true')).join(' || ')}) { return -2 }\n\tp.pickIn()`,
    cand: (i, cond, went) => `{ if ${cond} && (p.pos > bestPos || p.pos == bestPos && ${i} < pi) { bestPos = p.pos; pi = ${i}${PLACE ? `; ${wentGo(went, 'save')}p.${goLib('unread')}(save) } else { ${wentGo(went, 'save')}p.back(save) }` : ` }; ${wentGo(went, 'save')}p.back(save)`} }`,
    close: '\treturn pi',
  });
}
function engineMarkGo(recv: string): string {
  return `// mark: where a construct that may have to undo what it tries starts; ${recv === 'engine' ? 'reset undoes everything since (the position as back does, the scratch list and the arena).' : 'undoGoW undoes everything since.'}
${recv === 'engine'
  ? `func (p *engine) mark() mark { return mark{p.pos, len(p.scratch), len(p.nodes), len(p.kids)} }
${goLibFn('reset', `
func (p *engine) reset(m mark) { p.back(m.pos); p.scratch = p.scratch[:m.sb]; ${KEPT_GO ? 'p.nodes = p.nodes[:max(m.nb, p.koN)]; p.kids = p.kids[:max(m.kb, p.koK)]' : 'p.nodes = p.nodes[:m.nb]; p.kids = p.kids[:m.kb]'} }`)}${goLibFn('arenaE', `\n// arenaE: the arena's length, the checkpoint a candidate drops back to.\nfunc (p *engine) arenaE() (int, int) { return len(p.nodes), len(p.kids) }`)}${goLibFn('dropE', `
// dropE: the child list and the arena back to where a candidate began.
func (p *engine) dropE(sb, nb, kb int) { p.scratch = p.scratch[:sb]; ${KEPT_GO ? 'p.nodes = p.nodes[:max(nb, p.koN)]; p.kids = p.kids[:max(kb, p.koK)]' : 'p.nodes = p.nodes[:nb]; p.kids = p.kids[:kb]'} }`)}${goLibFn('nudNone', `
// nudNone: a NUD that matched nothing, from its commit switch: the state its frame leaves then.
func (p *engine) nudNone() int32 { p.capped = false; p.form = 0; p.tail = false; return -1 }`)}${goLibFn('nudOk', `
// nudOk: a committed NUD arm's node n, with the state its frame leaves for it (inlined).
func (p *engine) nudOk(n int32, tail, capped bool) int32 { p.form = 0; p.tail = tail; p.capped = capped; return n }`)}`
  // Written so that it fits Go's inlining budget (cost 77 of 80). A reset method around the
  // builder's Restore cannot (cost 86 and more with every form tried), and a call where the undo
  // was inline would be added work on every failed branch, so the position's half (p.back) stays
  // printed in place; the other half is `drop` (dropGoW), within the budget.
  : `func (p *${recv}) mark() (m mark) { m.nb, m.kb = p.b.Checkpoint(); m.pos, m.sb = p.pos, len(p.scratch); return }${goLibFn('drop', `
func (p *${recv}) drop(sb, nb, kb int) { p.scratch = p.scratch[:sb]; p.b.Restore(nb, kb) }`)}${goLibFn('nudNoneW', `
func (p *${recv}) nudNone() (spanned, bool) { p.capped = false; p.form = 0; p.tail = false; return spanned{}, false }`)}${goLibFn('nudOkW', `
func (p *${recv}) nudOk(n spanned, tail, capped bool) (spanned, bool) { p.form = 0; p.tail = tail; p.capped = capped; return n, true }`)}`}`;
}
// '>'-led composite operators (LexIdPlan.gtComps): the lexer scans every '>' alone. gtOp reads the
// operator at ts[i]: a lone '>' extends over each adjacent single-character punct token after it
// while the text stays a composite (gtStep: prefix lid × next character lid → composite lid). A
// punct token (kid 0) is the text of its lid, and gtStep names only one-character lids, so no
// length (which is in bytes here, not characters) is compared.
// leafEnd is a leaf's end offset: an operator leaf at a '>' spans the composite read there.
// Whether lid expression x is a composite's lead (compLeadLids: `>`, `<`); `inAnd` parenthesizes a disjunction.
function goLeadIs(ids: LexIdPlan, x: string, inAnd = false): string {
  const t = compLeadLids(ids).map((l) => `${x} == ${l}`);
  return t.length > 1 && inAnd ? `(${t.join(' || ')})` : t.join(' || ');
}
// A markup container's tests (parser-ir.ts MkOp) over the cursor, as methods of each engine that
// calls them (both hold the text): the register p.mk is the index of the element's name token; the
// name tests are the shared family's (lex-family.ts containerFns).
function markupRuntimeGo(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms): string {
  const m = ir.container!, tagOpen = ir.elements!.tagOpen;
  const isName = m.nameKinds.map((k) => `u.Kid == ${kidOf(ids, k)}`).join(' || ') || 'false';
  const body = (op: string): string => ({
    mkOpen: 'p.mk = p.pos - 1; return true',
    mkMore: `t := p.peek()
\tif t.Lid != ${lidOf(ids, tagOpen)} { return true }
\tif e := p.pos + 2; e > p.maxLook { p.maxLook = e }
\tif p.pos+1 >= len(p.toks) { return true }
\tu, o := &p.toks[p.pos+1], &p.toks[p.mk]
\treturn !((${isName}) && ${shared.markupFn('trigger')}(p.src, int(o.Off), int(o.End), int(u.Off), int(u.End)))`,
    mkSame: m.back ? `return p.mkNames(p.mk, ${lidOf(ids, m.back.open)}, ${kidOf(ids, m.back.close)})` : `o, t := &p.toks[p.mk], &p.toks[p.pos-1]; return ${shared.markupFn('same')}(p.src, int(o.Off), int(o.End), int(t.Off), int(t.End))`,
    mkOptional: `o := &p.toks[p.mk]; return ${shared.markupFn('optional')}(p.src, int(o.Off), int(o.End))`,
  })[op]!;
  let out = '';
  for (const recv of ['engine', 'parserW', 'cursor']) for (const op of ['mkOpen', 'mkMore', 'mkSame', 'mkOptional']) {
    if (!goNeed(`${op}@${recv}`)) continue;
    // A recognizer printed on the cursor alone (Forms.cursorOnly) has no text to read the names in.
    if (recv === 'cursor') throw new Error('goTarget: a markup container in a cursor-only recognizer (the cursor holds no text)');
    if (op === 'mkSame' && m.back) out += `func (p *${recv}) mkText(i, j int) bool { o, t := &p.toks[i], &p.toks[j]; return p.src[o.Off:o.End] == p.src[t.Off:t.End] }\n${emitCursorFamily(goLoweringFor('p', recv), (f) => f === 'mkNames', false, true)}\n`;
    out += `func (p *${recv}) ${op}() bool {\n\t${body(op)}\n}\n`;
  }
  return out;
}
function gtRuntimeGo(ids: LexIdPlan, ar: ArenaIdPlan): string {
  if (ids.gtComps.length === 0) {
    return `${goLibFn('gtOp', `func gtOp(ts []Tok, i int) (uint16, int, uint32) { return ts[i].Lid, 1, ts[i].End }
`)}func leafEnd(ts []Tok, ti uint32, tt uint8) uint32 { _ = tt; return ts[ti].End }`;
  }
  const arms = ids.gtComps.map((c) => {
    const a = lidOf(ids, c.slice(0, -1)), b = lidOf(ids, c.slice(-1)), r = lidOf(ids, c);
    if (a === 0 || b === 0 || r === 0) throw new Error(`goTarget: composite ${JSON.stringify(c)} needs lids for its prefix and last character`);
    return `\tcase a == ${a} && b == ${b}: return ${r}`;
  });
  return `func gtStep(a, b uint16) uint16 {
\tswitch {
${arms.join('\n')}
\t}
\treturn 0
}
func gtOp(ts []Tok, i int) (lid uint16, n int, end uint32) {
\tt := &ts[i]
\tlid, n, end = t.Lid, 1, t.End
\tif ${compLeadLids(ids).map((l) => `lid != ${l}`).join(' && ')} { return }
\tfor j := i + 1; j < len(ts); j++ {
\t\tu := &ts[j]
\t\tif u.Kid != 0${PLACE ? ` && u.Kid != ${ids.kids.length}` : ''} || u.Off != end { break }
\t\tc := gtStep(lid, u.Lid)
\t\tif c == 0 { break }
\t\tlid, n, end = c, n+1, u.End
\t}
\treturn
}
func leafEnd(ts []Tok, ti uint32, tt uint8) uint32 {
\tif tt == ${ttIdOf(ar, '$operator')} && ${goLeadIs(ids, 'ts[ti].Lid', true)} { _, _, e := gtOp(ts, int(ti)); return e }
\treturn ts[ti].End
}`;
}

// ParserIR.shared, one method each on engine E: the step, run against the parser's scratch list. It
// undoes nothing: a failed step leaves what it advanced and appended for the construct around its
// site. Printed by need (goLib), after every caller: a shared step may call another, so until none is added.
function sharedFnsGo(ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, E: GoBuild): string {
  const fns = (f: '' | 'W' | 'S') => sharedByNeed(ir, f, (s, id) => `func (p *${E.recv}) sub${id}${f}() bool { ${walkStmts(s, goSteps(ids, f, E.recv, E, ar))} }\n`);
  // The recording forms first: one may call a plain form, never the other way.
  const rec = E.rows ? fns('S') : '';
  return fns(E.w) + rec;
}
function sharedByNeed(ir: ParserIR, f: '' | 'W' | 'S', print: (s: Step, id: number) => string): string {
  const fns: string[] = [];
  for (let added = true; added;) {
    added = false;
    ir.shared.forEach((s, id) => { if (ir.forms.buildShared[id] && fns[id] === undefined && goNeed(`sub${id}${f}`)) { fns[id] = print(s, id); added = true; } });
  }
  return ir.shared.map((_, id) => fns[id] ?? '').join('');
}
// One template matcher per hole rule (tplHoleRules) on engine E: the hole is parsed by the rule the
// matching reference declares, called directly. A `cooked` reference's hole rule also gets a
// checking matcher (tplCookedHoles): each piece must have a cooked value (Go specializes rather
// than test a flag on every template). The template is a failure-memo site (tplSite): the matcher called is its frame. every: a matcher for every hole, the lenient ones too (a
// recovering parse dispatches to each).
function matchTemplatesGo(ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, E: GoBuild, every: boolean): string {
  return [...tplHoleRules(ir, !every).map((h) => [h, false] as const), ...tplCookedHoles(ir).map((h) => [h, true] as const)].map(([hole, ck]) => `func (p *${E.recv}) matchTemplate${ck ? 'Ck' : ''}${E.w}_${hole}() ${E.ty} {
\ts := p.pos; ${memoStartGo(tplSite(ir, hole, ck))}if ml < 0 { return ${E.none} }
\t${E.res('n', 'ok')} := p.template${ck ? 'Ck' : ''}${E.w}_${hole}(); p.cfmEnd(${tplSite(ir, hole, ck)}, s, ${SLASH_LC_GO ? 'km' : '0'}, ml, ${E.hit('n', 'ok')})
\treturn ${E.res('n', 'ok')}
}
func (p *${E.recv}) template${ck ? 'Ck' : ''}${E.w}_${hole}() ${E.ty} {
\tt := p.peek()
\tif t.Kid != ${kidOf(ids, '$templateHead')}${ck ? ` || !p.tplCooked(p.src, t, ${tlen(ir.tpl!.open)})` : ''} { return ${E.none} }
\t${E.q.tplOpen}
\t${E.leaf(ttIdOf(ar, '$templateHead'), 't')}; p.pos++
\tfor {
${ir.tpl?.holeCtx ? `\t\t_hc := p.ctx; p.ctx = ${ctxWord(ir.tpl.holeCtx.keep, ir.tpl.holeCtx.set, '_hc')}
\t\t${E.res('expr', 'ok')} := p.parse${hole}${E.w}()
\t\tp.ctx = _hc` : `\t\t${E.res('expr', 'ok')} := p.parse${hole}${E.w}()`}
\t\tif ${E.miss('expr', 'ok')} { ${wentGo(true, 'save')}p.back(save); ${E.drop()}; return ${E.none} }
\t\t${E.push('expr')}
\t\tnext := p.peek()
${ck ? `\t\tif (next.Kid == ${kidOf(ids, '$templateMiddle')} || next.Kid == ${kidOf(ids, '$templateTail')}) && !p.tplCooked(p.src, next, ${tlen(ir.tpl!.interpClose)}) { ${wentGo(true, 'save')}p.back(save); ${E.drop()}; return ${E.none} }
` : ''}\t\tif next.Kid == ${kidOf(ids, '$templateMiddle')} { ${E.leaf(ttIdOf(ar, '$templateMiddle'), 'next')}; p.pos++; continue }
\t\tif next.Kid == ${kidOf(ids, '$templateTail')} { ${E.leaf(ttIdOf(ar, '$templateTail'), 'next')}; p.pos++; break }
\t\tp.back(save); ${E.drop()}; return ${E.none}
\t}
\treturn ${E.ok(E.fin(ruleIdOf(ar, '$template'), 'sb', E.q.leadOff, 'save'))}
}
`).join('');
}


// Longest match: the best node so far stays in the arena: nb/kb move past it, so a later
// alternative that does not beat it is truncated away and one that does leaves it unreferenced.
// A rule of the target closure (RdRule.altForm) leaves its winning arm's form in p.form: an arm
// that is not a unit arm sets it (a unit arm's call left it); a longest match keeps the best's in bfm.
const setFormGo = (form: string | null) => (form === null ? '' : `p.form = ${form}; `);
// An rd rule on engine E. rec: the rule's recording form (SITES above; Forms.siteRules; the direct
// engine's frames then keep the row table's length, `tn`). entry: the entry rule's recording form of
// an entry group: its own repetition's body a site (E.entry); nothing below it records.
function rdRuleGo(r: RdRule, ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, E: GoBuild, rec = false, entry = false): string {
  const rid = ruleIdOf(ar, r.twinOf ?? r.name);
  const fin = E.fin(rid, 'sb', 'p.offAt(save)', 'save');
  const tn = rec && E.rows;
  const open = `\tsave := p.pos; sb := len(p.scratch); ${E.ckpt}${tn ? '; tn := p.tn' : ''}`;
  const steps = (f: GoForm) => goSteps(ids, f, E.recv, E, ar);
  RECORDING_GO = rec;
  const out = ruleShell(r, ir, ids, {
    ...goRuleBase,
    steps: entry ? E.entry(steps) : steps(tn ? 'S' : E.w),
    fn: (lines) => `func (p *${E.recv}) ${rec ? 's' : ''}parse${r.name}${E.w}() ${E.ty} {\n${lines.join('\n')}\n}`,
    accept: (_i, form) => `{ ${setFormGo(form)}return ${E.ok(fin)} }`,
    open: (clean) => (clean ? '\tsave := p.pos; sb := len(p.scratch)' : open),
    peekOrFail: '\tt := p.peek()',
    fail: (clean, went) => (clean ? `\treturn ${E.none}` : `\t${wentGo(went && !rec, 'save')}p.back(save); ${E.drop(tn)}\n\treturn ${E.none}`),
    // Recording: t0 is the table's length at the frame's open; a winner's rows move down over the
    // rows of the best it beat (whose nodes stay in the arena, dropped from the child stack).
    openBest: (l) => `${open}${tn ? '; t0 := tn' : ''}\n\t${E.best}; bestPos := save${biGo(l)}${l.forms ? '; bfm := uint8(0)' : ''}`,
    peekOpt: '\t_ft := p.peek()',
    memo: !rec || REC_MEMO_GO,
    cand: (c, form) => candGo(E.recv, c, `best = ${fin}; ${E.found}bestPos = p.pos;${bestMark(c)}${form === null ? '' : ` bfm = ${form};`} ${E.ckptMove}${tn ? `; p.${goLib('rowsDown')}(t0, tn); tn = p.tn` : ''}`, E.drop(tn)),
    closeBest: (forms) => `\tp.pos = bestPos${forms ? '\n\tp.form = bfm' : ''}\n\treturn ${E.bestRet}`,
    commitPeek: '\t_ft := p.peek()',
    committed: (conds, body) => commitGo(conds, body, `return ${E.none}`),
    commit: (c, form) => commitBodyGo(E.recv, c, c.undo ? E.undo(tn) : null, (sb, save) => E.fin(rid, sb, `p.offAt(${save})`, save), (n) => `${setFormGo(form)}return ${E.ok(n)}`),
    commitFail: `{ return ${E.none} }`,
    pick: pickGo(r),
  });
  RECORDING_GO = false;
  return out;
}

function prattRuleGo(r: PrattRule, ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, E: GoBuild, rec = false): string {
  // (rec: the recording form: the row table's length kept where the arena's is, and put back with it; t0 the frame's. Not where an operand is refused: parser-ir.ts cleanRules)
  const keepT = rec ? 'tn := p.tn; ' : '', undoT = rec ? '; p.tn = tn' : '';
  RECORDING_GO = rec;
  // `won` records the node just finished as the best so far and moves the checkpoint past it;
  // `lost` drops what the arm built.
  const rid = ruleIdOf(ar, r.name);
  const op = ttIdOf(ar, '$operator');
  // Its forms (parser-ir prattForms): a target context's operators behind the table's test bit are the functions
  // binFail / binKeep (goPrattOpTables), a demand operator's node binDem, a left operand with a twin number goes to
  // the cold demand_<rule> (demandFnsGo; p0 its mark).
  const F = prattForms(r, ir, ids), lf = (x: string) => lowGo(ir, x);
  const B = binaryForms(F, {
    is: (flag) => (flag === OP_ROW.test ? 'infoTgt' : flag === OP_ROW.noUnary ? 'infoNoUnary' : `row&${flag} != 0`), clear: (mask) => `row&${mask} == 0`, strict: TOTAL_GO ? '!p.repairs' : null, low: lf, left: 'form', right: 'p.form', eq: '==', ne: '!=',
    test: F.test === 'left' ? `binFail_${r.name}(opLid, form)` : `(form&3 != 0 || form&${F.defer} != 0 && !p.demand_${r.name}(int(opLid), int(form), p0, p.pos))`,
    keep: `binKeep_${r.name}(infoTgt, opLid, form)`, dem: `binDem_${r.name}(infoTgt, opLid)`, skip: `uint8(row>>${OP_ROW.skipShift})&2`,
  });
  const won = (c: NudCand) => `${E.found}bestPos = p.pos;${bestMark(c)} bf, bt, bc = ${c.form}, ${c.tail}, ${c.capped}; ${E.ckptMove}${rec ? `; p.${goLib('rowsDown')}(t0, tn); tn = p.tn` : ''}`;
  const lost = () => E.drop(rec);   // (called by the forms this rule has)
  const fin = E.fin(rid, 'sb', E.off('left'), E.tokStart('left'));
  const preCap = prefixCapTest(r, 'minBp', 'pbp.rbp');
  const fail = () => `{ return p.${E.lib('nudNone')}() }`;
  const bpFn = `${rec ? 's' : ''}bp${E.w}_${r.name}`, nudFn = `${rec ? 's' : ''}nud${E.w}_${r.name}`;
  const ok = (s: NudState, n: string) => (s.form === '0' ? `return p.${E.lib('nudOk')}(${n}, ${s.tail}, ${s.capped})` : `return p.${E.lib('nudOkF')}(${n}, ${s.form}, ${s.tail}, ${s.capped})`);
  const nv = E.q.tplNode;
  const keyOf = (on: true | undefined, kind: CallKind, rule: string): string | null => { const k = on === undefined || rec /* (it keeps no call: candmemo.algo.ts cfmOn) */ ? null : keyGo(E.recv, E, { kind, rule, recognized: false, bp: 0 }); return k === null ? null : `${k}`; }, bpAt = (a: string) => `p.${bpFn}(${a})`;
  const L: PrattLowering = {
    opRow: `\t\trow := ${goRowAt(r, ids, 't.Lid')}`,
    ifAll: ifGo,
    kidIs: (k) => `t.Kid == ${k}`,
    lidIs: (l) => `t.Lid == ${l}`,
    capBelow: (bp) => `minBp < ${bp}`,
    capped: 'p.capped',
    best: BEST_GO,
    reachable: (o, c) => `(bestPos <= save+1 || !p.${goLib('closesBefore')}(${o}, ${c}, bestPos))`,
    leafEnd: 'save+1',
    dispatch: dispatchGoL('t'),
    led: {
      tailOpen: '!tailClosed',
      lbpAbove: (lbp) => `${lbp} > minBp`,
      sameLine: '!t.Nl',
      notLeftLeaf: (words) => E.leftLeaf(`[]string{${words.map(J).join(', ')}}`),
      when: (mask, val) => `p.ctx&${mask} == ${val}`,
      ifAll: (parts) => (parts.length ? `if ${parts.join(' && ')} ` : ''),
    },
    // on the row's dense led index (cases 1..k): a jump table whatever the lids
    ledSwitch: (cases) => `\t\tswitch row >> ${OP_ROW.ledShift} {
${cases.map((c) => `\t\tcase ${c.idx}:\n${c.arms.map((a) => `\t\t\t${a}`).join('\n')}`).join('\n')}
\t\t}`,
    // A committed arm (parser-ir.ts Commit) leaves what the frame's close would: its node, form,
    // tail and capped flag; failing, no node and the frame's empty state.
    committed: (conds, body, returns) => commitGo(conds, body, fail, returns),
    commitLeaf: (_i, s) => `{ save := p.pos; sb := len(p.scratch); ${E.leaf(E.kidTt, 't')}; p.pos++; n := ${E.fin(rid, 'sb', 'int(t.Off)', 'save')}; p.form = ${s.form}; p.tail = ${s.tail}; return ${E.ok('n')} }`,
    commitSeq: (c) => commitBodyGo(E.recv, c, c.undo ? E.undo(rec) : null, (sb, save) => E.fin(rid, sb, `p.offAt(${save})`, save), (n) => ok(c, n), c.slash),
    get commitFail() { return fail(); },
    nudEnd: '}',
    commitSw: commitSwGo('t'),
    // (asked of every token, the two were 6 instructions a call: +0.6% of a parse)
    demand: {
      inSwitch: true,
      nud: (test, bp) => { const ask = `if p.demand(1) { lm := len(p.lg) - 1; ${E.res('n', 'ok')} := p.${nudFn}(${bp ? 'minBp' : ''}); if ${E.miss('n', 'ok')} { p.undo(lm) }; return ${E.ty === 'int32' ? 'n' : 'n, ok'} }`; return test === null ? ask : `\tif ${test} { ${ask} }`; },
      led: (kid, inGroup) => `${inGroup ? '' : '\t\t'}if t.Kid == ${kid} && p.demand(0) { continue }${inGroup ? '\n\t\t\trow = 0' : ''}`,
    },
    steps: goSteps(ids, rec ? 'S' : E.w, E.recv, E, ar, true),   // levels out of line (lvOutGo)
    bare: goSteps(ids, E.w, E.recv, E, ar, true),
    nudGuard: (g, keyed) => guardCond(g, 't', keyed),
    nudLeaf: (c) => `{ ${E.leaf(E.kidTt, 't')}; p.pos++; best = ${E.fin(rid, 'sb', 'int(t.Off)', 'save')}; ${won(c)}; ${PLACE ? 'p.pos = save' : 'p.back(save)'} }`,
    tplCooked: `p.tplCooked(p.src, t, ${ir.tpl ? tlen(ir.tpl.open) : 0})`,
    nudTpl: (c, hole, ck, w) => `\tif t.Kid == ${kidOf(ids, '$templateHead')} {${c.slash ? ' lm := len(p.lg)' : ''}
${w === null ? '' : `\t\t_c := p.ctx; p.ctx = ${ctxWord(w.keep, w.set, '_c')}
`}${lvDeclGo(E.recv, r.lv?.nudTpl, E.res(nv, 'ok'), E.ty, () => `p.matchTemplate${ck ? 'Ck' : ''}${E.w}_${hole}()`, undefined, keyOf(r.lv?.nudTpl, ck ? 'cooked' : 'template', hole))}
${w === null ? '' : '\t\tp.ctx = _c\n'}\t\tif ${E.hit(nv, 'ok')} && ${beatsGo(c)} { ${E.push(nv)}; best = ${E.fin(rid, 'sb', E.off(nv), E.tokStart(nv))}; ${won(c)} } else { ${lostSlGo(lost(), c.slash)} }
\t\t${wentGo(c.went, 'save')}p.back(save)
\t}`,
    nudSeq: (c) => candGo(E.recv, c, `best = ${E.fin(rid, 'sb', 'p.offAt(save)', 'save')}; ${won(c)}`, lost()),
    nudCut: (c) => cutCandGo(E.recv, c, `best = ${E.fin(rid, 'sb', 'p.offAt(save)', 'save')}; ${won(c)}`, lost(), ok(c, E.fin(rid, 'sb', 'p.offAt(save)', 'save')), fail()),
    prefixForm: 'pbp.form',
    prefix: (c, commit) => `${commit ? '' : '\t'}if pbp := pre_${r.name}[t.Lid]; pbp.ok${preGateGo(r, ids)}${preCap && ` && ${preCap}`} {
\t\t${lmGo(c.slash)}${commit ? `save := p.pos; sb := len(p.scratch); ${E.ckpt}\n\t\t` : ''}${E.leaf(op, 't')}; p.pos++
${lvDeclGo(E.recv, r.lv?.prefix, E.res('operand', 'ook'), E.ty, bpAt, 'pbp.rbp', keyOf(r.lv?.prefix, 'power', r.name))}
\t\tif ${E.hit('operand', 'ook')} && pbp.tgt && ${lf('p.form')} != 0 { ${PLACE && !commit ? 'if bestPos > p.far { p.far = bestPos }; ' : ''}${wentGo(c.went, 'save')}${endSlGo(c.slash)}; ${E.drop()}; p.capped = false; return ${E.none} }
\t\tif ${E.hit('operand', 'ook')}${commit ? '' : ` && ${beatsGo(c)}`} { ${E.push('operand')}; ${commit
      ? `n := ${E.fin(rid, 'sb', E.q.leadOff, 'save')}; p.form = ${c.form}; p.tail = ${c.tail}; p.capped = ${c.capped}; return ${E.ok('n')} }\n\t\t${wentGo(c.went, 'save')}${endSlGo(c.slash)}; ${E.drop()}`
      : `best = ${E.fin(rid, 'sb', E.q.leadOff, 'save')}; ${won(c)}${PLACE ? `; ${wentGo(c.went, 'save')}p.${goLib('unread')}(save) } else { ${lostSlGo(lost(), c.slash)}; ${wentGo(c.went, 'save')}p.back(save) }` : ` } else { ${lostSlGo(lost(), c.slash)} }\n\t\t${wentGo(c.went, 'save')}p.back(save)`}`}
\t}`,
    ledArm: (_i, cond, form, closes, exit, clean, capsFromTail, site, went) => `{
\t\t\tledSave := p.pos; ${keepT}sb := len(p.scratch)${clean ? '' : `; ${E.ckpt}`}
\t\t\t${E.push('left')}
\t\t\t${memoOpenGo(E.recv, site, cond)}if ${memoCondGo(E.recv, site, cond, 'ledSave')} { left = ${fin};${capsFromTail ? ` if p.capped { p.form = ${form}; return ${E.ok('left')} };` : ''} form = ${form};${closes ? ' tailClosed = true;' : ''} continue LedLoop }
\t\t\t${wentGo(went, 'ledSave')}p.back(ledSave); ${clean ? `p.scratch = p.scratch[:sb]${undoT}` : E.drop(rec)}${exit ? '; break LedLoop' : ''}
\t\t}`,
    alike: { open: (guarded) => `sl := ${guarded ? '-1' : SLASH_LC_GO ? 'len(p.lg)' : '0'}; `, note: `sl = ${SLASH_LC_GO ? 'len(p.lg)' : '0'}; `, retry: 'p.cfmRetry(sl)' },
    rebind: (p) => `${p.open} && p.rbLed(${rbSite(ids, E.recv, [p.open, p.operand, p.sep, p.rest])}, ${p.sepLid}, 0)`,
    postfixToks: (kids) => `\t\tswitch t.Kid {
${kids.map((k) => `\t\tcase ${k}:
\t\t\tif !tailClosed {
\t\t\t\tsb := len(p.scratch); ${E.push('left')}; ${E.leaf(E.kidTt, 't')}; p.pos++
\t\t\t\tleft = ${fin}; form = ${F.postTok(k).form}; continue LedLoop
\t\t\t}`).join('\n')}
\t\t}`,
    postfixTpl: (hole) => `
\t\tif !tailClosed && t.Kid == ${kidOf(ids, '$templateHead')} {
${lvDeclGo(E.recv, r.lv?.postfixTpl, E.res(nv, 'ok'), E.ty, () => `p.matchTemplate${E.w}_${hole}()`, undefined, keyOf(r.lv?.postfixTpl, 'template', hole))}
${E.q.postTpl(E.hit(nv, 'ok'), nv, `left = ${fin}; form = ${F.tpl.form}; continue LedLoop`)}
\t\t}`,
    postfixOp: `\t\tif row&${OP_ROW.bpMask << OP_ROW.postShift} != 0 && int((row >> ${OP_ROW.postShift}) & ${OP_ROW.bpMask}) > minBp && !tailClosed${r.postfixSameLine ? ' && !t.Nl' : ''} {
\t\t\tif row&${OP_ROW.postTgt} != 0 && ${lf('form')} != 0 { return ${E.none} }
\t\t\tsb := len(p.scratch); ${E.push('left')}; ${E.leaf(op, 't')}; p.pos++; tailClosed = true
\t\t\tleft = ${fin}; form = ${F.post}; continue
\t\t}`,
    noBinary: '\t\tbreak\n\t}',
    binary: `${goRowOpRead(r, ids, E.spans, F.lid)}
\t\tif ${B.refuse} { return ${E.none} }
\t\tledSave := p.pos; ${keepT}sb := len(p.scratch)
\t\t${E.push('left')}; ${E.leaf(op, 't', 'opEnd')}
\t\tp.pos += opN
${lvBinDeclGo(E.recv, r.lv?.binary, E.res('rhs', 'rok'), E.ty, bpAt, 'infoRbp', keyOf(r.lv?.binary, 'power', r.name))}
\t\tif ${E.miss('rhs', 'rok')} { p.back(ledSave); p.scratch = p.scratch[:sb]${undoT}; ${B.once ? `if ${B.once} { p.capped = true; p.form = form; return ${E.ok('left')} }; ` : ''}break }${B.refuseRight ? `\n\t\tif ${B.refuseRight} { ${wentGo(!rec, 'ledSave')}p.back(ledSave); p.scratch = p.scratch[:sb]; return ${E.none} }` : ''}
\t\t${E.push('rhs')}
\t\tleft = ${fin}
\t\tif p.capped { p.form = ${B.form}; return ${E.ok('left')} }
\t\tform = ${B.form}${prattTail(r) === 'none' ? '' : '; tailClosed = true'}
\t}`,
    entry: (bp) => `${E.tables && !rec ? `${goPrattOpTables(r, ir, ids)}\n` : ''}func (p *${E.recv}) ${rec ? 's' : ''}parse${r.name}${E.w}() ${E.ty} {
\treturn p.${bpFn}(${bp ? '0' : ''})
}`,
    bpOpen: (label, nudBp, bp, tail) => `func (p *${E.recv}) ${bpFn}(${bp ? 'minBp int' : ''}) ${E.ty} {${F.dem.length ? '\n\tp0 := p.pos' : ''}
\t${E.res('left', 'ok')} := p.${nudFn}(${nudBp ? 'minBp' : ''})
\tif ${E.miss('left', 'ok')} { return ${E.none} }
\tform := p.form
\tif p.capped { return ${E.ok('left')} }
${tail === 'none' ? '' : `\ttailClosed := p.tail
`}${label ? 'LedLoop:\n' : ''}\tfor {
\t\tt := p.peek()`,
    bpClose: `\tp.capped = false
\tp.form = form
\treturn ${E.ok('left')}
}`,
    nudEnter: (bp) => `func (p *${E.recv}) ${nudFn}(${bp ? 'minBp int' : ''}) ${E.ty} {
\tp.capped = false
\tt := p.peek()`,
    nudOpen: (l) => `\tsave := p.pos; sb := len(p.scratch); ${E.ckpt}${rec ? '; tn := p.tn; t0 := tn' : ''}
\t${E.best}; bestPos := save${biGo(l)}; bf, bt, bc := uint8(0), false, false
\t_, _, _ = sb, nb, kb${rec ? '; _, _ = t0, tn' : ''}`,
    nudClose: `${E.q.nudCloseNote}\tp.capped = bc
\tp.form = bf
\tp.tail = bt
\tp.pos = bestPos
\treturn ${E.bestRet}
}`,
  };
  const out = prattShell(r, ir, ids, L);
  RECORDING_GO = false;
  return out;
}

/** A Pratt rule's operator tables (parser-ir prattOpTables) as arrays indexed by the token's
 *  lid, one entry per literal id (`ok` marks an operator): a bounds-checked load, where a
 *  map[uint16] would hash on every LED iteration and every prefix NUD. */
/** The test that keeps a gated prefix operator (`await`, PrattRule.prefix's `when`) one only where
 *  the context word passes, after the table found t to be a prefix operator ('' when none is gated). */
function preGateGo(r: PrattRule, ids: LexIdPlan): string {
  return prattOpTables(r, ids).pre.filter((p) => p.when !== undefined).map((p) => ` && !(t.Lid == ${p.lid} && p.ctx&${p.when!.mask} != ${p.when!.val})`).join('');
}
function goPrattOpTables(r: PrattRule, ir: ParserIR, ids: LexIdPlan): string {
  const ops = prattOpTables(r, ids), F = prattForms(r, ir, ids);
  const pre = ops.pre.map((p) => `${p.lid}: {${p.rbp}, ${p.tgt}, ${p.form}, true}`).join(', ');
  // The operators a target context reads (parser-ir binLeftOps), behind the table's test bit:
  // does the left operand fail its context (binFail), the pass bits the node keeps from it (binKeep).
  const fns = F.leftOps.length === 0 ? '' : `
func binFail_${r.name}(op uint16, form uint8) bool {
\tswitch op {${F.leftOps.map((o) => `
\tcase ${o.lid}:
\t\treturn ${o.ctx ? `form&${o.ctx} != ${o.ctx}` : 'false'}`).join('')}
\t}
\treturn form&3 != 0
}${F.keep.length === 0 ? '' : `
func binKeep_${r.name}(tgt bool, op uint16, form uint8) uint8 {
\tif tgt {
\t\tswitch op {${F.keep.map((o) => `
\t\tcase ${o.lid}:
\t\t\treturn form & ${o.acc}`).join('')}
\t\t}
\t}
\treturn 0
}`}`;
  const demFn = F.dem.length ? `
func binDem_${r.name}(tgt bool, op uint16) uint8 { if tgt && (${F.dem.map((l) => `op == ${l}`).join(' || ')}) { return ${F.demForm} }; return 1 }` : '';
  // the operator row (parser-ir prattOpRow), its nonzero entries keyed by lid
  const row = prattOpRow(r, ids, ir.slash);
  const rowInit = row.rows.flatMap((v, lid) => (v ? [`${lid}: ${v}`] : [])).join(', ');
  return `var row_${r.name} = [${row.size}]uint32{${rowInit}}${fns}${demFn}
var pre_${r.name} = [${ops.size}]preOp{${pre}}`;
}

// A Doc that keeps its tokens while its text does not lex (relex-family.ts relexHolds): what the last text that did
// and this one differ in, and the call's edits, as one edit of that one.
const GO_HOLD = `	todo := edits
	if d.stuck {
		oldText = d.base
		next, a, b, till := joinEdits(d.base, append([]Edit{{Start: d.at, End: d.to, Text: d.text[d.at : d.to+len(d.text)-len(d.base)]}}, edits...), 0)
		todo = []Edit{{Start: a, End: b, Text: next[a:till]}}
	}
`;
const goHoldFields = `
	// stuck: the text does not lex; toks and tk are the last text's that did (base), whose range [at, to) it replaces
	stuck  bool
	base   string
	at, to int`;
// The strict documents' side of THE CUT (relex-family.ts). cutText: the lexer error of a text whose lexing stopped there, worked out by the
// first LexError() (its lists are only read: any number of goroutines may ask, none waits, all get one answer); each edit makes another or none.
const goCutFields = `
	cut *cutText // (not nil: the lexing stopped early, and the first LexError() works the error out)`;
const docLexEndGo = (ir: ParserIR): string => !ir.slash ? '' : !relexCuts(ir) ? '\td.lexErr = nil\n\tif !p.lexEnd() { pok = false; d.lexErr = lexError(d.text, p.lxE) }\n'
  : '\td.lexErr, d.cut = nil, nil\n\tif !p.lexEnd() { pok = false; if cutOff(p.lxE) { d.cut = &cutText{} } else { d.lexErr = lexError(d.text, p.lxE) } }\n\td.cutOpen = p.cutOpen\n';
const lexErrorGo = (ir: ParserIR, doc: string, goal: string): string => !relexCuts(ir) ? `func (d *${doc}) LexError() *SyntaxError { return d.lexErr }` : `func (d *${doc}) LexError() *SyntaxError {
	if d.cut == nil { return d.lexErr }
	return d.cut.of(d.text, d.base, d.toks, d.tk, d.look, d.at, d.to${gwGo(ir, goal)})
}`;
const changeGo = (ir: ParserIR, doc: string, rows: boolean): string => !relexCuts(ir) ? '' : `	lim := 0
${rows ? `	if d.root >= 0 && d.st.ok && (d.stuck || len(edits) == 1) { lim = ${goTarget.shared.cutTokens()}; if !d.live { lim = -lim } }
` : ''}	return d.change(edits, lim, len(d.toks))
}
func (d *${doc}) change(edits []Edit, lim, oldN int) (ret int32) {
`;
// (of hands on a copy of look: relexReadsAnchor writes into the list it is given. The edit made it as long as this call wants it, so the
// values stay, but two goroutines that ask at once must not write.)
const cutTextGo = (ir: ParserIR): string => `type cutText struct { done atomic.Pointer[cutErr] }
type cutErr struct { err *SyntaxError }
func (c *cutText) of(text, base string, toks []alignMeta, tk []Tok, look []int, at, to${lexReadsGoal(ir) ? ', gw' : ''} int) *SyntaxError {
	if r := c.done.Load(); r != nil { return r.err }
	_, _, _, _, _, _, _, err, _ := windowRelexStep(base, toks, tk, append([]int(nil), look...), text, at, to, text[at:to+len(text)-len(base)], false, 0, true, nil${lexReadsGoal(ir) ? ', gw' : ''})
	r := &cutErr{}
	if err != nil { r.err = lexError(text, err) }
	if !c.done.CompareAndSwap(nil, r) { r = c.done.Load() }
	return r.err
}
`;
// The relex of an edit and the parse of its text (both Docs). A lexer error in the relex is the text's own (the relexed
// stream equals a fresh lex: relex-family.ts): the text is rejected with no token stream. A grammar with slash forms parses the
// tokens before the error, as Parse does: the forms that parse demands may give the text another lexing.
// A malformed edit panics (checkEdits) before the Doc changes; the relex then changes the two lists in
// place and gives the alignment (alignOk: with validation on, that it is the computed one).
// sites: the Doc has a row table (d.st; false: a Doc whose every parse is afresh).
const reparseGo = (ir: ParserIR, sites: boolean): string => `toks []Tok${sites ? ', prefix, suffix int' : ''}${ir.slash ? ', bad bool, lerr *lexErr' : ''}`;
const reparseCall = (ir: ParserIR, sites: boolean, toks: string, prefix: string, suffix: string, bad: string, lerr: string): string =>
  `d.reparse(${toks}${sites ? `, ${prefix}, ${suffix}` : ''}${ir.slash ? `, ${bad}, ${lerr}` : ''})`;
const goEditBody = (ir: ParserIR, shared: SharedAlgorithms, sites: boolean, cst: boolean): string => {
  const goal = cst ? 'd.e.goal' : 'd.goal';
  const takes = shared.relexTakes(ir), holds = shared.relexHolds(ir), slash = ir.slash !== undefined, stop = holds && slash;
  const relexCall = shared.relexEdits(ir, { text: 'oldText', toks: 'd.toks', tkRead: 'd.tk', tk: 'd.tk', look: 'd.look', edits: holds ? 'todo' : 'edits', check: 'd.validate', lim: 'lim', goal: `int(goalWords[${goal}])` });
  const drop = `d.root = -1${sites ? '; d.st.tb, d.st.th, d.st.ok = nil, nil, false' : ''}`;
  return `${holds ? GO_HOLD : ''}	text, toks, tk, ${takes ? 'look, ' : ''}relexed, prefix, suffix, alignOk, lerr${stop ? ', lexed, kept' : ''} := ${relexCall}
	if lerr != nil { ${holds ? 'd.stuck, d.base, d.at, d.to, text = true, text, prefix, suffix, applyEdits(d.text, edits)' : 'text = applyEdits(oldText, edits)'} }${holds ? ' else if d.stuck { d.stuck, d.base = false, "" }' : ''}
	d.text = text
	if lerr != nil {
${stop ? '' : '		d.lexErr = lexError(text, lerr)\n'}${holds ? `		d.toks, d.tk${takes ? ', d.look' : ''} = toks, tk${takes ? ', look' : ''}
		// (stopped after an edit: what the table's text shares is unknown)
		if relexed > 0 { ${drop} }` : `		d.toks, d.tk${takes ? ', d.look' : ''} = nil, nil${takes ? ', nil' : ''}
		${drop}`}
		d.live = false${cst ? '' : '\n\t\td.torn = false'}
${stop ? `		// The tokens before the error, in the list's room (what they and the end token behind them cover is put back)
		cover := append([]Tok(nil), tk[kept:min(len(tk), kept+len(lexed)+1)]...)
		stopped := append(tk[:kept], lexed...)
		${reparseCall(ir, sites, 'stopped', 'min(d.st.p, kept)', '0', 'true', 'lerr')}
		if ${cst ? 'd.e.cutOpen' : 'd.cutOpen'} { ${cst ? 'd.e.cutOpen' : 'd.cutOpen'} = false; copy(tk[kept:], cover); return d.change(nil, 0, oldN) }
` : slash ? `		_, stopped, whole${slResGo(ir)} := scanMetaToks(text${gwGo(ir, goal)})
		${reparseCall(ir, sites, 'stopped', '0', '0', 'true', 'whole')}
` : ''}		a := &Align{OldN: oldN}
		if d.validate { t := ${stop ? `alignOk && checkStreamEq(text, toks, stopped, lerr${gwGo(ir, goal)})` : 'true'}; a.StreamEq = &t${cst ? `; q := ${slash ? 'd.e.checkTreeEq(text, d.Root())' : 'true'}; a.TreeEq = &q` : ''} }
${stop ? '		copy(tk[kept:], cover)\n' : ''}		d.align = a
		return d.Root()
	}
	d.lexErr = nil
	d.toks, d.tk${takes ? ', d.look' : ''} = toks, endRoom(tk)${takes ? ', look' : ''}
	newN := len(tk)
${sites ? `	d.st.p = min(d.st.p, prefix)
	d.st.s = min(d.st.s, suffix, d.st.n-d.st.p, newN-d.st.p)
	reused, liveOk := ${reparseCall(ir, sites, 'd.tk', 'd.st.p', 'd.st.s', 'false', 'nil')}` : `	reused, liveOk := ${reparseCall(ir, sites, 'd.tk', '0', '0', 'false', 'nil')}`}`;
};

function docEditBlockGo(ir: ParserIR, shared: SharedAlgorithms): string {
  const relexFamily = `\n// ---- relex family: generated from src/ir/relex-family.ts (shared by the TS / Go / Rust targets) ----\n${shared.relexFamily(ir)}\n`;
  // (the reuse family has no functions: its header stays printed for a grammar without an entry group)
  const reuseFamily = SITES ? '' : `\n// ---- reuse family: generated from src/ir/reuse-family.ts (shared by the TS / Go / Rust targets) ----\n\n`;
  const editBody = goEditBody(ir, shared, SITES, true), stopArg = shared.relexHolds(ir) && ir.slash ? ', nil' : '';
  // Whether the arena holds too much garbage to adopt from it again (the edit then parses afresh):
  // THE RULE, the Rust target's too (should_reclaim_arena). Each of the arena's two lists is measured
  // against what the tree holds of it NOW (one walk counts both): the node list against the live
  // nodes (or the last fresh parse's count, when that is larger), the kid list against the live kid
  // slots. The kid list needs its own measure: an edit near the root (a reuse site's parent, the
  // entry rule of a top-level plan) appends the root's whole kid range again while it builds only a
  // few nodes. A count taken at the last fresh parse is not the bound: the document it measured may
  // be gone (grown, the reclaim fires with no garbage; shrunk, the garbage of a larger text stays).
  // The counts are KEPT from edit to edit, not walked per edit (engine.liveFor): the first decision after a parse
  // afresh walks the tree once; an edit that adopted then moves them by exactly what it changed (liveAfter): the
  // nodes it built are added, the old tree's nodes it did not take are subtracted. Both are found without the adopted
  // subtrees being entered: the new tree is walked down to its first old nodes (ids below nb, the node list's length
  // before the edit: the arena only grows between two parses afresh), which are marked; the old tree is walked down
  // to the marked ones. An old node the new tree holds is under a marked one with its whole subtree (adopting moves a
  // subtree in place and never changes a node's kid list), so
  // new = old - (old tree outside the marked subtrees) + (new tree above them), for nodes and for kid slots alike.
  // With validation on, every moved count is compared with the walk's (the document's treeEq).
  // (The rule is printed here and in target-rust.ts: the arena and its Node are each target's own, and the TS target
  // has no arena to reclaim. The walks are src/ir/arena-family.ts's, over arenaWalk.)
  const reclaimFns = `
func (p *engine) shouldReclaim(root int32) bool {
	if root < 0 || p.arenaBaseline == 0 { return false }
	if p.liveFor != root+1 { w := p.walk(); p.liveN, p.liveK = w.arLive(int(root), 0); p.liveFor = root + 1 }
	live, liveKids := p.liveN, p.liveK
	lim := p.arenaBaseline
	if live > lim { lim = live }
	return len(p.nodes) > arenaCompactK*lim || len(p.kids) > arenaCompactK*liveKids
}
// editRoom: room in the arena for an edit that keeps it, made before its parse (shouldReclaim ran just before): for what the arena
// takes until it is compacted (room.algo.ts editRoomFor), and one edit beyond.
func (p *engine) editRoom(root int32) {
	n, k, lim := len(p.nodes), len(p.kids), max(p.arenaBaseline, p.liveN)
	// the kids of one edit: as many as the one before it appended (none did since a parse afresh or a compaction: n is the baseline),
	// or the root's
	if n == p.arenaBaseline { p.editK = k }
	need := max(int(p.nodes[root].KidCount), k-p.editK)
	if s := n>>5; cap(p.nodes)-n < s { p.nodes = regrown(p.nodes, s+editRoomFor(n, p.liveN, arenaCompactK*lim, k, p.liveK, arenaCompactK*p.liveK)) }
	if s := need+k>>5; cap(p.kids)-k < s { p.kids = regrown(p.kids, s+editRoomFor(k, p.liveK, arenaCompactK*p.liveK, n, p.liveN, arenaCompactK*lim)) }
	p.editK = k
}
// regrown is s with room for n more elements.
func regrown[T any](s []T, n int) []T {
	g := make([]T, len(s), len(s)+n)
	copy(g, s)
	return g
}
// After an edit that kept the arena made the tree at root from the one at oldRoot (nb nodes in the list before it):
// the kept counts become root's. Counts kept for another tree, or none, stay as they are (the next decision
// walks). check: whether they equal the walk's.
func (p *engine) liveAfter(oldRoot, root int32, nb int, check bool) bool {
	if root < 0 || oldRoot < 0 || p.liveFor != oldRoot+1 { return true }
	if int(root) < nb {
		// the new tree is a node of the old one: its count is not kept
		p.liveFor = 0
		return true
	}
	words := (nb + 63) >> 6
	if cap(p.liveMark) < words { p.liveMark = make([]uint64, words) }
	w := p.walk()
	w.m = p.liveMark[:words]
	n, k := w.arLive(int(root), nb)
	dn, dk := w.arLiveOld(int(oldRoot))
	for i := range w.m { w.m[i] = 0 }
	p.liveN, p.liveK, p.liveFor = p.liveN+n-dn, p.liveK+k-dk, root+1
	if check {
		cn, ck := w.arLive(int(root), 0)
		return cn == p.liveN && ck == p.liveK
	}
	return true
}
// The engine's arena to the walks, their stack on top of the parse's scratch (its memory reused: the walk leaves it
// as it found it).
func (p *engine) walk() arenaWalk { return arenaWalk{nodes: p.nodes, kids: p.kids, st: &p.scratch} }
// An adopted subtree moved in place (a leaf: its new handle), its walk on top of the scratch st (the caller's: one
// that appends to a copy of p.scratch gives that copy, so the walk does not overwrite what it appended).
func (p *engine) shift(st *[]int32, h int32, byteDelta, tokDelta int) int32 {
	w := arenaWalk{nodes: p.nodes, kids: p.kids, st: st${VOIDS_GO ? ', voids: p.voids, bd: byteDelta' : ''}}
	return int32(w.arShift(int(h), tokDelta))
}
// ── The compaction (src/ir/arena-family.ts): when the rule fires, the live tree slid to the front of the arena ──
${shared.arenaFamily(VOIDS_GO, goLoweringFor('p', 'engine'))}
// Its externs over this engine's arena, its forwarding list (cfwd, dropped by arCut) and the old rows (ob / oh: the
// document's table, which siteBegin gave the edit).
${VOIDS_GO ? 'func (p *engine) arVoidsSet(on bool) { p.voids = on }\n' : ''}func (p *engine) arKidStart(i int) int { return int(p.nodes[i].KidStart) }
func (p *engine) arKidCount(i int) int { return int(p.nodes[i].KidCount) }
func (p *engine) arKid(s int) int { return int(p.kids[s]) }
func (p *engine) arKidSet(s, x int) { p.kids[s] = int32(x) }
func (p *engine) arKidsDown(from, to, n int) { copy(p.kids[to:to+n], p.kids[from:from+n]) }
func (p *engine) arMove(from, to, ks int) { nd := p.nodes[from]; nd.KidStart = uint32(ks); p.nodes[to] = nd }
// (the arena is now the tree, its root the last node: the rule's counts and baseline are the arena's)
func (p *engine) arCut(n, k int) {
	p.nodes, p.kids, p.cfwd = p.nodes[:n], p.kids[:k], nil
	p.arenaBaseline, p.liveN, p.liveK, p.liveFor = n, n, k, int32(n)
}
func (p *engine) fwdOpen(n int) { p.cfwd = make([]int32, n) }
func (p *engine) fwdAt(i int) int { return int(p.cfwd[i]) }
func (p *engine) fwdSet(i, x int) { p.cfwd[i] = int32(x) }
func (p *engine) rowCount() int { return len(p.oh) }
func (p *engine) rowKind(r int) int { return int(p.ob[r*${SITE_W}+5]) & 3 }
func (p *engine) rowNode(r int) int { return int(p.oh[r]) }
func (p *engine) rowNodeSet(r, x int) { p.oh[r] = int32(x) }
func (p *engine) arCheck(ok bool, what int) { if !ok { panic("arena compaction: " + [...]string{"", "a kid above its parent", "kid ranges out of order", "a row's node is not in the tree"}[what]) } }
`;
  // The row table (one struct, embedded in the direct engine, and for an entry group in the builder
  // engine too, which share its family and its document's table handling).
  const T = goLoweringFor('t', 'siteTab');
  const W = SITE_W;
  const siteFns = SITES ? `${reclaimFns}
// ── Reuse sites (parser-ir.ts SitePlan): the row table (reuse-family.ts) ──
// A node a site made has a row: its tokens, the tokens its parse read, its span, its node. Rows are
// made only by the recording forms (a Doc's parses, rec): Parse and ParseWith run the plain forms.${FLAT_SITES ? `
// An entry group: a row per iteration of the entry repetition (siteIter); its rows partition the
// tokens in order, are found by a search on token end (siteSeek) and adopted in runs (siteRun).` : `
// Rows in PRE-order (reuse-family.ts): a row's slot is taken when its site opens and filled when it
// closes, its sub-rows are the size - 1 rows after it, token start ascends with the row (siteSeek: one
// binary search finds the outermost row at a token), and runs of sibling rows are taken as one block.
// A recording-form frame that undoes puts the table's length tn back, so the rows are those of the site
// nodes alive in the arena; where a longest match drops a beaten candidate from the child stack and
// leaves its nodes in the arena, the winner's rows move down over its rows (rowsDown).`}
// The table of the parse running (tb: ${W} ints per row, th: the rows' nodes; tn rows are alive),
// recorded while rec; the document's table before the edit (ob nil: nothing to adopt), its nodes, and
// the edit (the tokens kept before it, the first new token after it, the token and text deltas); ra:
// the rows this parse adopted${FLAT_SITES ? '' : ` (a flat table; nested: reuse-family.ts siteCommit counts them); the
// old rows that start before the edit (reuse-family.ts siteZone: rows [0, rGa), absolute; the rows after
// it relative to the end) and what a row the parse makes from rSufTok on is relative to (rSd
// tokens, rSb bytes); iv: the blocks of old rows this edit shifted (siteShift), in order`}.
type siteTab struct {
	rec bool${ir.slash ? '\n\tdem bool // a demand made: no rows kept' : ''}
	tb, th []int32
	tn int
	ob, oh []int32
	ra int${FLAT_SITES ? '' : `
	iv []int32
	// (its first storage, in the engine: no allocation per edit until the list outgrows it)
	ivBuf [512]int32
	rGa, rSufTok, rSd, rSb int${ENTRY_SITES ? '\n\trMarked int // the end of the furthest old block siteShift marked in this edit (siteAdopt\'s rest)' : ''}
	rHint int // the old row after the last block adopted (siteSeek starts there)`}
	rPrefix, rSuf, rTd, rBd int${FLAT_SITES ? '\n\trSd, rSb int // the new text\'s token count and length' : ''}
	// held: the parse keeps the document's tree and table (they are read, or the edit is undone to them), so it appends to
	// the arena; else it begins the arena again. ob does not say it: the table of a text without a node of a site is empty.
	held bool
	rEnd bool // an unlisted run was moved (siteHold)${REC_ROWS_GO ? `
	// (a recovery build: a total document's recovering parse records and adopts too) rcv: its recovering parse
	// runs; obRec: the table read is a recovered tree's; rb: the re-binds open (no recording form is called under one)
	rcv, obRec bool
	rb int` : ''}
}
func (t *siteTab) siteRoom(rows int) {${FLAT_SITES ? `
${siteGrowGo(W)}
	if n := rows - len(t.th); n > 0 { t.th = append(t.th, make([]int32, n+len(t.th)/2+64)...) }` : `
	// (the test inlined, the growth not)
	if rows*${W} > len(t.tb) || rows > len(t.th) { t.siteGrow(rows) }`}
}${FLAT_SITES ? '' : `
func (t *siteTab) siteGrow(rows int) {
	// (an edit's own rows are few, or about as many as the document has: grown a second time, it has room for as many, but for no
	// more than eight times the rows it is grown for: the document lets a larger one go, and one that every edit grew and let go would cost each its whole length)
	if len(t.tb) > 0 && rows*${W} < len(t.ob) { rows = min(len(t.ob)/${W}, rows*8) }
${siteGrowGo(W)}
	if n := rows - len(t.th); n > 0 { t.th = append(t.th, make([]int32, n+len(t.th)/2+64)...) }
}`}
func (t *siteTab) siteNew(i int) int { return int(t.tb[i]) }
func (t *siteTab) siteNewSet(i int, x int) { t.tb[i] = int32(x) }
func (t *siteTab) siteOld(i int) int { return int(t.ob[i]) }
${FLAT_SITES ? '' : 'func (t *siteTab) siteOldSet(i int, x int) { t.ob[i] = int32(x) }\nfunc (t *siteTab) siteSuf() int { return t.rSufTok }\nfunc (t *siteTab) siteSd() int { return t.rSd }\nfunc (t *siteTab) siteIvLen() int { return len(t.iv) >> 1 }\nfunc (t *siteTab) siteIv(i int) int { return int(t.iv[i]) }\nfunc (t *siteTab) siteIvIns(i, lo, hi int) { t.iv = append(t.iv, 0, 0); copy(t.iv[2*i+2:], t.iv[2*i:]); t.iv[2*i], t.iv[2*i+1] = int32(lo), int32(hi) }\n'}${FLAT_SITES ? `func (t *siteTab) siteTake(from, at, rows int) { copy(t.tb[at*${W}:(at+rows)*${W}], t.ob[from*${W}:(from+rows)*${W}]) }` : `func (t *siteTab) siteIvCut(n int) { t.iv = t.iv[:2*n] }
// The document's table changed in place (reuse-family.ts siteCommit), its nodes with it: ob as long as its storage, oh its rows.
func (t *siteTab) siteOldRoom(rows int) {
	if n := rows*${W} - len(t.ob); n > 0 { t.ob = append(t.ob, make([]int32, n+len(t.ob)/2)...) }
	if n := rows - len(t.oh); n > 0 { t.oh = append(t.oh, make([]int32, n)...) }
}
func (t *siteTab) siteOldMove(from, to, rows int) {
	copy(t.ob[to*${W}:(to+rows)*${W}], t.ob[from*${W}:(from+rows)*${W}])
	copy(t.oh[to:to+rows], t.oh[from:from+rows])
}
func (t *siteTab) siteKeep(i, at, n int) {
	copy(t.ob[at*${W}:(at+n)*${W}], t.tb[i*${W}:(i+n)*${W}])
	copy(t.oh[at:at+n], t.th[i:i+n])
}
func (t *siteTab) siteOldEnd(rows int) { t.oh = t.oh[:rows] }`}
${shared.siteFamily(ir, T, goNeed('rowsDown') ? [] : ['siteMove'])}
// A document's table: its rows, their nodes (ok false: no tree to adopt from), and the buffers of the
// table before it, for the next parse (never the table the parse reads).
// n, ln: the token count and text length the table's rows after its edit are relative to (its text's).
// p, s: how many tokens that text shares with the document's lists at the start and at the end.
type siteDoc struct { tb, th []int32; ok bool; freeTb, freeTh []int32; n, ln, p, s int${REC_ROWS_GO ? '; rec bool /* the table is a recovered tree\'s (a total document marks it) */' : ''} }
// Before a document's parse: it records a table, and adopts from the document's (old) for the edit
// given by the tokens kept before it, the first new token after it and its deltas.
func (t *siteTab) siteBegin(st *siteDoc, old bool, prefix, sufStart, tokDelta, byteDelta, newN, newLen int) {
	t.rec, t.rEnd, t.held = true, false, old && st.ok
	t.ob, t.oh = nil, nil
	if t.held { t.ob, t.oh = st.tb, st.th }${FLAT_SITES ? '\n\tt.rSd, t.rSb = newN, newLen' : `
	if t.iv == nil { t.iv = t.ivBuf[:0] }
	t.rSufTok, t.rSd, t.rSb, t.iv = 1<<30, newN, newLen, t.iv[:0]
	if t.ob != nil {
		rows, oldN := len(t.oh), newN-tokDelta
		t.siteZone(rows, prefix, sufStart-tokDelta, oldN)
		t.rGa, t.rSufTok = t.siteAt(rows, prefix, oldN), sufStart
	}`}${REC_ROWS_GO ? `
	t.rcv, t.obRec, t.rb = false, t.held && st.rec, 0` : ''}
	t.rPrefix, t.rSuf, t.rTd, t.rBd = prefix, sufStart, tokDelta, byteDelta
	t.tb, t.th, t.tn = st.freeTb[:cap(st.freeTb)], st.freeTh[:cap(st.freeTh)], 0
	t.ra = 0${FLAT_SITES ? '' : `; t.rHint = 0${ENTRY_SITES ? '; t.rMarked = 0' : ''}`}
	st.freeTb, st.freeTh = nil, nil
}
// After it: an accepted parse's table becomes the document's (the nodes the edit reused are
// returned); a rejected one leaves the document none.
func (t *siteTab) siteEnd(st *siteDoc, accepted bool) int {
	reused := 0
	if accepted {
		// (th cut to the rows: siteSeek searches len(oh) rows)
		${FLAT_SITES ? `reused = t.ra
		st.freeTb, st.freeTh = st.tb, st.th
		st.tb, st.th, st.ok = t.tb, t.th[:t.tn], true` : `// (the table the parse adopted from is changed in place, the parse's own is the next one's to fill)
		if t.held {${ir.slash ? '\n\t\t\tt.ob, t.oh = st.tb, st.th // (a demand cut them off: lgPush)' : ''}
			reused = t.siteCommit(t.tn)
		}
		if reused > 0 {
			st.tb, st.th, st.freeTb, st.freeTh = t.ob, t.oh, t.tb, t.th
			// (one the first edit in a long expression filled, and the next ones do not need, is let go)
			if len(t.tb) > ${SITE_W * 8}*(t.tn+64) { st.freeTb, st.freeTh = nil, nil }
		} else {
			st.freeTb, st.freeTh = st.tb, st.th
			st.tb, st.th, st.ok = t.tb, t.th[:t.tn], true
		}`}
		st.n, st.ln, st.p, st.s = t.rSd, t.rSb, t.rSd, t.rSd${ir.slash ? `
		if t.dem { st.freeTb, st.freeTh = t.tb, t.th; st.tb, st.th, st.ok = nil, nil, false }` : ''}
	} else {
		st.freeTb, st.freeTh = t.tb, t.th
		st.tb, st.th, st.ok = nil, nil, false
	}
	t.rec, t.held = false, false${REC_ROWS_GO ? `
	st.rec = false // (the caller marks a recovered tree's table)` : ''}
	t.ob, t.oh, t.tb, t.th, t.tn = nil, nil, nil, nil, 0${ir.slash ? '; t.dem = false' : ''}
	return reused
}
// After a strict document's rejected parse: the document keeps its table (the nodes moved, iv, are moved back before); false: it cannot.
func (t *siteTab) siteHold(st *siteDoc) bool {
	if !t.held || t.rEnd { t.siteEnd(st, false); return false }
	st.freeTb, st.freeTh = t.tb, t.th
	t.rec, t.held = false, false
	t.ob, t.oh, t.tb, t.th, t.tn = nil, nil, nil, nil, 0${ir.slash ? '; t.dem = false' : ''}
	return true
}
${FLAT_SITES ? `// One iteration of the entry repetition (F) from the position, in a document's parse: the old row
// that starts here adopted with the run of rows after it, or the iteration parsed and its row made
// (an iteration that consumed nothing has none); the look extent folded back.
func (p *engine) siteIter(F func() bool, rid int) bool {
	if p.ob != nil {
		if r := p.siteSeek(len(p.oh), p.pos, rid, p.rPrefix, p.rSuf, p.rTd); r >= 0 { p.siteAdoptRun(r, rid); return true }
	}
	s0, sb, svM, svP := p.pos, len(p.scratch), p.maxLook, p.peekEnd
	p.lookReset()
	ok := F()
	ext := p.pos
	if l := p.lookEnd(); l > ext { ext = l }
	if ok && p.pos > s0 {${ENTRY_MULTI ? `
		// k children: one row (row id rid) for one, else k slot rows (row id 0) and the iteration's head
		// row (kind 3, size k + 1); a slot row: its child's first token and span, the head's end and ext.
		k, tn := len(p.scratch)-sb, p.tn
		for j := 0; j < k; j++ {
			h := p.scratch[sb+j]
			ts, id := s0, rid
			if k != 1 {
				id = 0
				if h < 0 { ti, _ := decodeLeaf(h); ts = int(ti) } else { ts = int(p.nodes[h].TokStart) }
			}
			p.siteRow(tn+j, ts, p.pos, ext, 1, id, 1)
			p.th[tn+j] = h
		}
		if k != 1 {
			p.siteRow(tn+k, s0, p.pos, ext, k+1, rid, 3)
			p.th[tn+k] = 0
			k++
		}
		p.tn = tn + k` : `
		if len(p.scratch) != sb+1 || p.scratch[sb] < 0 { panic("reuse site: an iteration of the entry repetition left " + fmt.Sprint(len(p.scratch)-sb) + " children, not one node") }
		h := p.scratch[sb]
		p.siteRow(p.tn, s0, p.pos, ext, 1, rid, 1)
		p.th[p.tn] = h
		p.tn++`}
	}
	if svP > svM { svM = svP }
	if ext > svM { svM = ext }
	p.maxLook = svM
	return ok
}
// The run of old rows from r (siteRun: how many) taken as the iterations from the position: the
// rows copied as one block, their nodes pushed, the position after the last. After the edit each
// node is moved in place, and the run is the rest of the text. An entry row is adopted at most once
// in an edit and never dropped again (the entry repetition never goes back over an iteration).
func (p *engine) siteAdoptRun(r, rid int) {
	count := p.siteRun(len(p.oh), r, p.pos, rid, p.rPrefix)
	tn, td, bd := p.tn, 0, 0
	if p.pos >= p.rPrefix { td, bd = p.rTd, p.rBd }
	if td != 0 || bd != 0 { p.rEnd = true }
	p.siteTakeRun(r, tn, count, td)
	hs := p.th[tn : tn+count]
	copy(hs, p.oh[r:r+count])${ENTRY_MULTI ? `
	// (a head row's children are the slot rows before it; a slot row is no node of the count; a
	// moved leaf is a new handle)
	look := p.maxLook
	for i, q := 0, tn*${W}; i < count; i, q = i+1, q+${W} {
		if e := int(p.tb[q+2]); e > look { look = e }
		if p.tb[q+4] != 0 { p.ra++ }
		if p.tb[q+5]&3 == 3 { continue }
		if td != 0 || bd != 0 { hs[i] = p.shift(&p.scratch, hs[i], bd, td) }
		p.scratch = append(p.scratch, hs[i])
	}
	p.maxLook = look
	p.tn = tn + count` : `
	if td != 0 || bd != 0 { for _, h := range hs { p.shift(&p.scratch, h, bd, td) } }
	p.scratch = append(p.scratch, hs...)
	look := p.maxLook
	for q := tn*${W} + 2; q < (tn+count)*${W}; q += ${W} { if e := int(p.tb[q]); e > look { look = e } }
	p.maxLook = look
	p.tn = tn + count
	p.ra += count`}
	p.pos = min(int(p.tb[(tn+count)*${W}-${W - 1}]), len(p.toks)) // (POSITION: a number out of a table)
}
// validate: the entry group's rows against the old tree: one row per root child, in order, the
// rows partitioning the tokens, each row's node and span its child's (over its text's tokens, vtk).
func (p *engine) assertEntriesVsNodes(st *siteDoc, oldRoot int32) {
	old := &p.nodes[oldRoot]
	rows := len(st.th)${ENTRY_MULTI ? `
	// (head rows and slot rows: the root's children are the slots' nodes in order; each head's tokens
	// follow the one before, its slot rows end where it ends, its size counts them)
	tb, kid, prevEnd, sub := st.tb, uint32(0), int32(0), 0
	for i, o := 0, 0; i < rows; i, o = i+1, o+${W} {
		kind := tb[o+5] & 3
		if tb[o+4] != 0 {
			if tb[o] >= tb[o+1] || tb[o+2] < tb[o+1] || (i > 0 && tb[o] != prevEnd) { panic("tok span entry " + fmt.Sprint(i)) }
			if (kind == 3 && int(tb[o+3]) != sub+1) || (kind != 3 && (tb[o+3] != 1 || sub != 0)) { panic("size entry " + fmt.Sprint(i)) }
			for q := o - sub*${W}; q < o; q += ${W} { if tb[q+1] != tb[o+1] || tb[q+2] != tb[o+2] || tb[q] < tb[o] { panic("slot row of entry " + fmt.Sprint(i)) } }
			prevEnd, sub = tb[o+1], 0
			if kind == 3 { continue }
		} else {
			if kind == 3 { panic("slot entry " + fmt.Sprint(i)) }
			sub++
		}
		if kind != 1 || kid >= old.KidCount { panic("slot entry " + fmt.Sprint(i)) }
		h := p.kids[old.KidStart+kid]
		kid++
		if st.th[i] != h { panic("slot entry " + fmt.Sprint(i)) }
		// (a leaf's token index is checked)
		ts := uint32(0)
		if h < 0 { ti, _ := decodeLeaf(h); ts = uint32(ti) } else { ts = p.nodes[h].TokStart }
		if uint32(tb[o]) != ts { panic("tokens entry " + fmt.Sprint(i)) }
	}
	if sub != 0 || kid != old.KidCount { panic("entry count vs root kids: " + fmt.Sprint(kid) + " vs " + fmt.Sprint(old.KidCount)) }` : `
	if rows != int(old.KidCount) { panic("entry count vs root kids: " + fmt.Sprint(rows) + " vs " + fmt.Sprint(old.KidCount)) }
	for i, o := 0, 0; i < rows; i, o = i+1, o+${W} {
		h := p.kids[old.KidStart+uint32(i)]
		tb := st.tb
		if tb[o] > tb[o+1] || tb[o+2] < tb[o+1] || (i > 0 && tb[o-${W}+1] != tb[o]) { panic("tok span entry " + fmt.Sprint(i)) }
		if tb[o+3] != 1 || tb[o+5]&3 != 1 || st.th[i] != h || h < 0 { panic("slot entry " + fmt.Sprint(i)) }
		nd := &p.nodes[h]
		if uint32(tb[o]) != nd.TokStart || uint32(tb[o+1]) != nd.TokEnd { panic("tokens entry " + fmt.Sprint(i)) }
	}`}
}
` : `// A site's call F of row id rid (a rule's recording form; in an entry group one iteration of the entry
// repetition): the old row that starts here adopted (run: the site is a repetition's whole body, and the
// rows of the iterations after it with it), else the call, its node's row made (an empty node has none:
// nothing of it could be adopted); the look extent folded back.
func (p *engine) site(F func() bool, rid int, run bool) bool {${SITE_WORD ? `
	// (the row's key: the row id and the context word the node is parsed under: its parse reads it)
	rid |= int(p.ctx) << ${SITE_WORD_SHIFT}` : ''}
	if p.ob != nil {
		if r := p.siteSeek(len(p.oh), p.pos, rid, p.rPrefix, p.rSuf, p.rHint); r >= 0 && p.siteAdopt(r, rid, run${REC_ROWS_GO ? ', -1, -1' : ''}) { return true }
	}
	s0, sb, tn0, svM, svP := p.pos, len(p.scratch), p.tn, p.maxLook, p.peekEnd${HOLD_GO ? '\n\tsm := len(p.lg)' : ''}
	p.lookReset()
	// (the node's row is slot tn0: taken now, filled below; the rows its parse makes follow it.
	// dup: the site call around this one started at this token: no row, siteSeek could not find it.
	// An open slot holds s0 absolute (siteRow writes the row as the table holds it at close), a closed
	// row its start as the table holds it: the row before is read as a start (a relative one, < 0, plus
	// the token count))
	// (z >> 31 is -1 for a relative start, 0 for an absolute one: no branch on the zone)
	dup := false
	if tn0 > 0 {
		z := p.tb[(tn0-1)*${SITE_W}]
		dup = int(z)+(p.rSd&int(z>>31)) == s0
	}
	if !dup { p.siteRoom(tn0 + 1); p.tb[tn0*${SITE_W}] = int32(s0); p.tn = tn0 + 1 }
	// The nesting limit (target-ts.ts _site): the call gets the levels left, R, in DEPTH_QUANT steps;
	// the budget it ends with bounds the levels it reached (hq steps: the row's flags).
	b0, R := p.bud, p.bud+p.room
	if p.deepAt < 0 { nb := R; if nb > ${DEPTH_QUANT} { nb = ${DEPTH_QUANT} }; p.bud, p.room = nb, R-nb }
	ok := F()
	hq := 0
	if p.deepAt < 0 { h := p.bud; hq = (h + ${DEPTH_QUANT - 1}) >> ${Math.log2(DEPTH_QUANT)}; nb := b0; if h > nb { nb = h }; p.bud, p.room = nb, R-nb }
	ext := p.pos
	if l := p.lookEnd(); l > ext { ext = l }${SITE_TF ? `
	// Nor has a node whose parse noted a refused template piece (tfEnd past its first token) that is the
	// farthest token it examined (ext <= tfEnd): only then can the register its parse wrote decide
	// rejectDiag, which an adopting run (no register written, the row's look taken) would miss
	// (docs/REGIONS.md, the refused-piece rule).` : ''}
	if dup { if !(ok && p.pos > s0${SITE_TF ? ' && (p.tfEnd <= s0 || p.tfEnd < ext)' : ''}) { p.tn = tn0 } } else if ok && p.pos > s0${SITE_TF ? ' && (p.tfEnd <= s0 || p.tfEnd < ext)' : ''} {
		if len(p.scratch) != sb+1 || p.scratch[sb] < 0 { panic("reuse site: the rule left " + fmt.Sprint(len(p.scratch)-sb) + " children, not one node") }
		h := p.scratch[sb]
		p.siteRow(tn0, s0, p.pos, ext, p.tn-tn0, rid, 1|hq<<2)
		p.th[tn0] = h
	} else { p.tn = tn0 }
	if svP > svM { svM = svP }${HOLD_GO ? '\n\tif len(p.lg) > sm { svM = p.lookMap(sm, svM) }' : ''}
	if ext > svM { svM = ext }
	p.maxLook = svM
	return ok
}
// Old row r taken as the node at the position, and with it (run) the rows of the iterations after it for
// as long as the site would adopt each: the next row (the row after r's sub-rows) starts where the one
// before ends, has the site's key and passes siteSeek's tests. The rows are one slot of the parse's table
// (siteTakeRows), each block's node pushed, the position after the last. After the edit each node is moved in place
// (siteShift: once per edit; a row it refuses ends the run, and is parsed when it is the first).${ENTRY_SITES ? `
// An entry run needs no test per iteration where no row of it was shifted:
//  before the edit, it ends at the first iteration whose parse read past the prefix (its sub-rows need
//  no test: a sub-row's look lies inside its row's, validate: assertRowsVsNodes);
//  the iterations follow one another and share the key (the context word is the entry rule's in every
//  iteration: a context change is scoped to the call that makes it);
//  rest: after the edit, when no old row from r on was shifted in this edit (rMarked): the new tokens
//  from here are the old ones from row r and an iteration's parse depends on nothing before its first
//  token, so every row from r on is taken. The run is listed as one block (siteShift): the parse can still
//  be refused, past the nesting limit, and the recovering parse then adopts these rows again.
// Each block's node is pushed as the run passes it.` : `
// Each block's node is pushed as the run passes it.`}
func (p *engine) siteAdopt(r, rid int, run bool${REC_ROWS_GO ? ', lim, set int' : ''}) bool {
	// (the tables and the edit as locals: Go reloads a field after every call and store in a loop)
	ob, oh, rows, suf, prefix := p.ob, p.oh, len(p.oh), p.pos >= p.rSuf, p.rPrefix
	moved := suf && (p.rTd != 0 || p.rBd != 0)${ENTRY_SITES ? `${REC_ROWS_GO ? `
	// (the recovering parse runs, or the old table is a recovered tree's: an attempt may be undone and its rows
	// adopted again, and a recovered tree's top rows are not all entry rows that partition the tokens: an entry
	// run then needs every test, and no row is final where it is adopted: siteEnd counts the table)
	plain := !p.rcv && !p.obRec` : ''}
	rest := ${REC_ROWS_GO ? 'plain && ' : ''}suf && rid == ${ENTRY_GID} && p.rMarked <= r` : ''}
	// (end: the last iteration's end; ext: the furthest look; nest: some row has sub-rows; the rows'
	// coordinates: absolute before the edit, relative to the end after it (sd: what to add); a run
	// before the edit stays in the rows that start before it (rGa))
	// (each block's node pushed as it passes, sc: the scratch until the run is known)
	e, end, ext, sd, sc := r, int32(0), int32(-1 << 31), 0, p.scratch
	if suf { sd = p.rSd } else { rows = p.rGa }
	// (the nesting limit: a row is adopted where its call's reach, hm steps at most, fits the levels left, R)
	// (compared as the flags hold it, hq << 2: hq * DEPTH_QUANT > R exactly when hq << 2 > R >> ${DEPTH_ROW_SHIFT})
	rq, hm := int32((p.bud+p.room)>>${DEPTH_ROW_SHIFT}), int32(0)
	${ENTRY_SITES ? `if ${REC_ROWS_GO ? 'plain && ' : ''}rid == ${ENTRY_GID} && !suf {
		for e < rows {
			row := ob[e*${W} : e*${W}+${W}]
			if e != r && int(row[2]) > prefix { break }
			if row[2] > ext { ext = row[2] }
			sc = append(sc, oh[e])
			end = row[1]
			e += int(row[3])
		}
	} else if rest {
		// (the rest: its look read from the blocks' first rows, a sub-row's look inside its row's)
		if moved { p.rEnd = true; p.siteIvIns(p.siteIvLen(), r, rows); p.rMarked = rows }
		for e < rows {
			row := ob[e*${W} : e*${W}+${W}]
			if row[2] > ext { ext = row[2] }
			if moved { p.shift(&sc, oh[e], p.rBd, p.rTd) }
			sc = append(sc, oh[e])
			end = row[1]
			e += int(row[3])
		}
	} else ` : ''}{
		// (the blocks' first rows visited, a row as a subslice: one bounds check for its fields)
		for e < rows {
			row := ob[e*${W} : e*${W}+${W}]
			if e != r && (row[0] != end || int(row[4]) != rid || (!suf && int(row[2]) > prefix)) { break }
			hq := row[5] & ${DEPTH_ROW_MASK}
			if hq > rq { break }
			if hq > hm { hm = hq }${REC_ROWS_GO ? `
			// (a block run of the recovering parse, enRun: the row's look ends more than 2 tokens before the bar
			// lim, and its first token is in the repetition's guard set; lim -1: a site's adoption, no test)
			if lim >= 0 {
				dl := sd
				if int(row[2])+dl+2 >= lim { break }
				if set >= 0 {
					t, w := &p.toks[int(row[0])+dl], set>>5
					if (_tokenSets[t.Lid][w]|_tokenSets[_tokenSetKid+int(t.Kid)][w])&(1<<(set&31)) == 0 { break }
				}
			}` : ''}
			if moved {
				how := p.siteShift(e)
				if how < 0 { break }
				if how > 0 {
					p.shift(&sc, oh[e], p.rBd, p.rTd)${ENTRY_SITES ? `
					if x := e + int(row[3]); x > p.rMarked { p.rMarked = x }` : ''}
				}
			}
			if row[2] > ext { ext = row[2] }
			sc = append(sc, oh[e])
			end = row[1]
			e += int(row[3])
			if !run { break }
		}
	}
	if e == r { return false }
	if h := int(hm) << ${DEPTH_ROW_SHIFT}; h > p.bud { p.room -= h - p.bud; p.bud = h }
	p.scratch = sc
	tn := p.tn
	p.siteTakeRows(r, tn, e-r)
	if look := int(ext) + sd; look > p.maxLook { p.maxLook = look }
	last := min(int(end)+sd, len(p.toks)) // (POSITION: a number out of a table)
	p.pos, p.tn, p.rHint = last, tn+1, e
	return true
}
// validate: the rows against the old tree. Every row: its tokens and look, its sub-rows (the rows after
// it) inside the row's around it, its node in the tree with the row's span and tokens.${ENTRY_SITES ? `
// The entry group's rows (row id ${ENTRY_GID}): one per root child, in order, partitioning the tokens.` : `
// The outermost rows: in token order.`}
// rowsAbs: a copy of a table's rows with every position absolute (validate; reuse-family.ts: a row
// whose start is negative holds its positions relative to the end, n tokens). It checks
// that the absolute rows come before the relative ones (siteSeek's unsigned search relies on it).
func rowsAbs(tb []int32, rows, n int) []int32 {
	out := append([]int32(nil), tb[:rows*${W}]...)
	rel := false
	for o := 0; o < len(out); o += ${W} {
		if out[o] >= 0 && rel { panic(fmt.Sprintf("row %d: an absolute row after a relative one", o/${W})) }
		if out[o] < 0 {
			rel = true
			out[o], out[o+1], out[o+2] = out[o]+int32(n), out[o+1]+int32(n), out[o+2]+int32(n)
		}
	}
	return out
}
func (p *engine) assertRowsVsNodes(st *siteDoc, oldRoot int32) {
	tb, rows := rowsAbs(st.tb, len(st.th), st.n), len(st.th)
	in := make([]bool, len(p.nodes))
	stack := []int32{oldRoot}
	for len(stack) > 0 {
		x := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		in[x] = true
		nd := &p.nodes[x]
		for i := uint32(0); i < nd.KidCount; i++ { if c := p.kids[nd.KidStart+i]; c >= 0 { stack = append(stack, c) } }
	}
	old := &p.nodes[oldRoot]
	kid, prevEnd := uint32(0), int32(0)
	_ = old
	open := []int{}
	for i, o := 0, 0; i < rows; i, o = i+1, o+${W} {
		size := int(tb[o+3])
		for len(open) > 0 && i >= open[len(open)-1]+int(tb[open[len(open)-1]*${W}+3]) { open = open[:len(open)-1] }
		if tb[o] >= tb[o+1] || tb[o+2] < tb[o+1] { panic("tok span row " + fmt.Sprint(i)) }
		if size < 1 || i+size > rows || tb[o+5]&3 != 1 { panic("size row " + fmt.Sprint(i)) }
		h := st.th[i]
		if h < 0 || int(h) >= len(in) || !in[h] { panic("row " + fmt.Sprint(i) + ": its node is not in the tree") }
		nd := &p.nodes[h]
		if uint32(tb[o]) != nd.TokStart || uint32(tb[o+1]) != nd.TokEnd { panic("span row " + fmt.Sprint(i)) }
		if len(open) > 0 {
			q := open[len(open)-1]
			qo := q * ${W}
			if tb[o] < tb[qo] || tb[o+1] > tb[qo+1] || tb[o+2] > tb[qo+2] || i+size > q+int(tb[qo+3])${ENTRY_SITES ? ` || tb[o+4]&${(1 << SITE_WORD_SHIFT) - 1} == ${ENTRY_GID}` : ''} { panic("sub-row " + fmt.Sprint(i) + " outside row " + fmt.Sprint(q)) }
		} else {${ENTRY_SITES ? `
			if tb[o+4]&${(1 << SITE_WORD_SHIFT) - 1} != ${ENTRY_GID} || tb[o] != prevEnd || kid >= old.KidCount || h != p.kids[old.KidStart+kid] { panic("entry row " + fmt.Sprint(i) + " vs root kid " + fmt.Sprint(kid)) }
			kid++` : `
			if tb[o] < prevEnd { panic("row " + fmt.Sprint(i) + " before the row ahead of it") }`}
			prevEnd = tb[o+1]
		}
		open = append(open, i)
	}${ENTRY_SITES ? `
	if kid != old.KidCount { panic("entry rows vs root kids: " + fmt.Sprint(kid) + " vs " + fmt.Sprint(old.KidCount)) }` : `
	_ = kid`}
}
`}` : '';
  // The Doc's parse. The parse that adopts is the parse: what it rejects is rejected (no second parse). Nothing is
  // adopted from a document without a tree.
  // An arena due for a reclaim is compacted first (arCompact: the tree and the table kept); the table is checked after.
  // A rejected parse leaves the tree and the table of the last text that was accepted as they were: the nodes it moved are moved
  // back, the ones it made cut off.
  const reparseFn = `// reparse: the parse of the text over toks, whose first prefix and last suffix tokens the table's text has too${ir.slash ? ' (bad: they end at the lexer error lerr)' : ''};
// the nodes reused, and (validation) whether the kept counts hold.
func (d *Doc) reparse(${reparseGo(ir, SITES)}) (reused int, liveOk bool) {
	p := &d.e
${SITES ? `	p.siteBegin(&d.st, d.root >= 0, prefix, len(toks)-suffix, len(toks)-d.st.n, len(d.text)-d.st.ln, len(toks), len(d.text))
	if d.root >= 0 { if p.shouldReclaim(d.root) { d.root = int32(p.arCompact(int(d.root))) } else { p.editRoom(d.root) } }
${ENTRY_SITES || !FLAT_SITES ? `	if p.vtk != nil && d.root >= 0 && d.st.ok { p.${FLAT_SITES ? 'assertEntriesVsNodes' : 'assertRowsVsNodes'}(&d.st, d.root) }\n` : ''}	nb, kb := len(p.nodes), len(p.kids)
` : ''}${ir.slash ? '	p.lxBad, p.lxK = bad, lerr\n	if !bad { p.gm, p.gl = d.toks, d.look }\n' : ''}	root := p.parse(d.text, toks)
${ir.slash ? '	p.gm, p.gl, p.mt, p.ml = nil, nil, nil, nil\n' : ''}${ir.slash ? '	d.lexErr = nil\n' + (relexCuts(ir) ? '	d.cut = nil\n	if cutOff(p.lxE) { d.cut = &cutText{} } else if p.lxE != nil { d.lexErr = lexError(d.text, p.lxE) }\n' : '	if p.lxE != nil { d.lexErr = lexError(d.text, p.lxE) }\n') : ''}	d.live = root >= 0
${SITES ? `	if !d.live {
${FLAT_SITES ? '' : `		if p.held && !p.rEnd { for i := 0; i < len(p.iv); i += 2 { p.shift(&p.scratch, d.st.th[p.iv[i]], -p.rBd, -p.rTd) } }
`}		if p.siteHold(&d.st) { p.nodes, p.kids = p.nodes[:nb], p.kids[:kb] } else { d.root = -1 }
		return 0, true
	}
	liveOk = p.liveAfter(d.root, root, nb, d.validate)
	d.root, p.vtk = root, nil
	if d.validate { p.vtk = append([]Tok{}, p.toks...) }
	return p.siteEnd(&d.st, true), liveOk` : `	d.root = root
	return 0, true`}
}
`;
  const treeEqFn = `${relexCuts(ir) ? `
${cutTextGo(ir)}` : ''}
// checkTreeEq compares p's tree for text with a fresh parse on a separate engine.
func (p *engine) checkTreeEq(text string, root int32) bool {
	// Match TS/Rust: incomplete parse (root>=0 but pos!=len) is not a tree.
	rootOk := root >= 0 && p.pos == len(p.toks)
	f := &engine{}${G('; f.goal = p.goal')}
	toks, err := ${lexReadsGoal(ir) ? 'lexInto(text, nil, f.lexIn())' : 'lexAll(text)'}
	${ir.slash ? 'f.lxBad, f.lxK = err != nil, err // (as parseText: the tokens before a lex error, whose forms the parse demands)' : 'if err != nil { return !rootOk }'}
	fresh := f.parse(text, toks)
	freshOk := fresh >= 0 && f.pos == len(f.toks)${ir.slash ? ' && f.lxE == nil' : ''}
	if !rootOk || !freshOk { return rootOk == freshOk }
	var s1, s2 strings.Builder
	p.writeJSON(root, &s1)
	f.writeJSON(fresh, &s2)
	return s1.String() == s2.String()
}
`;
  return `type Edit struct { Start, End int; Text string }
// A document's lexer state after a token, beside the token itself (its list of Toks, index for index), in 32 bits. No field can
// come round: a text has at most ${LEAF_TOKS} tokens, so at most as many open brackets, and a count that need not be exact stops at
// its largest value.
type alignMeta uint32
${{
    brackets: `// flags (3 bits), the open frames (3, at most 7), the open parens (26)
${goLibFn('amPd', `func amPd(m alignMeta) uint32 { return uint32(m >> 6) }
`)}${goLibFn('amTd', `func amTd(m alignMeta) uint32 { return uint32(m >> 3 & 7) }
`)}${goLibFn('amLc', `func amLc(m alignMeta) bool { return m&1 != 0 }
`)}${goLibFn('amLb', `func amLb(m alignMeta) bool { return m&2 != 0 }
`)}${goLibFn('amHd', `func amHd(m alignMeta) bool { return m&4 != 0 }
`)}func mkAlign(_, pd uint32, lc, lb, hd bool, td uint32) alignMeta {
	// (INLINING: relexMetaAfter, which holds this and runs for every token, costs 66 in the compiler's count (go build -gcflags=-m=2). Past 80
	// every token pays a call: with three values for the flags in place of the ors it cost 83, and opening a small file 5% more.)
	m := pd<<6 | td<<3
	if lc { m |= 1 }
	if lb { m |= 2 }
	if hd { m |= 4 }
	return alignMeta(m)
}`,
    flow: `// the open flow brackets
${goLibFn('amFd', `func amFd(m alignMeta) uint32 { return uint32(m) }
`)}func mkAlign(fd, _ uint32, _, _, _ bool, _ uint32) alignMeta { return alignMeta(fd) }`,
    word: `// the low (16 bits) and the high half (15) of a word, whether a frame is open
${goLibFn('amFd', `func amFd(m alignMeta) uint32 { return uint32(m & 0xffff) }
`)}${goLibFn('amPd', `func amPd(m alignMeta) uint32 { return uint32(m >> 16 & 0x7fff) }
`)}${goLibFn('amTd', `func amTd(m alignMeta) uint32 { return uint32(m >> 31) }
`)}func mkAlign(fd, pd uint32, _, _, _ bool, td uint32) alignMeta { return alignMeta(fd | pd&0x7fff<<16 | min(td, 1)<<31) }`,
  }[shared.metaLayout(ir)]}
${goLibFn('shiftTok', `func shiftTok(t Tok, delta int) Tok { t.Off += uint32(delta); t.End += uint32(delta); return t }
`)}${goLibFn('listSplice', `// list with its elements [a, b) replaced by from: in place where its capacity allows (the elements after b move once).
func listSplice[T any](list []T, a, b int, from []T) []T {
	n := len(list) + len(from) - (b - a)
	if len(from) != b-a {
		if n > cap(list) {
			out := make([]T, n, n+n/8+16)
			copy(out, list[:a])
			copy(out[a+len(from):], list[b:])
			copy(out[a:], from)
			return out
		}
		tail := list[b:]
		list = list[:n]
		copy(list[a+len(from):], tail)
	}
	copy(list[a:], from)
	return list
}
`)}type Align struct {
	OldN     int   \`json:"oldN"\`
	NewN     int   \`json:"newN"\`
	Prefix   int   \`json:"prefix"\`
	Suffix   int   \`json:"suffix"\`
	Relexed  int   \`json:"relexed"\`
	Reused   int   \`json:"reused"\`
	StreamEq *bool \`json:"streamEq,omitempty"\`
	TreeEq   *bool \`json:"treeEq,omitempty"\`
}
// A position of s (relex-family.ts editRange): 0 <= p <= len(s), not inside a UTF-8 sequence.
func editPos(s string, p int) bool { return p >= 0 && p <= len(s) && (p == len(s) || s[p]&0xC0 != 0x80) }
func editReject(start, end, n int) {
	panic(fmt.Sprintf("edit: start %d, end %d is not a range of the text (length %d)", start, end, n))
}
${relexFamily}${reuseFamily}
${treeEqFn}${siteFns}
// A Doc owns its tree: its engine (e) keeps the arena, parse stream and reuse metadata across
// edits, and b (the caller's CstBuilder under NewDocWith, the document's from then on: Workspace.held) is pointed at that tree after each call.
// It keeps the lexer's tokens, which the parser reads (tk), and the lexer state after each (toks, one
// meta per token), both made by the scan and by the relex of an edit (relex-family.ts).
type Doc struct { text string; root int32; toks []alignMeta; tk []Tok;${shared.relexTakes(ir) ? ' look []int;' : ''} lexErr *SyntaxError; align *Align; validate bool; b *CstBuilder; e engine${SITES ? '; st siteDoc' : ''}
	live bool // root is the text's tree (else the table's, kept: siteHold)${shared.relexHolds(ir) ? goHoldFields : ''}${relexCuts(ir) ? goCutFields : ''}
}
func (d *Doc) publish() { d.b.Nodes, d.b.Kids, d.b.Toks = d.e.nodes, d.e.kids, d.e.toks }
func NewDoc(src string) *Doc { return newDocCst(src, &CstBuilder{}${G(', 0')}) }${G(`
// NewDocGoal is NewDoc whose every parse, edits included, begins in goal g.
func NewDocGoal(src string, g Goal) *Doc { return newDocCst(src, &CstBuilder{}, g) }`)}
func newDocCst(src string, b *CstBuilder${G(', g Goal')}) *Doc {
	b.ws.free()
	b.ws.held = true
	d := &Doc{text: src, b: b}${G('; d.e.goal = g')}${ir.slash && SITES ? `
	d.e.st = &d.e.siteTab // (the table a demand drops: lgPush)` : ''}
	defer d.publish()
	var err *lexErr
	d.toks, d.tk, err${slResGo(ir, 'd.e.sl')} = scanMetaToks(src${gwGo(ir, 'g')})
	toks := d.tk
	// A text that does not lex: the state an edit to it leaves (no tokens, no tree; the next edit
	// relexes it all), so the Doc reaches every later text an edit makes (edited ≡ fresh).
${shared.relexHolds(ir) ? '\tif err != nil { d.stuck, d.base = true, src }\n' : ''}	d.root = -1
${ir.slash ? '' : `\tif err != nil { d.toks, d.tk = nil, nil; d.lexErr = lexError(src, err); return d }\n`}	// The arena grows as the parse fills it, as in ParseWith and in every edit: a reservation before
	// the parse, from the token count alone, is neither a fit nor a bound (6183a29, PR #126); the
	// growth measures how many nodes a token of this text makes (grown).
	d.e.nodes, d.e.kids = b.Nodes[:0], b.Kids[:0]
${hasSlashSkips(ir) ? '\td.e.slOk = true // (the opening lex records its slash tokens; an edit keeps no list: slLen makes one where asked)\n' : ''}	${reparseCall(ir, SITES, 'toks', '0', '0', 'err != nil', 'err')}
${ir.slash ? '\tif err != nil { d.toks, d.tk = nil, nil }\n' : ''}\treturn d
}
// CstJSON renders the Doc's current tree ("" when its text does not parse).
func (d *Doc) CstJSON() string {
	if d.Root() < 0 { return "" }
	var buf strings.Builder
	writeJSONWith(d.e.nodes, d.e.kids, d.e.toks, d.root, &buf)
	return buf.String()
}
func (d *Doc) SetValidate(v bool) { d.validate = v${SITES ? '; d.e.vtk = nil; if v && d.live { d.e.vtk = append([]Tok{}, d.e.toks...) }' : ''} }
func (d *Doc) Text() string { return d.text }
func (d *Doc) Root() int32 { if !d.live { return -1 }; return d.root }
// Tree is the tree of the current text: the builder that reads it and the handle of its root; false when the text
// has none (LexError, or ParseWith's error). Both are the document's own: read them before its next Edit.
func (d *Doc) Tree() (*CstBuilder, int32, bool) {
	if d.Root() < 0 { return nil, -1, false }
	return d.b, d.root, true
}
func (d *Doc) Align() *Align { return d.align }
// LexError is the lexer error of the current text (nil when it lexes): the Doc then has no tree.
${lexErrorGo(ir, 'Doc', 'd.e.goal')}
${reparseFn}func (d *Doc) Edit(edits []Edit) (ret int32) {
	defer d.publish()
${changeGo(ir, 'Doc', SITES)}	oldText${relexCuts(ir) ? '' : ', oldN'} := d.text${relexCuts(ir) ? '' : ', len(d.toks)'}
${editBody}
	a := &Align{OldN: oldN, NewN: newN, Prefix: prefix, Suffix: suffix, Relexed: relexed, Reused: reused}
	if d.validate {
		// (StreamEq also holds the alignment's check: the relex's own against the computed one)
		v := alignOk && checkStreamEq(d.text, d.toks, d.tk${stopArg}${gwGo(ir, 'd.e.goal')}); a.StreamEq = &v
		// (TreeEq also holds the check of the reclaim rule's kept counts against the walk's)
		t := liveOk && d.e.checkTreeEq(d.text, d.Root()); a.TreeEq = &t
	}
	d.align = a
	return d.Root()
}`;
}

// ─── Builder API (additive parse_with) — second instantiation ────────────────
// Parallel combinators / rules ending in `W`. Existing `parse`/arena/`Doc` above
// are byte-identical to pre-addon emit; this block is appended only.

/** The builder engine's arena checkpoint (Builder.Checkpoint). */
// The mixfix operand re-bind (rebind-family.ts, the one `rbLed`), per engine form: each led that has
// one is a site, its four steps (connector, operand, L2, the rest) the cases of the form's `rbStep`.
// The form's part: a mark is the form's mark() as four ints; the cap is `p.toks` resliced for the
// operand's call (O(1)); rbLed's memo cell (token, site) is 5 int32 of the cursor's rbm, grown when
// a cell is first written (on the failure path only), zeros where nothing is kept.
const RB_SITES = new WeakMap<LexIdPlan, Map<string, Map<string, number>>>();
function rbSite(ids: LexIdPlan, recv: string, steps: string[]): number {
  let m = RB_SITES.get(ids);
  if (m === undefined) RB_SITES.set(ids, (m = new Map()));
  let f = m.get(recv);
  if (f === undefined) m.set(recv, (f = new Map()));
  const key = JSON.stringify(steps);
  let i = f.get(key);
  if (i === undefined) f.set(key, (i = f.size));
  return i;
}
// The demand form of a target context (parser-ir.ts DemandIR) on one engine (as target-ts.ts
// demandFnsTs): the twins (twin<k>, the closure's rd rules' `__twin` functions), dfix, twinForm,
// reparseFrom (src/ir/reparse-family.ts) and its externs, and per rule the cold demand_<rule>.
function demandFnsGo(recv: string, ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, shared: SharedAlgorithms): string {
  const D = ir.assignTargets?.demand;
  if (!D) return '';
  const E = goBuildOf(recv);
  const S = goSteps(ids, E.w, E.recv, E, ar);
  const reset = E.resetTo();
  const twinOf = (f: string) => `int((${f}>>${DEFER_SHIFT})&7) - 1`;
  return `
func (p *${recv}) rpMark() (int, int, int, int) { m := p.mark(); return m.pos, m.sb, m.nb, m.kb }
func (p *${recv}) rpReset(q, sb, nb, kb int) { ${reset} }
func (p *${recv}) rpPos() int { return p.pos }
func (p *${recv}) rpAt() int { return p.rpAt1 - 1 }
func (p *${recv}) rpSetAt(q int) { p.rpAt1 = q + 1 }
func (p *${recv}) rpCount(over bool) { p.rpN++; if over { p.rpOver++ } }
func (p *${recv}) rpTwin(k int) bool {
\tswitch k {
${D.twins.map((t) => `\tcase ${t.k}:\n\t\treturn p.twin${t.k}()`).join('\n')}
\t}
\treturn false
}
${D.twins.map((t) => `// twin of arm ${t.arm} of ${t.rule}\nfunc (p *${recv}) twin${t.k}() bool { return ${demandTwinCond(t, S)} }`).join('\n')}
${D.rd.map((r) => rdRuleGo(r, ir, ids, ar, E)).join('\n')}
${shared.reparseFamily(KEPT_GO !== null, goLoweringFor('p', recv))}
func (p *${recv}) twinForm(k, p0, stop int) uint8 { if p.reparseFrom(p0, stop, k) { return p.accF }; return 0 }
func (p *${recv}) dfix(q int, ok bool) bool {
\tif !ok { return false }
\tf := p.form
\tswitch {
\tcase f&${D.assigned} != 0:
\t\tp.form = ${D.pass}
\tcase f&${D.defer} != 0:
\t\tp.form = p.twinForm(${twinOf('f')}, q, p.pos)
\tcase p.capped || f&3 != 0:
\t\tp.form = 0
\tdefault:
\t\tp.form = ${D.pass}
\t}
\treturn true
}
${ir.rules.filter((r): r is PrattRule => r.kind === 'pratt' && demandLids(r, ids, D).length > 0).map((r) => `// cold: reached only by a left operand with a twin number
//go:noinline
func (p *${recv}) demand_${r.name}(op, form, p0, stop int) bool {
\tif ${demandLids(r, ids, D).map((l) => `op != ${l}`).join(' && ')} { return true }
\treturn p.twinForm(int((form>>${DEFER_SHIFT})&7) - 1, p0, stop)&${D.pass} != 0
}`).join('\n')}`;
}
// A mark as its four cells, and the parse put back to them (rebind.algo.ts; the recovery interpreter's marks).
const markCellsGo = (recv: string): string => `func (p *${recv}) rbMark() (int, int, int, int) { m := p.mark(); return m.pos, m.sb, m.nb, m.kb }
func (p *${recv}) rbReset(q, sb, nb, kb int) { ${goBuildOf(recv).resetTo()} }
`;
function rebindRuntimeGo(recv: string, ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, recovery: boolean): string {
  if (!hasRebind(ir)) return '';
  const sites = [...(RB_SITES.get(ids)?.get(recv) ?? new Map<string, number>()).keys()].map((k) => JSON.parse(k) as string[]);
  return `
${markCellsGo(recv)}${ir.slash ? `func (p *${recv}) rbCapped(led, i, d int) bool { full, c, r := p.capOpen(i); ok := p.rbStep(led, 1, d); p.capClose(full, c, r); return ok }` : `func (p *${recv}) rbCapped(led, i, d int) bool { full := p.toks; p.hide(i); p.toks = full[:i]; ok := p.rbStep(led, 1, d); p.show(); p.toks = full; return ok }`}
func (p *${recv}) rbmGet(led, i, f int) int { at := (i*${sites.length}+led)*5 + f; if at < len(p.rbm) { return int(p.rbm[at]) }; return 0 }
func (p *${recv}) rbmPut(led, i, f, v int) {
\tat := (i*${sites.length}+led)*5 + f
\tif at >= len(p.rbm) { g := make([]int32, max(at+1, 2*len(p.rbm), ${sites.length * 5 * 64})); copy(g, p.rbm); p.rbm = g }
\tp.rbm[at] = int32(v)
}
func (p *${recv}) rbStep(led, k, _ int) bool {
\tswitch led*4 + k {
${sites.flatMap((st, i) => st.map((c, k) => `\tcase ${i * 4 + k}:\n\t\treturn ${c}`)).join('\n')}
\t}
\treturn false
}
${shared.rebindFamily(ir, 'methods', goLoweringFor('p', recv), recovery).replace(RBM_NEW, '')}`;
}
// The failure memo (candmemo-family.ts) on the cursor: the buckets (a power of two of int32: the
// newest record in each, -1 none) and the records (cfmCells int32 each), both grown with the records up to the store's
// maximum, never with the text; the store travels with the workspace, a document or an engine from parse to parse,
// each parse dropping what the last one kept (cfmOpen).
function candMemoCursorGo(ir: ParserIR, recovery: boolean): string {
  if (!hasFailMemo(ir)) return '';
  return `
type cfmStore struct {
\tcfb, cfr []int32
\tcfmN int // the records the last run kept: in the store, which moves from engine to engine, so that the next run's cfmOpen sees them
}
func (p *cursor) cfmBGet(s int) int { return int(p.cfb[s&(len(p.cfb)-1)]) }
func (p *cursor) cfmBPut(s, r int) { p.cfb[s&(len(p.cfb)-1)] = int32(r) }
func (p *cursor) cfmBLen() int { return len(p.cfb) }
func (p *cursor) cfmBGrow() {
\tp.cfb = make([]int32, max(4, 2*len(p.cfb)))
\tfor i := range p.cfb { p.cfb[i] = -1 }
}
func (p *cursor) cfmRGet(r, f int) int { return int(p.cfr[${cfmCells(ir)}*r+f]) }
func (p *cursor) cfmRPut(r, f, v int) {
\tat := ${cfmCells(ir)}*r + f
\tif at >= len(p.cfr) { g := make([]int32, max(at+1, 2*len(p.cfr), ${cfmCells(ir)}*2)); copy(g, p.cfr); p.cfr = g }
\tp.cfr[at] = int32(v)
}
${hitTells(ir) ? `func (p *cursor) cfmCtx() int { return ${inKey(ir, 'failmemo', 'word') ? 'int(p.ctx)' : '0'} }
` : ''}${KEPT_GO ? '' : 'func (p *cursor) cfmBud() int { return p.bud }\n'}func (p *cursor) cfmLeft() int { return p.bud + p.room }
${KEPT_GO && !callsAskOff(ir) ? '' : 'func (p *cursor) cfmTake(b int) { if b > p.bud { p.room -= b - p.bud; p.bud = b } }'}${inKey(ir, 'failmemo', 'name') ? '\nfunc (p *cursor) cfmMk() int { return p.mk }' : ''}
${callsOnly(ir) ? '' : keepsReach(ir) ? `// cfmIn and cfmEnd (candmemo.algo.ts) in a spelling Go inlines (cost 80 and 79) for the frequent case: no lookahead open
// (candmemo.algo.ts HOW FAR), nothing kept from here on, a success that read as far as the text before it. cfmInL and cfmEndL are the whole of them.
func (p *cursor) cfmIn(k int) (ml int) {
	if p.looking > 0 || p.pos < p.cfmHi { return p.cfmInL(k) }
	ml, p.maxLook = p.maxLook, 0
	return
}
func (p *cursor) cfmInL(k int) (ml int) {
	if p.pos < p.cfmHi && p.cfmHit(k) { return -1 }
	if p.looking > 0 { p.reachIn() }
	ml, p.maxLook = p.maxLook, 0
	return
}
func (p *cursor) cfmEnd(k int, s int, m int, ml int, ok bool) bool {
	if ok && p.looking == 0 && ml <= p.maxLook { return ok }
	return p.cfmEndL(k, s, m, ml, ok)
}
func (p *cursor) cfmEndL(k int, s int, m int, ml int, ok bool) bool {
	if p.looking > 0 { p.cfmReach = p.reachOut() }
	if !ok { p.cfmFail(k, s, m) }
	p.maxLook = max(ml, p.maxLook)
	return ok
}
` : `// cfmIn and cfmEnd (candmemo.algo.ts) in a spelling of the same bodies that Go inlines, so a tried
// attempt pays no call: a named result with one tuple assignment, and one condition with max (cost 77 and 74
// of the 80 Go's inliner allows, go 1.27 -gcflags=-m=2). cfmFail, the failure's path, is out of
// line for it (@rare in the source): inlined there, it took cfmEnd to 97.
func (p *cursor) cfmIn(k int) (ml int) {
	if p.pos < p.cfmHi && p.cfmHit(k) { return -1 }
	ml, p.maxLook = p.maxLook, 0
	return
}
${ir.slash && recovery ? `// Here an extent put aside may have to be taken back (trail.algo.ts HELD EXTENTS): cfmEnd is the frequent end, a success that
// left no demand and read as far as the text before it (cost 80); cfmShut is the whole of it, and calls cfmFail only where it does something.
func (p *cursor) cfmEnd(k int, s int, m int, ml int, ok bool) bool {
	if ok && len(p.lg) == m && ml <= p.maxLook { return ok }
	return p.cfmShut(k, s, m, ml, ok)
}
func (p *cursor) cfmShut(k int, s int, m int, ml int, ok bool) bool {
	if !ok { if p.pos > p.cfmFar || p.cfmFar-s >= 8 { p.cfmFail(k, s, m) } }
	if len(p.lg) > m { ml = p.lookMap(m, ml) }
	p.maxLook = max(ml, p.maxLook)
	return ok
}
` : `func (p *cursor) cfmEnd(k int, s int, m int, ml int, ok bool) bool {
	if !ok { p.cfmFail(k, s, m) }
	p.maxLook = max(ml, p.maxLook)
	return ok
}
`}`}${emitCandMemoFamily(goLoweringFor('p', 'cursor'), ir, ['cfmIn', 'cfmEnd', ...(KEPT_GO ? KEPT_ON_RECV : [])], recovery)}`;
}
// The re-bind's part every engine form shares (rebind-family.ts): the cursor's position and token
// read, its memo cleared, the context word, and rbBracket.
// rbmNew reads only the cursor's fields: printed once on the cursor (a relex there starts the memo's next epoch: toksNew), not per engine.
const RBM_NEW = /func \(p \*\w+\) rbmNew\(\) \{\n[\s\S]*?\n\}\n/;
function rebindCursorGo(ir: ParserIR, shared: SharedAlgorithms): string {
  if (!hasRebind(ir)) return '';
  const rbmNew = ir.slash ? RBM_NEW.exec(shared.rebindFamily(ir, 'methods', goLoweringFor('p', 'cursor'))) : [''];
  if (rbmNew === null) throw new Error('go: the rebind family prints no rbmNew (rebindCursorGo)');
  return `
func (p *cursor) rbPos() int { return p.pos }
func (p *cursor) rbTokLid(i int) int { return int(p.toks[i].Lid) }
${ir.slash ? `func (p *cursor) rbOff(i int) int { if i < len(p.toks) { return int(p.toks[i].Off) }; return 2147483647 }
func (p *cursor) rbAt(o int) int { a, b := 0, len(p.toks); for a < b { m := (a + b) >> 1; if int(p.toks[m].Off) < o { a = m + 1 } else { b = m } }; return a }
` : ''}func (p *cursor) rbmClear() { clear(p.rbm) }
func (p *cursor) rbCtx() int { return int(p.ctx) }
${rbmNew[0]}${shared.rebindFamily(ir, 'free')}`;
}
const arenaCkpt = () => 'nb, kb := p.b.Checkpoint()';

// The entry rule's recording form of an entry group (both engines): the plain lowering `P`, its own
// repetition's body one site (`fn`: siteIter / siteIterW, the row id), every inner step plain.
// (nested rows: the iteration is a site of the one site function, a run of its rows adopted at once)
const entrySteps = (P: StepLowering, fn: string, run = false): StepLowering => ({ ...P, inner: () => P.inner(), iter: (body, gid, alone) => {
  if (fn === 'site') ENTRY_ITER_GO = alone === body ? `return ${body}` : `lm := len(p.lg); return ${alone}`;
  return `p.${fn}(func() bool { return ${body} }, ${gid}${run ? ', true' : ''})`;
}, ...(HOLD_GO && fn === 'site' ? { undone: (name: string, call: string) => (SLASH_RULES_GO.has(name) ? `(${call} || p.${goLib('lgBack')}(lm))` : call) } : {}) });
// The builder engine's side of an entry group (the direct engine's: siteIter / siteAdoptRun in
// docEditBlockGo). A row's slot is what the iteration left on the child list: one handle (kind 1),
// or none when the builder dropped the node (kind 0: the row adopts nothing but its tokens); its
// span the builder's (SpanOf). After the edit an adopted handle is the builder's Shift of it.
const siteIterGoW = (recv: string): string => `// One iteration of the entry repetition (F) from the position, in a document's parse: the old row
// that starts here adopted with the run of rows after it, or the iteration parsed and its row made.
func (p *${recv}) siteIterW(F func() bool, rid int) bool {
\tif p.ob != nil {
\t\tif r := p.siteSeek(len(p.oh), p.pos, rid, p.rPrefix, p.rSuf, ${FLAT_SITES ? 'p.rTd' : 'p.rHint'}); r >= 0 { p.siteAdoptRunW(r, rid); return true }
\t}
\ts0, sb, svM, svP := p.pos, len(p.scratch), p.maxLook, p.peekEnd
\tp.lookReset()
\tok := F()
\text := p.pos
\tif l := p.lookEnd(); l > ext { ext = l }
\tif ok && p.pos > s0 {
\t\th, kind${ENTRY_MULTI ? ', size' : ''} := int32(0), 0${ENTRY_MULTI ? ', 1' : ''}
\t\tswitch len(p.scratch) - sb {
\t\tcase 0:
\t\tcase 1: h, kind = p.scratch[sb], 1
\t\tdefault:${ENTRY_MULTI ? `
\t\t\t// k slot rows (row id 0; the builder's handles are opaque: a slot row starts where its head
\t\t\t// does), then the iteration's head row (kind 3, size k + 1)
\t\t\tfor j := sb; j < len(p.scratch); j++ {
\t\t\t\tp.siteRow(p.tn, s0, p.pos, ext, 1, 0, 1)
\t\t\t\tp.th[p.tn] = p.scratch[j]
\t\t\t\tp.tn++
\t\t\t}
\t\t\th, kind, size = 0, 3, len(p.scratch)-sb+1` : ` panic("reuse site: an iteration of the entry repetition left " + fmt.Sprint(len(p.scratch)-sb) + " children, not one")`}
\t\t}
\t\tp.siteRow(p.tn, s0, p.pos, ext, ${ENTRY_MULTI ? 'size' : '1'}, rid, kind)
\t\tp.th[p.tn] = h
\t\tp.tn++
\t}
\tif svP > svM { svM = svP }
\tif ext > svM { svM = ext }
\tp.maxLook = svM
\treturn ok
}
// The run of old rows from r taken as the iterations from the position: their handles pushed, the position after the last; after the edit each handle is the
// builder's Shift of it (the document records only over a Builder that shifts).
func (p *${recv}) siteAdoptRunW(r, rid int) {${FLAT_SITES ? `
\tcount := p.siteRun(len(p.oh), r, p.pos, rid, p.rPrefix)
\ttn, td, bd := p.tn, 0, 0
\tif p.pos >= p.rPrefix { td, bd = p.rTd, p.rBd }
\tp.siteTakeRun(r, tn, count, td)` : `
\t// (the table is in pre-order, but this engine records the entry group's rows only: rows of one
\t// slot each, none below another; the run: rows that start where the one before ends, with the key,
\t// before the edit read nothing past it)
\t// (a run before the edit stays in the rows that start before it; after it the rows are relative to the
\t// end: sd added)
\tob, rows, suf, sd := p.ob, p.rGa, p.pos >= p.rSuf, 0
\tif suf { rows, sd = len(p.oh), p.rSd }
\te, end := r, int32(0)
\tfor e < rows && (e == r || (ob[e*${SITE_W}] == end && int(ob[e*${SITE_W}+4]) == rid && (suf || int(ob[e*${SITE_W}+2]) <= p.rPrefix))) { end = ob[e*${SITE_W}+1]; e++ }
\ttn, td, bd := p.tn, 0, 0
\tif suf { td, bd = p.rTd, p.rBd }
\tp.siteTakeRows(r, tn, e-r)
\tp.rHint = e`}
${FLAT_SITES ? `\ths := p.th[tn : tn+count]
\tcopy(hs, p.oh[r:r+count])
\tvar sh Shifter
\tif td != 0 || bd != 0 { sh = p.b.(Shifter); p.rEnd = true }
\tlook := p.maxLook
\tfor i, q := 0, tn*${SITE_W}; i < count; i, q = i+1, q+${SITE_W} {
\t\tif e := int(p.tb[q+2]); e > look { look = e }${ENTRY_MULTI ? `
\t\tif p.tb[q+4] != 0 { p.ra++ } // (an iteration of several slots counts once, its head row; a multi-slot group has a flat table)
\t\tif k := p.tb[q+5] & 3; k == 0 || k == 3 { continue }` : `
\t\tif p.tb[q+5]&3 == 0 { continue }`}
\t\tif sh != nil { hs[i] = sh.Shift(hs[i], bd, td) }
\t\tp.scratch = append(p.scratch, hs[i])
\t}
\tp.maxLook = look
\tp.tn = tn + count${ENTRY_MULTI ? '' : '\n\tp.ra += count'}
\tp.pos = min(int(p.tb[(tn+count)*${SITE_W}-${SITE_W - 1}]), len(p.toks)) // (POSITION: a number out of a table)` : `\tvar sh Shifter
\tif td != 0 || bd != 0 { sh = p.b.(Shifter); p.rEnd = true }
\tlook := p.maxLook
\tfor i := r; i < e; i++ {
\t\tif x := int(ob[i*${SITE_W}+2]) + sd; x > look { look = x }
\t\tif ob[i*${SITE_W}+5]&3 == 0 { continue }
\t\tif sh != nil { p.oh[i] = sh.Shift(p.oh[i], bd, td) }
\t\tp.scratch = append(p.scratch, p.oh[i])
\t}
\tp.maxLook, p.tn = look, tn+1
\tp.pos = min(int(end)+sd, len(p.toks)) // (POSITION: a number out of a table)`}
}
`;

function emitParserMethodsW(recv: string, ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, shared: SharedAlgorithms, recovery: boolean): string {
  if (recv !== ENGINE_GO_W.recv) throw new Error(`goTarget: the builder engine is ${ENGINE_GO_W.recv}`);
  const ruleFnsW = [...ir.rules.filter((r) => ir.forms.buildRules.includes(r.name)).map((r) => {
    if (r.kind === 'pratt') return prattRuleGo(r, ir, ids, ar, ENGINE_GO_W);
    return rdRuleGo(r, ir, ids, ar, ENGINE_GO_W);
  }), ...ir.rules.filter((r): r is RdRule => ENTRY_SITES && r.kind === 'rd' && r.name === ir.entry).map((r) => rdRuleGo(r, ir, ids, ar, ENGINE_GO_W, true, true)), ...ir.rules.filter((r) => ir.forms.recognizeRules.includes(r.name) && !ir.forms.cursorOnly.rules.includes(r.name)).map((r) => ruleR(r, ids, ENGINE_GO_W, ir))].join('\n\n');
  const matchTemplateW = matchTemplatesGo(ir, ids, ar, ENGINE_GO_W, recovery);
  const pushLeafW = `func (p *${recv}) pushLeafW(ttId uint16, tokIdx, off, end uint32) {
\tif !p.drops[uint8(ttId)] { _ = p.b.Leaf(&p.scratch, ttId, tokIdx, off, end) }
}`;
  const finishW = `func (p *${recv}) finishW(ruleId uint16, sb, fallbackOff, tokStart int) spanned {
\th, off, present := p.b.Finish(&p.scratch, sb, ruleId, uint32(fallbackOff), uint32(tokStart), uint32(p.pos), p.toks)
\treturn spanned{h: h, off: off, tokStart: uint32(tokStart), present: present}
}`;
  const headLeafTextW = `func (p *${recv}) headLeafTextW(f spanned) string {
\tif !f.present { return "" }
\ta, b := p.b.HeadSpan(f.h, p.toks)
\tif a <= b && int(b) <= len(p.src) { return p.src[a:b] }
\treturn ""
}`;
  const structFields = `\tcursor
\tcapped bool
\tform uint8 // assignment-target form of the node the last nud_/bp_ call returned${targetFieldsGo(ir)}
\ttail bool  // whether the node the last nud_ call returned closes the access tail
\tsrc string
\tb Builder
\tdrops [256]bool // the leaf types b never keeps (dropsOf): such a leaf is not offered
\tscratch []int32${ENTRY_SITES ? '\n\tsiteTab // an entry group\'s row table (a DocWith over a Builder that shifts records and adopts)' : ''}`;
  // Everything that may call a library helper first (goLib), the library after.
  const runtimeRest = `${rebindRuntimeGo(recv, ir, ids, shared, recovery)}${demandFnsGo(recv, ir, ids, ar, shared)}`;
  const tail = `${matchTemplateW}${lookFnsR(ir, ids, ENGINE_GO_W, false)}`;
  const tailR = `${sharedFnsR(ir, ids, ENGINE_GO_W, false)}${ruleFnsW}`;
  const subs = sharedFnsGo(ir, ids, ar, ENGINE_GO_W);
  const frames = stepFramesGo(FRAMES_GO_W);
  if (frames.includes('p.drop(')) goLib('drop');
  // The mark / NUD-state / target-context helpers after all that may call them.
  const runtime = `${engineMarkGo(recv)}${targetRuntimeGo(ir, recv, 'spanned')}${runtimeRest}`;
  return `type ${recv} struct {
${structFields}${KEPT_GO ? '\n\tkn spanned // the node of the kept call that ended last\n\tkh []spanned // the nodes of the records (callKeep)' : ''}
}

${runtime}
${goLibFn('pushLeafW', pushLeafW)}
${finishW}
${ENTRY_SITES ? siteIterGoW(recv) : ''}${goLibFn('headLeafTextW', headLeafTextW)}
${goLibFn('nllBlockedW', `func (p *${recv}) nllBlockedW(words []string, left spanned) bool {
\th := p.headLeafTextW(left)
\tfor _, w := range words { if w == h { return true } }
\treturn false
}
`)}// litW / tokW test the token in place as the direct engine's matchLit / matchTok do (the probe is a
// peek: peekEnd); takeW consumes the token they accepted and hands its leaf to the builder. A step
// spells the two in a row (\`p.litW(l) && p.takeW(tt)\`, tt the literal's litTt, a constant):
// Go's inliner charges a call 57 of its budget of 80, so one function holding both the test and
// the builder call is not inlined (cost 132), while each half is (litW 30, takeW 74). The builder call itself is out of line
// (offerW): spelled inside takeW, the call's arguments put takeW over the budget (104), and a
// leaf the builder drops (p.drops) makes no call at all.
// (uint(i) < uint(len(p.te)) always holds: written, it is Go's own bounds check, made once, and keeps the cost of litW and tokW at 30 or
// more. At 23 the html element's closing-tag closure (cm1) fell under the 800 below which Go folds a closure called once into its
// caller, where these calls are then not inlined: +0.25 % on html-dense.)
${goLibFn('litW', `func (p *${recv}) litW(lid uint16) bool {
\ti := p.pos
\tp.peekEnd = i + 1
\treturn uint(i) < uint(len(p.te)) && p.te[i].Lid == lid
}
`)}${goLibFn('tokW', `func (p *${recv}) tokW(kid uint16) bool {
\ti := p.pos
\tp.peekEnd = i + 1
\treturn uint(i) < uint(len(p.te)) && p.te[i].Kid == kid
}
`)}${goNeed('litW') || goNeed('tokW') ? `func (p *${recv}) takeW(tt uint16) bool {
\tif !p.drops[uint8(tt)] { p.offerW(tt) }
\tp.pos++
\treturn true
}
func (p *${recv}) offerW(tt uint16) { i := p.pos; t := &p.toks[i]; p.b.Leaf(&p.scratch, tt, uint32(i), t.Off, t.End) }
` : ''}// callRuleW pushes the node of a rule call that matched (the call's two results, as callRule takes
// the direct engine's: a direct call, not one through a method value).
${goLibFn('callRuleW', `func (p *${recv}) callRuleW(fr spanned, ok bool) bool {
\tif !ok { return false }
\tif fr.present { p.scratch = append(p.scratch, fr.h) }
\treturn true
}
`)}${frames}
// found: whether a builder-engine parse matched (its node dropped: a recognize form).
${goLibFn('parsedW', `func parsedW(_ spanned, ok bool) bool { return ok }
`)}
${tail}${subs}${tailR}
`;
}

function emitDocWithGo(
  ir: ParserIR,
  initToks: string,
): string {
  const entry = ir.entry;
  const entriesFields = ENTRY_SITES ? '\n\tst       siteDoc // the entry group\'s rows of the tree (recorded over a Builder that shifts)' : '';
  // An entry group: the document's parse (parseW) records and adopts over a Builder that shifts.
  const parseDocW = ENTRY_SITES ? `
// reparse: Doc's, over the document's builder. Over a Builder that shifts it records the entry
// group's table and adopts from the document's.
func (d *DocWith) reparse(${reparseGo(ir, true)}) (reused int, liveOk bool) {
\td.torn, d.align = true, nil
\tp := &parserW{cursor: cursor{bud: ${ir.depth.limit}, deepAt: -1${G(', goal: d.goal')}${hasFailMemo(ir) ? ', cfmStore: d.cfm' : ''}}, src: d.text, b: d.b, drops: dropsOf(d.b)}; p.setToks(toks)${hasBracketCells(ir) ? `; p.${goLib('bmOpen')}()` : ''}${hasFailMemo(ir) ? '; p.cfmOpen()' : ''}${G('; p.enterGoal()')}${ir.slash ? '; p.lgOpen(d.text); p.st = &p.siteTab; p.lxBad, p.lxK = bad, lerr; if !bad { p.gm, p.gl = d.toks, d.look }' : ''}
\t_, rec := d.b.(Shifter)
\tvar fr spanned
\tvar pok bool
\tif rec {
\t\tp.siteBegin(&d.st, d.root >= 0, prefix, len(toks)-suffix, len(toks)-d.st.n, len(d.text)-d.st.ln, len(toks), len(d.text))
\t\tfr, pok = p.sparse${entry}W()
\t} else {
\t\tfr, pok = p.parse${entry}W()
\t}
\trecordToks(d.b, p.toks)${hasFailMemo(ir) ? '\n\td.cfm = p.cfmStore' : ''}
${docLexEndGo(ir)}\td.live = pok && p.pos == len(p.toks) && p.deepAt < 0
\tif !d.live {
\t\tif !rec || !p.siteHold(&d.st) { d.root = -1 }
\t\td.torn = false
\t\treturn 0, true
\t}
\tif !fr.present { panic(errNoRoot) }
\td.root = fr.h
\tif rec { reused = p.siteEnd(&d.st, true) }
\td.torn = false
\treturn reused, true
}
` : `
// reparse: Doc's, over the document's builder; every parse is afresh.
func (d *DocWith) reparse(${reparseGo(ir, false)}) (reused int, liveOk bool) {
\td.torn, d.align = true, nil
\tp := &parserW{cursor: cursor{bud: ${ir.depth.limit}, deepAt: -1${G(', goal: d.goal')}}, src: d.text, b: d.b, drops: dropsOf(d.b)}; p.setToks(toks)${hasBracketCells(ir) ? `; p.${goLib('bmOpen')}()` : ''}${hasFailMemo(ir) ? '; p.cfmOpen()' : ''}${G('; p.enterGoal()')}${ir.slash ? '; p.lgOpen(d.text); p.lxBad, p.lxK = bad, lerr; if !bad { p.gm, p.gl = d.toks, d.look }' : ''}
\tfr, pok := p.parse${entry}W()
\trecordToks(d.b, p.toks)
${docLexEndGo(ir)}\td.live = pok && p.pos == len(p.toks) && p.deepAt < 0
\tif !d.live { d.root, d.torn = -1, false; return 0, true }
\tif !fr.present { panic(errNoRoot) }
\td.root, d.torn = fr.h, false
\treturn 0, true
}
`;

  const shiftHandleFn = `
func (b *CstBuilder) Shift(h int32, byteDelta, tokDelta int) int32 {
	w := arenaWalk{nodes: b.Nodes, kids: b.Kids, st: &b.ws.scratch${VOIDS_GO ? ', voids: b.voids, bd: byteDelta' : ''}}
	return int32(w.arShift(int(h), tokDelta))
}
`;

  const editBody = goEditBody(ir, goTarget.shared, ENTRY_SITES, false), stopArg = goTarget.shared.relexHolds(ir) && ir.slash ? ', nil' : '';

  return `${shiftHandleFn}${parseDocW}
// Document is the shared surface of NewDoc (*Doc) and NewDocWith (*DocWith).
type Document interface {
	SetValidate(v bool)
	Text() string
	Root() int32
	Align() *Align
	// The lexer error of the current text (nil when it lexes): the Doc then has no tree.
	LexError() *SyntaxError
	Edit(edits []Edit) int32
}

// DocWith holds a consumer Builder (W path).
type DocWith struct {${hasFailMemo(ir) ? '\n\tcfm      cfmStore // the failure memo\'s store, kept from edit to edit' : ''}
	text     string
	root     int32
	toks     []alignMeta
	tk       []Tok // the lexer's tokens, one per toks (as Doc's)${goTarget.shared.relexTakes(ir) ? `
	look     []int // the relex's long readers (as Doc's)` : ''}
	lexErr   *SyntaxError
	align    *Align
	validate bool
	b        Builder
	live     bool // whether root is the text's tree (as Doc's)
	torn     bool // the builder panicked: there is no tree of the text, which the next read or edit makes, from the text alone${goTarget.shared.relexHolds(ir) ? goHoldFields : ''}${relexCuts(ir) ? `${goCutFields}
	cutOpen bool // the last parse's verdict is not the text's` : ''}${entriesFields}${G('\n\tgoal     Goal')}
}

// NewDocWith: *CstBuilder → a Doc whose tree lives in that builder (CST fast path, S3). Other
// builders → DocWith (parserW).
func NewDocWith(src string, b Builder) Document {
	if cb, is := b.(*CstBuilder); is {
		return newDocCst(src, cb${G(', 0')})
	}
	return newDocWith(src, b)
}
${G(`// NewDocWithGoal is NewDocWith whose every parse, edits included, begins in goal g.
func NewDocWithGoal(src string, b Builder, g Goal) Document {
	if cb, is := b.(*CstBuilder); is {
		return newDocCst(src, cb, g)
	}
	return newDocWithIn(src, b, g)
}
`)}
func newDocWith(src string, b Builder) *DocWith {${G(` return newDocWithIn(src, b, 0) }
func newDocWithIn(src string, b Builder, g Goal) *DocWith {`)}
	w := workspaceOf(b)
	w.free()
	d := &DocWith{text: src, b: b${G(', goal: g')}}
	var err *lexErr
	d.toks, d.tk, err${slResGo(ir)} = ${initToks}
	// A text that does not lex: the state an edit to it leaves (as newDocCst).
${goTarget.shared.relexHolds(ir) ? '\tif err != nil { d.stuck, d.base = true, src }\n' : ''}	d.root = -1
${ir.slash ? '' : `	if err != nil { d.toks, d.tk = nil, nil; d.lexErr = lexError(src, err); w.held = true; return d }\n`}	${reparseCall(ir, ENTRY_SITES, 'd.tk', '0', '0', 'err != nil', 'err')}
${ir.slash ? '	if err != nil { d.toks, d.tk = nil, nil }\n' : ''}	w.held = true // (only now: a builder that panicked in this first parse has no document)
	return d
}

func (d *DocWith) SetValidate(v bool) { d.validate = v }
func (d *DocWith) Text() string       { return d.text }
func (d *DocWith) Root() int32        { d.now(); if !d.live { return -1 }; return d.root }
func (d *DocWith) Align() *Align      { return d.align }
${lexErrorGo(ir, 'DocWith', 'd.goal').replace('{', '{ d.now();')}
func (d *DocWith) now() { if d.torn { d.Edit([]Edit{{}}) } }

func (d *DocWith) Edit(edits []Edit) (ret int32) {
	if d.torn {
		// (nothing the torn parse had in its hands is kept: it writes into the token list and the memo's store)
		d.toks, d.tk, d.root, d.live = nil, nil, -1, false${goTarget.shared.relexTakes(ir) ? '\n\t\td.look = nil' : ''}${goTarget.shared.relexHolds(ir) ? '\n\t\td.stuck, d.base, d.at, d.to = true, d.text, 0, 0' : ''}${hasFailMemo(ir) ? '\n\t\td.cfm = cfmStore{}' : ''}${ENTRY_SITES ? '\n\t\td.st = siteDoc{}' : ''}
	}
${changeGo(ir, 'DocWith', ENTRY_SITES)}	oldText${relexCuts(ir) ? '' : ', oldN'} := d.text${relexCuts(ir) ? '' : ', len(d.toks)'}
${editBody}
	a := &Align{OldN: oldN, NewN: newN, Prefix: prefix, Suffix: suffix, Relexed: relexed, Reused: reused}
	if d.validate {
		v := alignOk && liveOk && checkStreamEq(d.text, d.toks, d.tk${stopArg}${gwGo(ir, 'd.goal')})
		a.StreamEq = &v
		// Non-CST builders: treeEq reports nil (rust SUPPORTS_TREE_EQ=false).
	}
	d.align = a
	return d.Root()
}
`;
}

// The `ahead` test's table: whether a token is in tokenSets[k] (see tokenSetBits).
function tokenSetRuntimeGo(ir: ParserIR, ids: LexIdPlan): string {
  checkEndToken(ir, ids);
  const b = tokenSetBits(ids, ir.tokenSets);
  const rows: string[] = [];
  for (let r = 0; r * b.width < b.words.length; r++) rows.push(`{${b.words.slice(r * b.width, (r + 1) * b.width).join(', ')}}`);
  return `const _tokenSetKid = ${b.kidBase}
var _tokenSets = [...][${b.width}]uint32{${rows.join(', ')}}
${goLibFn('inTokenSet', `func inTokenSet(k int, t *Tok) bool {
\tw := k >> 5
\treturn (_tokenSets[t.Lid][w]|_tokenSets[_tokenSetKid+int(t.Kid)][w])&(1<<(k&31)) != 0
}
`)}// inCtxWords: whether t is a word the context ctx reserves (ParserIR.ctxWords): with the \`ahead\` test
// of the guard's own set, an \`aheadCtx\` test.
${goLibFn('inCtxWords', `func inCtxWords(ctx uint8, t *Tok) bool { return false${ctxWordLids(ir, ids).map((w) => ` || (ctx&${w.bit} != 0 && t.Lid == ${w.lid})`).join('')} }`)}`;
}

// The place of an error (place.algo.ts): on the cursor what follow asks and the cells, and the marks and the runs on an engine of its
// own (cursor.failed).
function placeCellsGo(ir: ParserIR, ids: LexIdPlan): string {
  const reach = keepsReach(ir) ? `
// How far each attempt that may be kept came: the furthest position before it put aside, and given back.
func (p *cursor) reachIn() { p.fs = append(p.fs, int32(p.far)); p.far = 0 }
func (p *cursor) reachOut() int { v, n := max(p.far, p.pos), len(p.fs)-1; p.far = max(p.far, int(p.fs[n])); p.fs = p.fs[:n]; return v }` : '';
  if (!hasFollowSteps(ir)) return reach;
  return `${reach}
func (p *cursor) placeClear() { p.${goLib('bmOpen')}() }
func (p *cursor) placeHide(q int) { ${placePairs(ir, ids).map(([o, c]) => `p.hide(${o}, ${c}, q)`).join('; ')} }
func (p *cursor) placeStop() { if p.deepAt < 0 { p.deepAt = p.pos; p.bud -= ${DEPTH_STICKY} } }
${emitPlaceFamily(CURSOR_LOWERING_GO(), ir, true, 'cells')}
`;
}
function placeRuntimeGo(ir: ParserIR, ids: LexIdPlan): string {
  const mark = ids.lids.length, kinds = ids.kids.length;
  // (the mark needs twice the kinds, and one literal past the last, in 16 bits each: no grammar comes near)
  return `func (p *engine) placeMark(i int, on bool) {
	n := len(p.toks)
	if i >= n { e := uint32(len(p.src)); p.setToks(append(p.toks, Tok{Off: e, End: e, Lid: ${mark}, Nl: true})); return }
	t := &p.toks[i]
	if t.Lid == ${mark} { if t.Kid == 0 { p.setToks(p.toks[:n-1]) } else { t.Lid = 0 } } else if t.Lid == 0 { t.Lid = ${mark} } else if on { t.Kid += ${kinds} } else { t.Kid -= ${kinds} }
}
func (p *engine) placeParse() {
	p.pos = 0; p.lookReset(); p.depReset()${hasFailMemo(ir) ? '; p.cfmOpen()' : ''}${ir.calls ? '; p.cfmMay(); p.koN, p.koK = 0, 0' : ''}
	p.nodes, p.kids, p.scratch${SITES ? ', p.tn' : ''} = p.nodes[:0], p.kids[:0], p.scratch[:0]${SITES ? ', 0' : ''}
	p.capped, p.form, p.tail, p.ctx = false, 0, false, ${ir.goals ? `p.gw & ${ir.goalCtx}` : '0'}
	${ir.entries ? 'p.parseRoot()' : `p.parse${ir.entry}()`}
}
${emitPlaceFamily(goLoweringFor('p', 'engine'), ir, true, 'runs')}
`;
}

function emitBuilderAddonGo(ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, shared: SharedAlgorithms, recovery = false): string {
  // The leaf types SlimBuilder never keeps: its Leaf's switch and its drop table (dropsLeaves).
  const slimDropIdList = ['$punct', '$keyword', '$operator'].map((n) => ttIdOf(ar, n));
  const slimDropIds = slimDropIdList.join(', ');
  // Selection: *CstBuilder parses with the direct engine (parseWithCst); other Builders use the
  // builder engine parserW. Why two engines: measured 2026-11-22 on 7fe75f9 (measure-profile,
  // Go Callgrind instructions per reuse parse, checker.ts / gen-textmate.ts / typescript.d.ts /
  // dense-semi.ts), routing *CstBuilder through parserW costs +34.6% / +32.7% / +32.7% / +42.4%
  // (interface Builder), and still +25.2% / +23.3% / +22.0% / +26.9% with parserW's builder
  // field typed *CstBuilder (no interface: the bound of any devirtualisation). A generic
  // parserW[B Builder] does not close the first gap: Go 1.27 stencils one instantiation per GC
  // shape, and even a struct-typed B with its own shape calls B's methods through the dictionary
  // (an indirect call, not inlined; objdump of a minimal program). So about 9 points are the
  // interface and about 25 are parserW's own steps (leaf push through peek + Builder.Leaf, the
  // spanned return of every rule, a builder checkpoint per mark): one engine is not taken until
  // parserW is rebuilt on the direct engine's steps and the interface's ~9% is measured again.
  const wMethods = emitParserMethodsW('parserW', ir, ids, ar, shared, recovery);
  const initToks = `scanMetaToks(src${gwGo(ir, 'g')})`;
  const entryRid = ruleIdOf(ar, ir.entry);
  const docWithBlock = emitDocWithGo(ir, initToks);
  // The span of a built-in builder's node (an arena of Nodes) from its first and last children,
  // read in place as SpanOf of each would read it; only an operator leaf at a '>' (leafEnd) needs a call.
  const gtLeaf = ids.gtComps.length ? `; if tt == ${ttIdOf(ar, '$operator')} && ${goLeadIs(ids, 't.Lid', true)} { end = leafEnd(toks, ti, tt) }` : '';
  const kidsSpanGo = `\tif len(s) > 0 {
\t\tif first := s[0]; first < 0 { ti, _ := decodeLeaf(first); off = toks[ti].Off } else { off = b.Nodes[first].Offset }
\t\tif last := s[len(s)-1]; last < 0 { ${gtLeaf ? 'ti, tt' : 'ti, _'} := decodeLeaf(last); t := &toks[ti]; end = t.End${gtLeaf} } else { end = b.Nodes[last].End }
\t}
`;
  return `// ─── Builder API (additive; CST parse() / Doc above are unchanged) ───────────
// Builder is pure / bottom-up. Backtracking truncates scratch (+ optional arena
// checkpoint); discarded handles are garbage.
// *CstBuilder hot path = the native engine. Interface path = parserW.
// Optional shift: separate Shifter interface (Go has no optional methods); type
// assert. treeEq capacity = *CstBuilder identity (NewDocWith routes Cst → NewDoc).

type Builder interface {
\tLeaf(scratch *[]int32, ttId uint16, tokIdx, off, end uint32) bool
\tFinish(scratch *[]int32, sb int, ruleId uint16, fallbackOff, tokStart, tokEnd uint32, toks []Tok) (h int32, off uint32, present bool)
\tNode(scratch *[]int32, sb int, ruleId uint16, off, end, tokStart, tokEnd uint32)
\tSpanOf(h int32, toks []Tok) (uint32, uint32)
\tHeadSpan(h int32, toks []Tok) (uint32, uint32)
\tCheckpoint() (nb, kb int)
\tRestore(nb, kb int)
}

// Shifter is the optional incremental contract. Presence (type assert) ⇒ DocWith
// edit may reuse; absence ⇒ every edit is a fresh ParseWith (reused=0).
type Shifter interface {
\tShift(h int32, byteDelta, tokDelta int) int32
}

// spanned: span fields are independent of the handle (Pratt never reads H for spans).
type spanned struct {
\th int32
\toff, tokStart uint32
\tpresent bool
}

// Leaves index Toks, the token stream of the builder's last tree.
type CstBuilder struct {
\tNodes []Node
${VOIDS_GO ? '\tvoids bool // whether Nodes may hold one without a token below the root (since the builder was made)\n' : ''}\tKids  []int32
\tToks  []Tok
\tws    Workspace
}
func (b *CstBuilder) Workspace() *Workspace { return &b.ws }

// Workspace holds the engine's transient buffers between parses: the child scratch list and the lexer's stacks. ParseWith empties and reuses the
// Workspace of a builder that has one (WorkspaceOwner), so a builder kept across parses does not
// allocate them again: the Rust target's Builder::workspace_mut. Its fields are the engine's.
type Workspace struct {
\tscratch []int32
\tlex     lexStacks
\t// The builder engine's state, with its own scratch: kept here because Go's escape analysis
\t// moves a parserW to the heap (one allocation per parse otherwise); emptied after each parse.
\tw parserW
\theld bool // the builder is a document's (its tree is in the arena): no other parse may open on it
}
// errHeld: a parse or a second document on a builder that a document has. It would write over that document's tree, so it is refused loudly.
const errHeld = "the builder belongs to a document, whose tree this parse would overwrite: give the parse a builder of its own"
func (w *Workspace) free() { if w.held { panic(errHeld) } }
// WorkspaceOwner is the optional contract by which a builder keeps a Workspace (embed one and
// return its address); without it every ParseWith starts from new buffers.
type WorkspaceOwner interface { Workspace() *Workspace }

func (b *CstBuilder) Checkpoint() (nb, kb int) { return len(b.Nodes), len(b.Kids) }
func (b *CstBuilder) Restore(nb, kb int) { b.Nodes = b.Nodes[:nb]; b.Kids = b.Kids[:kb] }
func (b *CstBuilder) Leaf(scratch *[]int32, ttId uint16, tokIdx, off, end uint32) bool {
\t_ = off; _ = end
\t*scratch = append(*scratch, encodeLeaf(tokIdx, uint8(ttId)))
\treturn true
}
// Finish is a byte-twin of native finish (always creates a node, present=true).
func (b *CstBuilder) Finish(scratch *[]int32, sb int, ruleId uint16, fallbackOff, tokStart, tokEnd uint32, toks []Tok) (int32, uint32, bool) {
${nodeSlotGo('b.Nodes', 'b.Kids', 'len(*scratch)-sb', 'int(tokEnd), len(toks)')}\ts := (*scratch)[sb:]
${putNodeGo('b.Nodes', 'b.Kids', 'tokStart', 'tokEnd', 'fallbackOff')}\t*scratch = (*scratch)[:sb]
\t${VOIDS_GO ? 'if len(s) > 0 && tokStart == tokEnd { fallbackOff, _ = cstKidOffEnd(b.Nodes, b.Kids, toks, int32(n)) } else ' : ''}if len(s) > 0 { fallbackOff = toks[tokStart].Off }
\treturn int32(n), fallbackOff, true
}

func (b *CstBuilder) Node(scratch *[]int32, sb int, ruleId uint16, off, end, tokStart, tokEnd uint32) {
${nodeSlotGo('b.Nodes', 'b.Kids', 'len(*scratch)-sb', '0, 0')}\ts := (*scratch)[sb:]
${putNodeGo('b.Nodes', 'b.Kids', 'tokStart', 'tokEnd', 'off')}\t*scratch = append((*scratch)[:sb], int32(n))
}
// LeafType tells a leaf of the tree from a node: the kind of the leaf h, or false of a node (Nodes[h]).
func (b *CstBuilder) LeafType(h int32) (string, bool) { return leafType(h) }
func leafType(h int32) (string, bool) {
\tif h >= 0 { return "", false }
\t_, tt := decodeLeaf(h)
\treturn TT_NAMES[tt], true
}
func (b *CstBuilder) SpanOf(h int32, toks []Tok) (uint32, uint32) {
\treturn cstKidOffEnd(b.Nodes, b.Kids, toks, h)
}
func (b *CstBuilder) HeadSpan(h int32, toks []Tok) (uint32, uint32) {
\tid := h
\tfor {
\t\tif id < 0 {
\t\t\tti, tt := decodeLeaf(id)
\t\t\treturn toks[ti].Off, leafEnd(toks, ti, tt)
\t\t}
\t\tnd := &b.Nodes[id]
\t\tif nd.KidCount == 0 { return nd.KidStart, nd.KidStart }
\t\tid = b.Kids[nd.KidStart]
\t}
}
// cstKidOffEnd is where a kid of an arena begins and ends (src/ir/arena-family.ts arSpan: from the tokens it covers).
func cstKidOffEnd(nodes []Node, kids []int32, toks []Tok, kid int32) (uint32, uint32) {
\tif kid < 0 {
\t\tti, tt := decodeLeaf(kid)
\t\treturn toks[ti].Off, leafEnd(toks, ti, tt)
\t}
\toff, end := arSpan(nodes, kids, toks, int(kid))
\treturn uint32(off), uint32(end)
}

// SlimNode is a SlimBuilder's node. It keeps its span: the builder drops punctuation, so a node may begin after the
// first token it covers and end before the last.
type SlimNode struct {
\tNode
\tOffset, End uint32
}
type SlimBuilder struct {
\tNodes []SlimNode
\tKids  []int32
\tToks  []Tok
\tws    Workspace
}
func (b *SlimBuilder) Workspace() *Workspace { return &b.ws }

func (b *SlimBuilder) Checkpoint() (nb, kb int) { return len(b.Nodes), len(b.Kids) }
func (b *SlimBuilder) Restore(nb, kb int) { b.Nodes = b.Nodes[:nb]; b.Kids = b.Kids[:kb] }
func (b *SlimBuilder) Leaf(scratch *[]int32, ttId uint16, tokIdx, off, end uint32) bool {
\t_ = off; _ = end
\tswitch ttId { case ${slimDropIds}: return false }
\t*scratch = append(*scratch, encodeLeaf(tokIdx, uint8(ttId)))
\treturn true
}
// dropsLeaves: the leaf types a SlimBuilder never keeps (punctuation, keywords, operators: the
// ids its Leaf refuses), as a table (no package-level state: built per parse).
func (b *SlimBuilder) dropsLeaves() (t [256]bool) {
\t${slimDropIdList.map((id) => `t[${id}]`).join(', ')} = ${slimDropIdList.map(() => 'true').join(', ')}
\treturn
}
// dropsOf: the leaf types the builder never keeps, read once per parse, so that the builder engine
// does not offer them: a Leaf call through the Builder interface is a dynamic call in Go (Rust's
// builder engine is monomorphised and inlines the test). Any other Builder is offered every leaf.
// The test is on the concrete type, not an interface: Go asserts an interface type in the runtime,
// which fills that call site's cache on a random call (about 1 in 1024) with a heap allocation, so
// a parse on a reused builder sometimes allocated (docs/ALLOCATIONS.md slim-reuse rows).
func dropsOf(b Builder) [256]bool {
\tif s, ok := b.(*SlimBuilder); ok { return s.dropsLeaves() }
\treturn [256]bool{}
}
// Finish wraps the scratch entries [sb:] as one node, the spans read in place and Node's collapse inline, decided
// before the spans are read.
func (b *SlimBuilder) Finish(scratch *[]int32, sb int, ruleId uint16, fallbackOff, tokStart, tokEnd uint32, toks []Tok) (int32, uint32, bool) {
\ts := (*scratch)[sb:]
\tswitch len(s) {
\tcase 0:
\t\t// The root keeps its node with no child: an accepted parse always has a root (ParseWith).
\t\tif ruleId != ${entryRid} { return 0, fallbackOff, false }
\tcase 1:
\t\t// Collapsed to its one child: only the child's start is read (no end, no node).
\t\t*scratch = (*scratch)[:sb]
\t\tif h := s[0]; h < 0 { ti, _ := decodeLeaf(h); return h, toks[ti].Off, true } else { return h, b.Nodes[h].Offset, true }
\t}
${nodeSlotGo('b.Nodes', 'b.Kids', 'len(s)', 'int(tokEnd), len(toks)')}\toff, end := fallbackOff, fallbackOff
${kidsSpanGo}${putSlimGo()}\t*scratch = (*scratch)[:sb]
\treturn int32(n), off, true
}
func (b *SlimBuilder) Node(scratch *[]int32, sb int, ruleId uint16, off, end, tokStart, tokEnd uint32) {
\tnn := len(*scratch)
\tcount := nn - sb
\tif count == 1 { return }
\t// The root keeps its node with no child: an accepted parse always has a root (ParseWith).
\tif count == 0 && ruleId != ${entryRid} { *scratch = (*scratch)[:sb]; return }
${nodeSlotGo('b.Nodes', 'b.Kids', 'len(*scratch)-sb', '0, 0')}\ts := (*scratch)[sb:]
${putSlimGo()}\t*scratch = append((*scratch)[:sb], int32(n))
}
func (b *SlimBuilder) LeafType(h int32) (string, bool) { return leafType(h) }
func (b *SlimBuilder) SpanOf(h int32, toks []Tok) (uint32, uint32) {
\tif h < 0 {
\t\tti, tt := decodeLeaf(h)
\t\treturn toks[ti].Off, leafEnd(toks, ti, tt)
\t}
\tnd := &b.Nodes[h]
\treturn nd.Offset, nd.End
}
func (b *SlimBuilder) HeadSpan(h int32, toks []Tok) (uint32, uint32) {
\tid := h
\tfor {
\t\tif id < 0 {
\t\t\tti, tt := decodeLeaf(id)
\t\t\treturn toks[ti].Off, leafEnd(toks, ti, tt)
\t\t}
\t\tnd := &b.Nodes[id]
\t\tif nd.KidCount == 0 { return nd.Offset, nd.End }
\t\tid = b.Kids[nd.KidStart]
\t}
}

${wMethods}
// parseWithCst: concrete hot path — the native engine building into the builder's arena.
// Keeps ParseWith(CstBuilder) within the additive-prefix / byte-equal contract
// without paying for a second method-instantiation (Go GC-shape stenciling tax).
func parseWithCst(src string, b *CstBuilder${G(', g Goal')}${EN(', e Entry')}) (int32, error) {
\tw := &b.ws
\tw.free()
\tp := &engine{${hasBracketCells(ir) || hasFailMemo(ir) ? `cursor: cursor{${[...(hasBracketCells(ir) ? ['bm: w.w.bm, bmLog: w.w.bmLog'] : []), ...(hasFailMemo(ir) ? ['cfmStore: w.w.cfmStore'] : [])].join(', ')}}, ` : ''}nodes: b.Nodes[:0], kids: b.Kids[:0], scratch: w.scratch[:0]}${G('; p.goal = g')}${EN('; p.entry = e')}
${lexReadsGoal(ir) ? '\tw.lex.gw = goalWords[g]\n' : ''}\ttoks, err := lexInto(src, b.Toks, &w.lex)
${ir.slash ? `\tp.lxBad, p.lxK${hasSlashSkips(ir) ? ', p.sl, p.slOk' : ''} = err != nil, err${hasSlashSkips(ir) ? ', w.lex.sl, true' : ''} // (with slash forms the parse reads the tokens before a lex error: lexEnd)` : '\tif err != nil { return 0, lexError(src, err) }'}
\th := p.parse(src, toks)
\tb.Nodes, b.Kids, b.Toks, w.scratch = p.nodes, p.kids, p.toks, p.scratch${hasBracketCells(ir) ? `
\t// (the bracket matches' cells are the workspace's, as the builder engine's: kept for the next parse)
\tw.w.bm, w.w.bmLog = p.bm, p.bmLog` : ''}${hasFailMemo(ir) ? '\n\tw.w.cfmStore = p.cfmStore // (the memo\'s store and epoch likewise)' : ''}
\tif h < 0 { return 0, p.failed(src, ${ir.slash ? 'p.lxE' : 'nil'}) }
\treturn h, nil
}
// parseWithW: a builder that parsed before is reused as parse_with does in the Rust target: its
// arena is emptied, its token buffer (the built-in builders') and Workspace are emptied and reused
// (capacity kept), so nothing of the previous parse stays reachable and nothing is allocated again.
func parseWithW(src string, b Builder${G(', g Goal')}${EN(', e Entry')}) (int32, error) {
\tp, fr, ok, err := runW(src, b${recovery ? ', false' : ''}${G(', g')}${EN(', e')})
\tvar bad error
\tif err != nil || !ok || p.pos != len(p.toks) { bad = p.failed(src, err) }
\tp.toks, p.te, p.src, p.b = nil, nil, "", nil${ir.calls ? '; p.kh = nil' : ''} // the workspace keeps buffers, not the input or the builder
\tif bad != nil { return 0, bad }
\tif !fr.present { panic(errNoRoot) }
\treturn fr.h, nil
}
// workspaceOf: b's Workspace, or a new one for a builder that has none.
func workspaceOf(b Builder) *Workspace {
\t// The built-in builders by concrete type: the runtime's interface assertion may allocate (dropsOf).
\tif s, is := b.(*SlimBuilder); is { return &s.ws }
\tif c, is := b.(*CstBuilder); is { return &c.ws }
\tif o, is := b.(WorkspaceOwner); is { return o.Workspace() }
\treturn &Workspace{}
}
// runW: one parse of src with b in b's workspace; the caller drops p's input and builder.
func runW(src string, b Builder${recovery ? ', total bool' : ''}${G(', g Goal')}${EN(', e Entry')}) (*parserW, spanned, bool, *lexErr) {
\tw := workspaceOf(b)
\tw.free()
\tb.Restore(0, 0)
\tp := &w.w
${lexReadsGoal(ir) ? '\tw.lex.gw = goalWords[g]\n' : ''}\ttoks, err := lexInto(src, toksOf(b), &w.lex${recovery ? ', total' : ''})
${ir.slash ? (recovery && hardLexTest(!!ir.indent, 'err.Kind', '==', true) !== null ? `\tif err != nil && total && ${hardLexTest(!!ir.indent, 'err.Kind', '==', true)} { return p, spanned{}, false, err }\n` : '') : `\tif err != nil${recovery ? ` && ${hardLexTest(!!ir.indent, 'err.Kind', '==', true) === null ? '!total' : `(!total || ${hardLexTest(!!ir.indent, 'err.Kind', '==', true)})`}` : ''} { return p, spanned{}, false, err }\n`}\t*p = parserW{cursor: cursor{${hasBracketCells(ir) ? 'bm: p.bm, bmLog: p.bmLog, ' : ''}${hasSlashSkips(ir) ? 'sl: w.lex.sl, ' : ''}${hasFailMemo(ir) ? 'cfmStore: p.cfmStore, ' : ''}bud: ${ir.depth.limit}, deepAt: -1${G(', goal: g')}}, src: src, b: b, drops: dropsOf(b), scratch: p.scratch[:0]}; p.setToks(toks)${hasBracketCells(ir) ? `; p.${goLib('bmOpen')}()` : ''}${hasFailMemo(ir) ? '; p.cfmOpen()' : ''}${ir.calls ? '; p.cfmMay()' : ''}${G('; p.enterGoal()')}
${ir.slash ? `\tp.lgOpen(src); p.lxK = err; p.lxBad = err != nil${recovery ? ' && !total; p.tot = err != nil && total' : ''}${ENTRY_SITES ? '; p.st, p.dem = &p.siteTab, false' : ''}${hasSlashSkips(ir) ? '; p.slOk = true' : ''}\n` : ''}\tfr, ok := ${EN('p.parseRootW(e)', `p.parse${ir.entry}W()`)}
${PLACE ? `\tp.eok = ok${EN('; p.began = e')}\n` : ''}\tok = ok && p.deepAt < 0   // past the nesting limit: rejected, whatever the entry rule matched
\trecordToks(b, p.toks)
${ir.slash ? '\tif !p.lexEnd() { return p, fr, false, p.lxE }\n' : ''}${recovery ? `\tif err != nil${ir.slash ? ' && total' : ''} { return p, fr, ok, err }\n` : ''}\treturn p, fr, ok, nil
}

${ENTRIES ? entriesGo(ir) + '\n' : ''}// errNoRoot: an accepted parse whose builder kept no node for the root (the entry rule). Accepting
// or rejecting is the parser's verdict, never the builder's, so this is no reject: it is a builder
// that breaks the contract (the built-in builders always keep the root), reported loudly.
const errNoRoot = "the builder kept no node for the root rule of an accepted parse (a Builder must return one for the entry rule)"

// ParseWith runs the builder-driven parse. *CstBuilder uses the concrete hot path (the native
// engine); other Builders (e.g. *SlimBuilder) use interface parserW.
// A text the grammar does not derive has no root (0) and a *SyntaxError.
func ParseWith(src string, b Builder) (h int32, err error) {${G(` return ParseWithGoal(src, b, 0) }
// ParseWithGoal is ParseWith of a parse that begins in goal g.
func ParseWithGoal(src string, b Builder, g Goal) (h int32, err error) {`)}${EN(` return ParseWithEntry(src, b, 0${G(', g')}) }
// ParseWithEntry is ParseWith of a text that is one rule e${G(' (a parse that begins in goal g)')}. A document is always the grammar's entry.
func ParseWithEntry(src string, b Builder, e Entry${G(', g Goal')}) (h int32, err error) {`)}
\tif cb, is := b.(*CstBuilder); is {
\t\treturn parseWithCst(src, cb${G(', g')}${EN(', e')})
\t}
\treturn parseWithW(src, b${G(', g')}${EN(', e')})
}

// writeJSONWith: the tree at id of an arena as JSON (src/ir/arena-family.ts arJson: a loop, whatever the tree's depth).
func writeJSONWith(nodes []Node, kids []int32, toks []Tok, id int32, b *strings.Builder) {
\tvar st []int32
\tw := arenaWalk{nodes: nodes, kids: kids, toks: toks, out: b, st: &st}
\tw.arJson(int(id))
}
// arenaWalk: an arena (an engine's or a builder's) as the walks over a finished tree read it (src/ir/arena-family.ts,
// loops over an explicit stack: a tree is as deep as its text makes it): the stack st (its owner's, reused: the
// engine's parse scratch, a builder's walk), liveAfter's marks m, the JSON dump's
// tokens and text (slim: the nodes with the spans of a SlimBuilder's tree).
type arenaWalk struct { nodes []Node; kids []int32; st *[]int32; m []uint64; toks []Tok; out *strings.Builder; slim []SlimNode${VOIDS_GO ? '; voids bool; bd int' : ''} }
${SITES ? goTarget.shared.walkFamily('live', goWalkLowering()) : ''}
${goTarget.shared.spanFamily('shift', VOIDS_GO, goWalkLowering())}
${goTarget.shared.spanFamily('span', VOIDS_GO, goSpanLowering())}
${goTarget.shared.walkFamily('json', goWalkLowering())}
func (w *arenaWalk) arShiftNode(i, tokDelta int) (int, int) {
	nd := &w.nodes[i]
	nd.TokStart += uint32(tokDelta)
	nd.TokEnd += uint32(tokDelta)
	return int(nd.KidStart), int(nd.KidCount)
}
// The walk's stack grown to hold slot n - 1: a new array with every slot of the old one (the owner's below its length,
// the walk's above it), handed to the owner at its length unchanged (so the memory is kept for the next walk).
//go:noinline
func (w *arenaWalk) wkGrow(n int) []int32 {
	old := *w.st
	g := make([]int32, 2*n+32)
	copy(g, old[:cap(old)])
	*w.st = g[:len(old)]
	return g
}
${SITES ? `func (w *arenaWalk) lvMark(i int) { w.m[i>>6] |= 1 << (uint(i) & 63) }
func (w *arenaWalk) lvMarked(i int) bool { return w.m[i>>6]>>(uint(i)&63)&1 != 0 }
` : ''}func (w *arenaWalk) arShiftLeaf(h, tokDelta int) int {
\tti, tt := decodeLeaf(int32(h))
\treturn int(encodeLeaf(uint32(int32(ti)+int32(tokDelta)), tt))
}
func (w *arenaWalk) jsOpen(i int) { fmt.Fprintf(w.out, "{\\"rule\\":%q,\\"children\\":[", RULE_NAMES[w.nodes[i].RuleId]) }
func (w *arenaWalk) jsLeaf(h int) {
\tti, tt := decodeLeaf(int32(h))
\tfmt.Fprintf(w.out, "{\\"tokenType\\":%q,\\"offset\\":%d,\\"end\\":%d}", TT_NAMES[tt], w.toks[ti].Off, leafEnd(w.toks, ti, tt))
}
func (w *arenaWalk) jsComma() { w.out.WriteByte(',') }
func (w *arenaWalk) jsClose(i int) {
\tvar off, end int
\tif w.slim != nil { off, end = int(w.slim[i].Offset), int(w.slim[i].End) } else { off, end = arSpan(w.nodes, w.kids, w.toks, i) }
\tfmt.Fprintf(w.out, "],\\"offset\\":%d,\\"end\\":%d}", off, end)
}

${docWithBlock}
// recordToks hands the built-in builders the parse stream their leaves index.
// toksOf: the token buffer of a built-in builder's last tree, which its next parse lexes into.
func toksOf(b Builder) []Tok {
\tswitch x := b.(type) {
\tcase *CstBuilder:
\t\treturn x.Toks
\tcase *SlimBuilder:
\t\treturn x.Toks
\t}
\treturn nil
}
func recordToks(b Builder, ts []Tok) {
\tswitch x := b.(type) {
\tcase *CstBuilder:
\t\tx.Toks = ts
\tcase *SlimBuilder:
\t\tx.Toks = ts
\t}
}
func CstJSONWith(b *CstBuilder, root int32) string {
\tvar buf strings.Builder
\twriteJSONWith(b.Nodes, b.Kids, b.Toks, root, &buf)
\treturn buf.String()
}
func SlimJSONWith(b *SlimBuilder, root int32) string {
\tvar buf strings.Builder
\tnodes := make([]Node, len(b.Nodes))
\tfor i := range nodes { nodes[i] = b.Nodes[i].Node }
\tvar st []int32
\tw := arenaWalk{nodes: nodes, slim: b.Nodes, kids: b.Kids, toks: b.Toks, out: &buf, st: &st}
\tw.arJson(int(root))
\treturn buf.String()
}
`;
}

const GO_TYPES: Record<Ty, string> = {
  log: '*logView',
  int: 'int', lid: 'uint16', depth: 'int', pos: 'int', idx: 'int', byte: 'uint8', bool: 'bool', str: 'string', meta: 'alignMeta', tok: 'Tok', edit: 'Edit',
  metas: '[]alignMeta', toks: '[]Tok', bools: '[]bool', depths: '[]int', ints: '[]int', cells: '[]int', idxs: '[]int32', edits: '[]Edit',
};
const GO_TOK: Record<TokInt, string> = { off: 'uint32', end: 'uint32', kid: 'uint16', lid: 'uint16', fl: 'uint8' };
const GO_MK: Record<keyof MkMeta, string> = { fd: 'uint32', pd: 'uint32', lc: 'bool', lb: 'bool', hd: 'bool', td: 'uint32' };
// Operator spelling and binding strength; unary is 90, a negative literal 7.
const GO_OPS: Record<BinOp, [string, number]> = {
  band: ['&', 0], bor: ['|', 0],
  or: ['||', 1], and: ['&&', 2], eq: ['==', 3], ne: ['!=', 3], lt: ['<', 4], ult: ['<', 4], le: ['<=', 4], gt: ['>', 4], ge: ['>=', 4], shr: ['>>', 5], shl: ['<<', 5], add: ['+', 6], sub: ['-', 6],
};
const GO_IND = '\t';
const exported = (s: string): string => s[0].toUpperCase() + s.slice(1);
const goWrap = (r: R, min: number): string => (r.prec < min ? `(${r.c})` : r.c);
const goBlock = (lines: string[]): string[] => lines.map((l) => GO_IND + l);

// Shared-algorithm lowering: explicit conversions, slices; a list with an exact final length is
// made with that capacity, any other list grows by append (no estimate is reserved: 6183a29).
// Go: a type's export is its spelling, so a record (none is in the package API) is spelled unexported.
const goRec = (r: string): string => r[0]!.toLowerCase() + r.slice(1);
const goType = (t: Ty): string => (isRecList(t) ? `[]${goRec(recName(t))}` : isRec(t) ? goRec(recName(t)) : isOpt(t) ? `*${goRec(recName(t))}` : GO_TYPES[t]);
// A Go string literal; Go rejects a byte order mark inside a source file, so it is an escape.
const goLit = (v: string): string => JSON.stringify(v).replace(/\ufeff/g, '\\uFEFF');
// `rv` / `rt`: an engine method's receiver and its type (the recovery interpreter's; the re-bind
// family's is each engine form's: goLoweringFor).
// The walks over a finished tree (arenaWalk): the arena's reads and writes and the stack's length printed in place
// instead of as arenaWalk methods (a Go codegen fact): Go's inliner leaves a NOP (an inline mark) for an inlined call
// with no instruction of its own, up to five per visited node in a walk's inner loop (objdump), as many instructions
// as the recursion's call cost. (The other externs are methods.)
// The walk's stack is a local slice st, the owner's resliced to its capacity (each walk opens with it): a slot is
// written and read at the walk's top t with no store or reload of the owner's length per push or pop (Go reloads a
// slice reached through a pointer after every store); the owner's length is never changed, so wkCut is nothing.
const GO_WALK_INLINE: Record<string, (a: string[]) => string> = {
  arKidStart: ([i]) => `int(w.nodes[${i}].KidStart)`,
  arKidCount: ([i]) => `int(w.nodes[${i}].KidCount)`,
  arKid: ([s]) => `int(w.kids[${s}])`,
  arKidSet: ([s, x]) => `w.kids[${s}] = int32(${x})`,
  wkLen: () => 'len(*w.st)',
  wkPut: ([t, x]) => `if (${t}) >= len(st) { st = w.wkGrow((${t}) + 1) }; st[${t}] = int32(${x})`,
  wkPut2: ([t, x, y]) => `if (${t})+1 >= len(st) { st = w.wkGrow((${t}) + 2) }; st[${t}] = int32(${x}); st[(${t})+1] = int32(${y})`,
  wkAt: ([t]) => `int(st[${t}])`,
  wkCut: () => '',
  arShiftPlace: ([i]) => `w.nodes[${i}].KidStart = uint32(int32(w.nodes[${i}].KidStart) + int32(w.bd))`,
  arPlaces: () => '(w.voids && w.bd != 0)',
};
// A node's span: a function over the lists, not a method of arenaWalk (making one per call cost 49 instructions a node).
const GO_SPAN_INLINE: Record<string, (a: string[]) => string> = {
  arKidStart: ([i]) => `int(nodes[${i}].KidStart)`,
  arKidCount: ([i]) => `int(nodes[${i}].KidCount)`,
  arKid: ([s]) => `int(kids[${s}])`,
  arTokStart: ([i]) => `int(nodes[${i}].TokStart)`,
  arTokEnd: ([i]) => `int(nodes[${i}].TokEnd)`,
  arVoid: ([i]) => `nodes[${i}].Void`,
  arTokOff: ([t]) => `int(toks[${t}].Off)`,
  arTokStop: ([t]) => `int(toks[${t}].End)`,
};
const goSpanLowering = (): Lowering => {
  const L = goLoweringFor('w', 'arenaWalk');
  return {
    ...L,
    expr: { ...L.expr, call: (name, args, method) => GO_SPAN_INLINE[name]?.(args) ?? L.expr.call(name, args, method) },
    stmt: { ...L.stmt, fn: (f) => L.stmt.fn({ ...f, method: false, params: [{ name: 'nodes', type: '[]Node' }, { name: 'kids', type: '[]int32' }, { name: 'toks', type: '[]Tok' }, ...f.params] }) },
  };
};
const goWalkLowering = (): Lowering => {
  const L = goLoweringFor('w', 'arenaWalk');
  const open = 'st := (*w.st)[:cap(*w.st)]';
  return {
    ...L,
    expr: { ...L.expr, call: (name, args, method) => GO_WALK_INLINE[name]?.(args) ?? L.expr.call(name, args, method) },
    stmt: { ...L.stmt, fn: (f) => L.stmt.fn(f.body.some((l) => l.includes('st[')) ? { ...f, body: [open, ...f.body] } : f) },
  };
};
// The Go keywords: the one place a Go identifier is made from a name (a local, parameter or function of the IR) is `goIdent`; a keyword takes a `_` suffix.
const GO_KEYWORDS = new Set(['break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type', 'var']);
const goIdent = (n: string): string => (GO_KEYWORDS.has(n) ? `${n}_` : n);
const goLoweringFor = (rv: string, rt: string): Lowering => ({
  leafToks: LEAF_TOKS,
  logParam: true,
  stepsElements: true,   // (goRecords)
  fitDocLists: true,     // (goRecords, siteGrowGo)
  engine: (f, parse) => `${rv}.${parse ? 'p.' : ''}${f}`,
  units: UNITS,
  ident: goIdent,
  num: { int: 'int', lid: 'uint16', depth: 'int', pos: 'int', idx: 'int', byte: 'uint8' },
  type: (t) => goType(t),
  cast: (_cx, r, nat) => ({ ...r, c: `${nat}(${r.c})`, nat, prec: ATOM }),
  owns: false,
  spliceInline: true,
  // Go has no compile-time construction of a table, so a [256]bool literal names every member; a
  // cold table (tested off the hot path) is a 128-bit mask instead, a shift and a mask per test.
  charSet: (name, rs, cold) => cold ? `var ${name} = [2]uint64{${unitMask(rs, 0)}, ${unitMask(rs, 64)}}`
    : `var ${name} = [256]bool{${rs.flatMap(([lo, hi]) => Array.from({ length: hi - lo + 1 }, (_, k) => `${lo + k}: true`)).join(', ')}}`,
  // A byte loop: Rust's four-bytes-per-round shape measured slower here (measure-targets, PR #138:
  // go-reuse +2.9% to +3.8% on acorn / checker / gen-textmate), the compiler keeps the loop tight already.
  runEndFn: `// lexRunEnd is the end of the run of bytes in set from i: the first j >= i at which s ends or s[j] is not in it.
func lexRunEnd(s string, i int, set *[256]bool) int {
\tfor i < len(s) && set[s[i]] {
\t\ti++
\t}
\treturn i
}`,
  findFn: `// lexFind is where lit next occurs in s from i: the first j >= i at which s has it, or len(s).
func lexFind(s string, i int, lit string) int {
\tif k := strings.Index(s[i:], lit); k >= 0 {
\t\treturn i + k
\t}
\treturn len(s)
}`,
  // Per window of 256 bytes, the standard library's byte search (assembly, many bytes per step:
  // faster in Go than a word-at-a-time loop, which Go compiles without ANDN and with each mask
  // constant reloaded per word) for each byte a stop begins with, each search bounded by the
  // nearest stop found so far; a stop of several bytes is confirmed in place. The window keeps
  // the work linear when a stop is absent from the rest of the input.
  findAnyFn: (stops) => {
    const { one, wide } = stopBytes(stops);
    const hex = (b: number) => `0x${b.toString(16).toUpperCase().padStart(2, '0')}`;
    const goStr = (q: number[]) => `"${q.map((b) => `\\x${b.toString(16).padStart(2, '0')}`).join('')}"`;
    const ones = one.map((b) => `\t\tif k := strings.IndexByte(s[i:e], ${hex(b)}); k >= 0 {\n\t\t\te = i + k\n\t\t}`);
    const leads = [...new Set(wide.map((w) => w.head[0]!))];
    const wides = leads.map((lead) => {
      const here = wide.filter((w) => w.head[0] === lead).map((w) => `(strings.HasPrefix(s[j:], ${goStr(w.head)}) && j+${w.head.length} < len(s) && (${w.last.map((l) => `s[j+${w.head.length}] == ${hex(l)}`).join(' || ')}))`).join(' || ');
      return `\t\tfor j := i; ; j++ {
\t\t\tk := strings.IndexByte(s[j:e], ${hex(lead)})
\t\t\tif k < 0 {
\t\t\t\tbreak
\t\t\t}
\t\t\tj += k
\t\t\tif ${here} {
\t\t\t\te = j
\t\t\t\tbreak
\t\t\t}
\t\t}`;
    });
    return `// ${findAnyName(stops)} is where the next of ${stops.map((c) => `U+${c.toString(16).toUpperCase().padStart(4, '0')}`).join(', ')} is in s from i: the index of its first byte, or len(s).
func ${findAnyName(stops)}(s string, i int) int {
\tfor i < len(s) {
\t\tw := len(s)
\t\tif w-i > 256 {
\t\t\tw = i + 256
\t\t}
\t\te := w
${[...ones, ...wides].join('\n')}
\t\tif e < w {
\t\t\treturn e
\t\t}
\t\ti = w
\t}
\treturn i
}`;
  },
  expr: {
    literal: (v) => ({ c: typeof v === 'string' ? goLit(v) : String(v), prec: typeof v === 'number' && v < 0 ? 7 : ATOM }),
    not: (r) => ({ c: `!${goWrap(r, ATOM)}`, prec: 90 }),
    bin: (op, a, b) => {
      // (unsigned: each side cast, whole)
      if (op === 'ult') { const u = (c: string) => `uint(${c})`; return { c: `${u(a.c)} < ${u(b.c)}`, prec: 4 }; }
      const [sp, p] = GO_OPS[op];
      const side = (r: R, right: boolean): string =>
        (r.prec < p || (right && r.prec === p) || ((op === 'shr' || op === 'shl' || op === 'band' || op === 'bor') && r.prec < ATOM) || (COMPARISON.has(op) && r.prec >= 3 && r.prec <= 4) ? `(${r.c})` : r.c);
      return { c: `${side(a, false)} ${sp} ${side(b, true)}`, prec: p };
    },
    // An engine method is one of the recovery engine `rv *recov`.
    call: (name, args, method, parse) => `${method ? `${rv}.` : ''}${parse ? `p.${goLib(name)}` : name}(${args.join(', ')})`,
    len: (cx, l) => cx.atom(`len(${l.c})`, 'int', 'int'),
    code: (cx, s, i) => cx.atom(`int(${goWrap(s, ATOM)}[${i.c}])`, 'int', 'int'),
    hasAt: (cx, s, i, lit) => cx.atom(`strings.HasPrefix(${goWrap(s, ATOM)}[${i.c}:], ${goLit(lit)})`, 'bool', 'bool'),
    inSet: (cx, set, c, cold) => (cold
      ? { c: `${goWrap(c, ATOM)} < 128 && ${set}[${goWrap(c, ATOM)}>>6]>>(${goWrap(c, ATOM)}&63)&1 != 0`, ty: 'bool', nat: 'bool', prec: GO_OPS.and[1] }
      : cx.atom(`${set}[${c.c}]`, 'bool', 'bool')),
    runEnd: (cx, set, s, i) => cx.atom(`lexRunEnd(${s.c}, ${i.c}, &${set})`, 'int', 'int'),
    find: (cx, s, i, lit) => cx.atom(`lexFind(${s.c}, ${i.c}, ${JSON.stringify(lit)})`, 'int', 'int'),
    findAny: (cx, s, i, stops) => cx.atom(`${findAnyName(stops)}(${s.c}, ${i.c})`, 'int', 'int'),
    cat: (cx, parts) => ({ ...cx.atom(parts.map((r) => goWrap(r, 7)).join(' + '), 'str', 'str'), prec: 6 }),
    // The decoded table is a field of the recovery engine, set when a run starts from the table decoded
    // once per process (intTable).
    tab: (cx, name, i) => cx.atom(`${rv}.tab${name}[${i.c}]`, 'int', 'int'),
  },
  stmt: {
    comment: (text) => [`// ${text}`],
    let: (cx, s) => {
      if (s.emptyList) return [`var ${s.id} ${cx.type(s.ty, 'local')}`];
      if (!isNum(s.ty)) return [`${s.id} := ${s.r.c}`];
      const nat = cx.nat(s.ty);
      if (s.r.lit) return [nat === 'int' ? `${s.id} := ${s.r.c}` : `var ${s.id} ${nat} = ${s.r.c}`];
      return [`${s.id} := ${cx.coerce(s.r, nat)}`];
    },
    set: (id, val) => [`${id} = ${val}`],
    if: (s) => {
      const head = `if ${s.c}`;
      if (s.inline !== undefined && GO_IND.length * s.depth + head.length + s.inline.length + 5 <= 110) return [`${head} { ${s.inline} }`];
      return [`${head} {`, ...goBlock(s.then), ...(s.else ? ['} else {', ...goBlock(s.else)] : []), '}'];
    },
    while: (c, body) => [c === 'true' ? 'for {' : `for ${c} {`, ...goBlock(body), '}'],
    break: () => ['break'],
    run: (call) => call,
    return: (vals) => [`return ${vals.join(', ')}`],
    fn: (f) => [
      ...f.doc.map((l) => `// ${l}`),
      ...(f.cold || f.rare ? ['//go:noinline'] : []),
      `func ${f.method ? `(${rv} *${rt}) ` : ''}${f.name}(${f.params.map((p) => `${p.name} ${p.type}`).join(', ')}) ${f.rets.length === 0 ? '' : f.rets.length === 1 ? `${f.rets[0]} ` : `(${f.rets.join(', ')}) `}{`,
      ...goBlock(f.body),
      '}',
    ].join('\n'),
  },
  // The packed table and its decoding at the first use, once per process as the TS and Rust targets do
  // (sync.Once: documents may be parsed on several goroutines; "fmt" and "strings" link "sync" already).
  intTable: (name, packed) => `const tabS${name} = ${JSON.stringify(packed)}
var tabOnce${name} sync.Once
var tabD${name} []int
// tab${name}Decoded is tabS${name} decoded, once per process.
func tab${name}Decoded() []int {
\ttabOnce${name}.Do(func() { tabD${name} = unpackInts(tabS${name}) })
\treturn tabD${name}
}`,
  relex: {
    index: 'int',
    expr: {
      index: (l, i) => ({ c: `${goWrap(l, ATOM)}[${i.c}]`, prec: ATOM }),
      metaInt: (cx, m, f) => cx.atom(`${goLib(`am${exported(f)}`)}(${m.c})`, 'int', 'uint32'),
      metaFlag: (cx, m, f) => cx.atom(`${goLib(`am${exported(f)}`)}(${m.c})`, 'bool', 'bool'),
      tokInt: (cx, t, f) => cx.atom(`${goWrap(t, ATOM)}.${exported(f)}`, 'int', GO_TOK[f]),
      tokNl: (cx, t) => cx.atom(`${goWrap(t, ATOM)}.Nl`, 'bool', 'bool'),
      editInt: (cx, e, f) => cx.atom(`${e.c}.${exported(f)}`, 'int', 'int'),
      editText: (cx, e) => cx.atom(`${e.c}.Text`, 'str', 'str'),
      tokText: (cx, s, t) => cx.atom(`tokText(${s.c}, &${goWrap(t, ATOM)})`, 'str', 'str'),
      substr: (cx, s, a, b) => cx.atom(`${goWrap(s, ATOM)}[${cx.coerce(a, 'int')}:${cx.coerce(b, 'int')}]`, 'str', 'str'),
      lidOf: (cx, s) => cx.atom(`lidOf(${s.c})`, 'lid', cx.nat('lid')),
      mkMeta: (cx, fs) => cx.atom(`mkAlign(${fs.map(([f, r]) => cx.coerce(r, GO_MK[f])).join(', ')})`, 'meta', 'meta'),
      shiftTok: (cx, t, d) => cx.atom(`${goLib('shiftTok')}(${t.c}, ${cx.coerce(d, 'int')})`, 'tok', 'tok'),
      retok: (cx, t, e, k) => cx.atom(`Tok{${t.c}.Off, ${cx.coerce(e, 'uint32')}, ${cx.coerce(k, 'uint16')}, ${t.c}.Lid, ${t.c}.Nl}`, 'tok', 'tok'),
      tokEq: (_cx, a, b) => ({ c: `${a.c} == ${b.c}`, ty: 'bool', nat: 'bool', prec: GO_OPS.eq[1] }),
      metaEq: (_cx, a, b) => ({ c: `${a.c} == ${b.c}`, ty: 'bool', nat: 'bool', prec: GO_OPS.eq[1] }),
      splice: (cx, s, a, b, ins) => ({ c: `${goWrap(s, ATOM)}[:${cx.coerce(a, 'int')}] + ${ins.c} + ${goWrap(s, ATOM)}[${cx.coerce(b, 'int')}:]`, ty: 'str', nat: 'str', prec: GO_OPS.add[1] }),
      noLog: (cx) => cx.atom('nil', 'log', 'log'),
      newList: (cx, ty, cap) => cx.atom(cap ? `make(${goType(ty)}, 0, ${cx.coerce(cap, 'int')})` : 'nil', ty, ty, { owned: true }),
      falses: (cx, n) => cx.atom(`make([]bool, ${cx.coerce(n, 'int')})`, 'bools', 'bools', { owned: true }),
      zeros: (cx, n) => cx.atom(`make([]int, ${cx.coerce(n, 'int')})`, 'ints', 'ints', { owned: true }),
    },
    stmt: {
      setAt: (id, i, val) => [`${id}[${i}] = ${val}`],
      push: (_cx, l, rs, ty) => (ty === 'cells' ? rs.map((r) => `${l} = append(${l}, ${r.c})`) : [`${l} = append(${l}, ${rs.map((r) => r.c).join(', ')})`]),
      truncate: (cx, l, r) => [`${l} = ${l}[:${cx.coerce(r, 'int')}]`],
      spliceIn: (cx, l, _ty, a, b, from, n) => [`${l} = ${goLib('listSplice')}(${l}, ${cx.coerce(a, 'int')}, ${cx.coerce(b, 'int')}, ${goWrap(from, ATOM)}[:${cx.coerce(n, 'int')}])`],
      // (four at a time: Go neither unrolls nor vectorizes, and the loop's own steps are more than the two additions)
      shiftFrom: (cx, l, from, d) => {
        const by = (at: string): string => `${at}.Off += by; ${at}.End += by`;
        return ['{', `\ta, by := ${l}[${cx.coerce(from, 'int')}:], uint32(${cx.coerce(d, 'int')})`,
          '\tfor ; len(a) >= 4; a = a[4:] {', '\t\tp := (*[4]Tok)(a)', ...[0, 1, 2, 3].map((i) => `\t\t${by(`p[${i}]`)}`), '\t}',
          `\tfor i := range a { ${by('a[i]')} }`, '}'];
      },
      carryAt: (cx, l, i, d, f) => { const at = `${l}[${cx.coerce(i, 'int')}]`; return [`${at} = ${at} + alignMeta(${cx.coerce(d, 'int')}<<6) ^ alignMeta(${cx.coerce(f, 'int')})`]; },
      for: (cx, v, from, to, body) => [`for ${v} := ${cx.coerce(from, 'int')}; ${v} < ${cx.coerce(to, 'int')}; ${v}++ {`, ...goBlock(body), '}'],
      forEach: (v, l, body) => [`for _, ${v} := range ${l} {`, ...goBlock(body), '}'],
      destructure: (_cx, s) => [`${s.ids.join(', ')} ${s.declare ? ':=' : '='} ${s.call}`],
      lexStep: (_cx, s) => [`${[s.pos, ...s.state, s.err].join(', ')} = lexFrom(${s.text.c}, ${s.pos}, ${[...s.state, ...(s.records ? [s.metas ? `[1]*[]alignMeta{&${s.metas}}` : '[0]*[]alignMeta{}'] : []), ...(SLASH_LC_GO ? [s.log ?? 'nil'] : []), ...(s.slash ? [s.sl === null ? 'nil' : `&${s.sl}`] : []), `&${s.out}`].join(', ')}, 1${s.goal ? `, uint8(${s.goal.c})` : ''}${s.total ? ', true' : ''})`],
      // (a total lex: lexInto's trailing flag, the recovery module's)
      lexAll: (_cx, s) => [s.total || s.goal ? `${s.out}, ${s.err} := lexInto(${s.text.c}, nil, &lexStacks{${s.goal ? `gw: uint8(${s.goal.c})` : ''}}${s.total ? ', true' : ''})` : `${s.out}, ${s.err} := lexAll(${s.text.c})`],
    },
  },
  record: {
    field: (cx, r, _rec, f, ty, nat) => cx.atom(`${goWrap(r, ATOM)}.${exported(f)}`, ty, nat),
    setField: (id, f, val) => [`${id}.${exported(f)} = ${val}`],
    make: (cx, rec, fs) => cx.atom(`${goRec(rec)}{${fs.map(([f, v]) => `${exported(f)}: ${v}`).join(', ')}}`, `rec_${rec}`, `rec_${rec}`, { owned: true }),
    refType: (rec) => `*${goRec(rec)}`,
    refArg: (r) => `&${r.c}`,
    extend: (_cx, l, from) => [`${l} = append(${l}, ${from.c}...)`],
    // A typed nil: it declares a local (:=) of the optional's type.
    none: (cx, rec) => cx.atom(`(*${goRec(rec)})(nil)`, `opt_${rec}`, `opt_${rec}`),
    some: (cx, rec, r) => cx.atom(`&${goWrap(r, ATOM)}`, `opt_${rec}`, `opt_${rec}`),
    isSome: (_cx, r) => ({ c: `${goWrap(r, 4)} != nil`, prec: 3 }),
    unwrap: (cx, rec, r) => cx.atom(`(*${goWrap(r, ATOM)})`, `rec_${rec}`, `rec_${rec}`),
  },
});
const goLowering: Lowering = goLoweringFor('rv', 'recov');

// No callee-FIRST body guards: a Go rd call refused at its dispatch costs less than the guard's test
// on every iteration (measured: starInC 35 -> 48 instructions per call, typescript.d.ts +0.46% reuse).
export const FACTS: PortableFacts = { calleeFirstGuards: false };

// The runner's batch-total mode (emit option `recovery`): NUL-separated inputs in, one line per
// input out: [accepted, [[off, end, message, relOff, relEnd, relMessage], ...]] (relOff -1: none).
// batch-interp <depth>: [accepted, steps, CST JSON or ""] per input, by ParseInterpreted.
const GO_BATCH_INTERP = `	if len(os.Args) > 2 && os.Args[1] == "batch-interp" {
		depth, _ := strconv.Atoi(os.Args[2])
		var b strings.Builder
		for _, s := range strings.Split(src, "\\x00") {
			cb := &CstBuilder{}
			h, ok, steps := ParseInterpreted(s, cb, depth)
			cst := ""
			if ok { cst = CstJSONWith(cb, h) }
			line, _ := json.Marshal([]interface{}{ok, steps, cst})
			b.Write(line); b.WriteByte('\\n')
		}
		os.Stdout.WriteString(b.String())
		return
	}
`;
// batch-trivia (EmitOptions.trivia): NUL-separated inputs in, one line per input out — the trivia
// spans of every gap between tokens as one flat JSON array of (start, end, kind) byte triples, or
// "!" for a lexer error.
const GO_BATCH_TRIVIA = `	if len(os.Args) > 1 && os.Args[1] == "batch-trivia" {
		var b strings.Builder
		for _, s := range strings.Split(src, "\\x00") {
			toks, err := Tokenize(s)
			if err != nil { b.WriteString("!\\n"); continue }
			out := []int{}
			prev := 0
			for _, t := range toks { out = append(out, Trivia(s, prev, t.Off)...); prev = t.End }
			out = append(out, Trivia(s, prev, len(s))...)
			j, _ := json.Marshal(out)
			b.Write(j); b.WriteByte('\\n')
		}
		os.Stdout.WriteString(b.String())
		return
	}
`;
// batch-total-edit: NUL-separated edit-session payloads ({init, batches}) in, one line per session
// out: the TotalDoc's state after creation and after each batch, a JSON array of {r: tokens relexed
// (-1 at creation), e: the offset of the error the total lex stops at (-1: none), t: the tokens as
// flat (off, end, kid, lid, nl 0/1) runs, d: the lexer diagnostics as [off, end, message], s: validation}.
const GO_BATCH_TOTAL_EDIT = `	if len(os.Args) > 1 && os.Args[1] == "batch-total-edit" {
		row := func(e *Diagnostic) []interface{} {
			if e == nil { return nil }
			r := []interface{}{e.Offset, e.End, e.Message, -1, -1, ""}
			if e.Related != nil { r[3], r[4], r[5] = e.Related.Offset, e.Related.End, e.Related.Message }
			return r
		}
		state := func(d *TotalDoc, r int, s bool, u int) map[string]interface{} {
			e := -1
			if d.LexError() != nil { e = d.LexError().Offset }
			t := []int{}
			for _, k := range d.Tokens() {
				nl := 0
				if k.Nl { nl = 1 }
				t = append(t, k.Off, k.End, int(k.Kid), int(k.Lid), nl)
			}
			ds := [][]interface{}{}
			for _, g := range d.LexDiagnostics() { ds = append(ds, []interface{}{g.Offset, g.End, g.Message}) }
			g := [][]interface{}{}
			for i := range d.Errors() { g = append(g, row(&d.Errors()[i])) }
			var x interface{}
			if j := d.CstJSON(); j != "" { x = j }
			return map[string]interface{}{"r": r, "e": e, "t": t, "d": ds, "s": s, "x": x, "g": g, "p": row(d.Strict()), "u": u}
		}
		var b strings.Builder
		for _, s := range strings.Split(src, "\\x00") {
			var sess struct {
				Init    string              \`json:"init"\`
				Batches [][][3]interface{}   \`json:"batches"\`
			}
			if json.Unmarshal([]byte(s), &sess) != nil { os.Exit(1) }
			d := NewTotalDoc(sess.Init)
			d.SetValidate(true)
			states := []interface{}{state(d, -1, true, -1)}
			for _, batch := range sess.Batches {
				edits := make([]Edit, len(batch))
				for i, t := range batch { edits[i] = Edit{Start: int(t[0].(float64)), End: int(t[1].(float64)), Text: t[2].(string)} }
				tryEdit(func() { d.Edit(edits) })
				// (TreeEq: the document's own comparison of its tree, diagnostics and strict error with a fresh ParseTotal)
				states = append(states, state(d, d.Align().Relexed, *d.Align().StreamEq && (d.Align().TreeEq == nil || *d.Align().TreeEq), d.Align().Reused))
			}
			line, _ := json.Marshal(states)
			b.Write(line); b.WriteByte('\\n')
		}
		os.Stdout.WriteString(b.String())
		return
	}
`;
// Both modes for a grammar with goals: `batch-total <goal>`, and a payload's "goal" (as batch and edit-session).
function goalTotalGo(modes: string): string {
  const r: [string, string][] = [
    ['os.Args[1] == "batch-total" {\n', '$&\t\tvar g Goal\n\t\tif len(os.Args) > 2 { g = goalNamed(os.Args[2]) }\n'], ['ParseTotalWork(s, cb)', 'parseTotalWork(s, cb, g)'],
    ['\t\t\t\tInit    string              `json:"init"`\n', '$&\t\t\t\tGoal    string              `json:"goal"`\n'],
    ['d := NewTotalDoc(sess.Init)', 'var g Goal\n\t\t\tif sess.Goal != "" { g = goalNamed(sess.Goal) }\n\t\t\td := NewTotalDocGoal(sess.Init, g)'],
  ];
  return r.reduce((t, [at, to]) => { if (t.split(at).length !== 2) throw new Error(`go runner: no single "${at}"`); return t.replace(at, to); }, modes);
}
const GO_BATCH_TOTAL = `	if len(os.Args) > 1 && os.Args[1] == "batch-total" {
		var b strings.Builder
		for _, s := range strings.Split(src, "\\x00") {
			cb := &CstBuilder{}
			h, ok, errs, strict, w := ParseTotalWork(s, cb)
			rows := make([][]interface{}, 0, len(errs))
			for _, e := range errs {
				row := []interface{}{e.Offset, e.End, e.Message, -1, -1, ""}
				if e.Related != nil { row[3], row[4], row[5] = e.Related.Offset, e.Related.End, e.Related.Message }
				rows = append(rows, row)
			}
			cst := ""
			if ok { cst = CstJSONWith(cb, h) }
			var srow []interface{}
			if strict != nil {
				srow = []interface{}{strict.Offset, strict.End, strict.Message, -1, -1, ""}
				if strict.Related != nil { srow[3], srow[4], srow[5] = strict.Related.Offset, strict.Related.End, strict.Related.Message }
			}
			line, _ := json.Marshal([]interface{}{ok, rows, cst, w.Steps, w.Attempts, w.MaxAttempts, srow, w.Scanned})
			b.Write(line); b.WriteByte('\\n')
		}
		os.Stdout.WriteString(b.String())
		return
	}
`;
// The emit option `recovery` (src/emit.ts): total parsing's entry, a region appended to the default
// module and touching none of it. ParseTotal runs the entry rule as parseWithW does (runW, the
// builder engine, for every builder); on a reject the recovery family decides the diagnostic from
// the position the entry stopped at and the tokens the parse examined.
// What the recovering parse of a document (recovE) keeps of its rows (recovery-family.ts rowFns).
const recRowsGo = (ir: ParserIR): RecRows => (REC_ROWS_GO ? { iter: ENTRY_SITES && entryIterOne(ir) } : null);
// The interpreter's engine (src/ir/recovery-family.ts engineFns) over the builder engine parserW:
// each a call of what its native functions do. recov is a struct of its own, so the default
// module's parserW is unchanged; the native dispatch by id is a switch over the plan's ids
// (ParserIR.forms says which functions exist in building form).
function recoveryEngineGo(ir: ParserIR, shared: SharedAlgorithms, verify: boolean, E = false): string {
  // E: the interpreter over the DIRECT engine (recovE: a total document's recovering parse, in its strict tree's
  // arena, recording and adopting rows: REC_ROWS_GO); else over the builder engine (recov: ParseTotal, any Builder).
  // Their methods differ only where the engines spell a step differently (the building forms' names and results,
  // leaf push, finish, the arena's mark and undo).
  const RV = E ? 'recovE' : 'recov', PT = E ? 'engine' : 'parserW', NT = E ? 'E' : '';
  const callR = (c: string): string => (E ? `rv.p.${goLib('callRule')}(${c})` : `rv.p.${goLib('callRuleW')}(${c})`);
  const ids = buildLexIdPlan(ir), ar = buildArenaIdPlan(ir, ids);
  // The native dispatch (recovery-family.ts nativeCases): a switch, or a package-level table
  // `name` of the method expressions of type `ty` (a hole: nil); `use` spells the result of the
  // function's call with arguments a.
  const nc = nativeCases(ir, ar), decls: string[] = [];
  const disp = <X>(on: string, name: string, ty: string, cases: [number, X][], fn: (x: X) => string, use: (call: (a: string) => string) => string) => {
    const d = shorterDispatch(cases, fn, (cs) => `switch ${on} {${cs.map(([k, c]) => `\n\tcase ${k}: return ${use((a) => `rv.p.${c}(${a})`)}`).join('')}\n\t}\n\tpanic("recovery: no native function")`,
      (slots) => ({ body: `return ${use((a) => `${name}${NT}[${on}](rv.p${a ? `, ${a}` : ''})`)}`, decl: `var ${name}${NT} = [...]${ty}{${slots.map((x) => (x ? `(*${PT}).${x}` : 'nil')).join(', ')}}\n` }));
    decls.push(d.decl);
    return d.body;
  };
  const opRead = ids.gtComps.length === 0 ? '\tlid, n, end := t.Lid, 1, t.End'
    : `\tlid, n, end := gtOp(p.toks, p.pos)\n\tif ${goLeadIs(ids, 't.Lid')} { if e := p.pos + n + 1; e > p.maxLook { p.maxLook = e } }`;
  // A document's recovering parse calls a rule's recording form (a site callee's through its site: the old row
  // there adopted, or its row made), unless a re-bind is open; its row id by the rule's id (0: none).
  const recRid: [number, number][] = [];
  let recRule = '', recBp = '', recSh = '';
  if (E) {
    const arms: string[] = [];
    for (const [k, name] of nc.rule) if (SITE_FORMS.rules.has(name)) {
      const rid = rowIdOf(ir.sites!, name) ?? 0;
      if (rid > 0) recRid.push([k, rid]);
      const c0 = `p.${goLib('callRule')}(p.sparse${name}())`, c = SITE_PRATT_GO.has(name) ? onEditGo(`p.${goLib('callRule')}(p.parse${name}())`, c0) : c0;
      arms.push(`\n\t\tcase ${k}: return ${rid > 0 ? `p.site(func() bool { return ${c} }, ${rid}, false)` : c}`);
    }
    // (an operator rule's and a shared step's recording forms, in an edit's parse: onEditGo)
    const onRec = (on: string, as: string[]): string => (as.length === 0 ? '' : `\n\tif p := rv.p; p.rec && p.held${hasRebind(ir) ? ' && p.rb == 0' : ''} {\n\t\tswitch ${on} {${as.join('')}\n\t\t}\n\t}`);
    recBp = onRec('r', nc.bp.filter(([, name]) => SITE_FORMS.rules.has(name)).map(([k, name]) => `\n\t\tcase ${k}: return p.${goLib('callRule')}(p.sbp_${name}(bp))`));
    recSh = onRec('i', nc.shared.filter(([, i]) => SITE_FORMS.shared[i]).map(([k, i]) => `\n\t\tcase ${k}: return p.${goLib(`sub${i}S`)}()`));
    if (arms.length) recRule = `\n\tif p := rv.p; p.rec${hasRebind(ir) ? ' && p.rb == 0' : ''} {\n\t\tswitch r {${arms.join('')}\n\t\t}\n\t}`;
  }
  const iterBody = E && recRowsGo(ir)?.iter ? ENTRY_ITER_GO : '';
  if (E && recRowsGo(ir)?.iter && iterBody === '') throw new Error('recovery: the entry repetition\'s recording form was not printed before the interpreter\'s engine');
  const out = `// ${RV}: the interpreter's state (recovery-family.ts ENGINE_FIELDS) over p, the plan's decoded table, the
// memo of interpreted rule entries (riMemo), and the binary operator it last read.
type ${RV} struct {
	p *${PT}
	marks, rm, mo, tabrt${ir.container && !ir.container.back ? ', opens' : ''} []int
	finOff, opN, steps, scanned int
	opEnd uint32
}
// A fresh repair memory (recovery-family.ts RM_*): not recovering, no failure, no probe, no frame.
func newRecov${NT}(p *${PT}) *${RV} {
	rm := make([]int, ${RM_DIAGS}, ${RM_DIAGS} + 64)
	rm[${RM_FAIL}], rm[${RM_PROBE}], rm[${RM_SP}] = -1, -1, -1
	return &${RV}{p: p, marks: make([]int, 0, 64), rm: rm, tabrt: tabrtDecoded()}
}
${hasRebind(ir) ? '' : markCellsGo(PT)}func (rv *${RV}) enLit(l int) bool { return ${E ? `rv.p.${goLib('matchLit')}(uint16(l))` : `rv.p.${goLib('litW')}(uint16(l)) && rv.p.takeW(${goLib('litTt')}(uint16(l)))`} }
func (rv *${RV}) enTok(k int) bool { return ${E ? `rv.p.matchTok(uint16(k))` : `rv.p.${goLib('tokW')}(uint16(k)) && rv.p.takeW(uint16(k))`} }
func (rv *${RV}) enInSet(k, lid, kid int) bool { w := k >> 5; return (_tokenSets[lid][w]|_tokenSets[_tokenSetKid+kid][w])&(1<<(k&31)) != 0 }
func (rv *${RV}) enLook(id int) bool {
	${disp('id', 'ntLook', `func(*${PT}) bool`, nc.look, (i) => `look${i}`, (c) => c(''))}
}
func (rv *${RV}) enRule(r int) bool {${E ? recRule : ''}
	${disp('r', 'ntRule', E ? 'func(*engine) int32' : 'func(*parserW) (spanned, bool)', nc.rule, (r) => (E ? `parse${r}` : `parse${r}W`), (c) => callR(c('')))}
}
func (rv *${RV}) enBp(r, bp int) bool {${recBp}
	${disp('r', 'ntBp', E ? 'func(*engine, int) int32' : 'func(*parserW, int) (spanned, bool)', nc.bp, (r) => (E ? `bp_${r}` : `bpW_${r}`), (c) => callR(c('bp')))}
}
func (rv *${RV}) enShared(i int) bool {${recSh}
	${disp('i', 'ntShared', `func(*${PT}) bool`, nc.shared, (i) => goLib(`sub${i}${E ? '' : 'W'}`), (c) => c(''))}
}
func (rv *${RV}) enTpl(hole int) bool {
	${disp('hole', 'ntTpl', E ? 'func(*engine) int32' : 'func(*parserW) (spanned, bool)', nc.tpl, (h) => (E ? `matchTemplate_${h}` : `matchTemplateW_${h}`), (c) => callR(c('')))}
}
${tplCookedUsed(ir) ? `func (rv *${RV}) enTplCk(hole int) bool {
	${disp('hole', 'ntTplCk', E ? 'func(*engine) int32' : 'func(*parserW) (spanned, bool)', nc.tpl.filter(([, h]) => tplCookedHoles(ir).includes(h)), (h) => (E ? `matchTemplateCk_${h}` : `matchTemplateCkW_${h}`), (c) => callR(c('')))}
}
func (rv *${RV}) enTplEsc() int {
	if rv.p.pos >= len(rv.p.toks) { return -1 }
	t := &rv.p.toks[rv.p.pos]
	lead := ${tlen(ir.tpl!.open)}
	if t.Kid == ${kidOf(ids, '$templateMiddle')} || t.Kid == ${kidOf(ids, '$templateTail')} { lead = ${tlen(ir.tpl!.interpClose)} }
	return tplEsc(rv.p.src, int(t.Off) + lead)
}
` : ''}${nc.pick.length ? `func (rv *${RV}) enPick(r int) int {
	switch r {
${nc.pick.map(([k, r]) => `\tcase ${k}: return rv.p.pick${r}()`).join('\n')}
	}
	return -2
}
func (rv *${RV}) enPickOut() { rv.p.pkDepth-- }
` : ''}func (rv *${RV}) enSh() int { return len(rv.p.scratch) }
${E ? `${iterBody === '' ? '' : `func (rv *recovE) enIterSite() bool { p := rv.p; return p.site(func() bool { ${iterBody} }, ${ENTRY_GID}, false) }
`}func (rv *recovE) enRun(r, set, lim int) {
	p := rv.p
	if !p.rec || p.ob == nil || ${hasRebind(ir) ? 'p.rb != 0 || ' : ''}p.pos >= len(p.toks) { return }
	rid := 0
	switch r {${recRid.map(([k, rid]) => `\n\tcase ${k}: rid = ${rid}`).join('')}
	}
	if rid == 0 { return }
	key := rid${SITE_WORD ? ` | int(p.ctx) << ${SITE_WORD_SHIFT}` : ''}
	if q := p.siteSeek(len(p.oh), p.pos, key, p.rPrefix, p.rSuf, p.rHint); q >= 0 { p.siteAdopt(q, key, true, lim, set) }
}
` : ''}func (rv *${RV}) enDrop(c, d int) { rv.p.scratch = append(rv.p.scratch[:c], rv.p.scratch[d:]...) }
func (rv *${RV}) enMo(i int) int { return rv.mo[i] }
func (rv *${RV}) enMoSet(i, v int) { if i == len(rv.mo) { rv.mo = append(rv.mo, v) } else { rv.mo[i] = v } }
func (rv *${RV}) enMoLen() int { return len(rv.mo) }
func (rv *${RV}) enMoCut(n int) { rv.mo = rv.mo[:n] }
func (rv *${RV}) enMoFree() { rv.mo = nil }
${verify ? `func (rv *${RV}) enMoBad() { panic("recovery: a kept outcome of the rule memo differs from its rule interpreted again") }\nfunc (rv *${RV}) enMoKind(i, k int) {}\nfunc (rv *${RV}) enMoHit(i int) {}\n` : ''}func (rv *${RV}) enFin(r, sb, off, tok int) {
	n := rv.p.${E ? 'finish(uint16(r), sb, tok)' : 'finishW(uint16(r), sb, off, tok)'}
	${E ? `rv.p.scratch = append(rv.p.scratch, n)
	if nd := &rv.p.nodes[n]; nd.KidCount == 0 { nd.KidStart = uint32(off) }
	first, _ := cstKidOffEnd(rv.p.nodes, rv.p.kids, rv.p.toks, n)
	rv.finOff = int(first)` : `if n.present { rv.p.scratch = append(rv.p.scratch, n.h) }
	rv.finOff = int(n.off)`}
}
func (rv *${RV}) enOpLid() int {
	p := rv.p
	t := p.peek()
${opRead}
	rv.opN, rv.opEnd = n, end
	return int(lid)
}
${E ? `// (a leaf is its token index and type: its end is the token's, or the compound operator's: leafEnd)
func (rv *recovE) enLeafOpN() { p := rv.p; p.${goLib('pushLeaf')}(${ttIdOf(ar, '$operator')}, uint32(p.pos)); p.pos += rv.opN }
func (rv *recovE) enLeafOp() { p := rv.p; p.${goLib('pushLeaf')}(${ttIdOf(ar, '$operator')}, uint32(p.pos)); p.pos++ }
func (rv *recovE) enLeafKid() { p := rv.p; p.${goLib('pushLeaf')}(uint8(p.toks[p.pos].Kid), uint32(p.pos)); p.pos++ }` : `func (rv *recov) enLeafOpN() { p := rv.p; t := &p.toks[p.pos]; p.${goLib('pushLeafW')}(${ttIdOf(ar, '$operator')}, uint32(p.pos), t.Off, rv.opEnd); p.pos += rv.opN }
func (rv *recov) enLeafOp() { p := rv.p; t := &p.toks[p.pos]; p.${goLib('pushLeafW')}(${ttIdOf(ar, '$operator')}, uint32(p.pos), t.Off, t.End); p.pos++ }
func (rv *recov) enLeafKid() { p := rv.p; t := &p.toks[p.pos]; p.${goLib('pushLeafW')}(uint16(t.Kid), uint32(p.pos), t.Off, t.End); p.pos++ }`}
${ir.elements ? `func (rv *${RV}) enPeekLines() bool { t := &rv.p.toks[rv.p.pos]; return strings.IndexByte(rv.p.src[t.Off:t.End], '\\n') >= 0 }\n` : ''}func (rv *${RV}) enHeadLid(sb int) int {
	if sb >= len(rv.p.scratch) { return 0 }
	return int(lidOf(${E ? `rv.p.${goLib('headLeafText')}(rv.p.scratch[sb])` : `rv.p.${goLib('headLeafTextW')}(spanned{h: rv.p.scratch[sb], present: true})`}))
}
${ir.container ? `func (rv *${RV}) enMk(op int) bool {
\tswitch op {
${mkOpsOf(ir.container).map((o) => { const f = `mk${o[0]!.toUpperCase()}${o.slice(1)}`; return `\tcase ${MK_OPS.indexOf(o)}:\n\t\treturn rv.p.${goLibAs(`${f}@${PT}`, f)}()\n`; }).join('')}\t}
\treturn false
}
${ir.container.back ? '' : `func (rv *${RV}) enMkIs(a, b int) bool { o, t := &rv.p.toks[a], &rv.p.toks[b]; return ${shared.markupFn('same')}(rv.p.src, int(o.Off), int(o.End), int(t.Off), int(t.End)) }
`}` : ''}${hasRebind(ir) ? `// The re-bind's capped operand, interpreted (rebind-family.ts).
${ir.slash ? `func (rv *${RV}) riRbCapped(led, i, d int) bool { full, c, r := rv.p.capOpen(i); ok := rv.riRbStep(led, 1, d); rv.p.capClose(full, c, r); return ok }` : `func (rv *${RV}) riRbCapped(led, i, d int) bool { full := rv.p.toks; rv.p.hide(i); rv.p.toks = full[:i]; ok := rv.riRbStep(led, 1, d); rv.p.show(); rv.p.toks = full; return ok }`}
` : ''}${E ? `
// recoverE is a total document's recovering parse of p's tokens, in the arena of its strict run (the table
// restarted, rec and rcv on: the caller's): its root, its repairs (totalErrs) and its diagnostics (the lexer's, lexd, among them).
func (p *engine) recoverE(src string, lexd []Diagnostic) (int32, []int, []Diagnostic) {${ir.slash ? `
	// (as recoverFrom: the strict run's demands relexed its list; the recovering parse begins at the total lex's again)
	if p.lgAny { t, _ := lexInto(src, nil, ${lexReadsGoal(ir) ? 'p.lexIn()' : '&lexStacks{}'}, true); p.setToks(t); p.toksNew()${hasFailMemo(ir) ? '; p.cfmOpen()' : ''} }
	p.lgOpen(src); p.tot, p.kg = true, 0` : ''}
	p.pos = 0
	p.scratch = p.scratch[:0]
	p.lookReset()${tplCookedUsed(ir) ? '\n\tp.tfEnd, p.tq = 0, 0' : ''}
	p.capped, p.form, p.tail, p.ctx = false, 0, false, ${G(`p.gw & ${ir.goalCtx}`, '0')}
	rv := newRecovE(p)
	rv.mo = p.mo[:0]
	${endsLoops(ir) ? 'rv.p.repairs = true; rv.riTotal(); rv.p.repairs = false' : 'rv.riTotal()'}
	p.mo = rv.mo
	if len(p.scratch) != 1 { panic(errNoRoot) }${ir.slash ? `
	p.kpEnd(); p.lg = p.lg[:0]
	p.lim = tooMany(p.toks)
	if p.lgAny { lexd = lexDiagnostics(src, p.toks, lexFlags(src, p.toks)) }` : ''}
	rep := rv.rm[${RM_DIAGS}:]
	return p.scratch[0], rep, totalErrs(src, p.toks, rep, lexd)
}
// validate, any table of a total document (a recovered tree's too): the rows in pre-order, a top row not before
// the end of the one before it, a row's sub-rows (the rows after it) inside it, a row's node in the tree with the
// row's span and tokens, and a node under one row only unless the
// other row is open around it.
func (p *engine) assertRows(st *siteDoc, root int32) {
	tb, th := rowsAbs(st.tb, len(st.th), st.n), st.th
	in := make([]bool, len(p.nodes))
	stack := []int32{root}
	for len(stack) > 0 {
		x := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		in[x] = true
		nd := &p.nodes[x]
		for i := uint32(0); i < nd.KidCount; i++ { if c := p.kids[nd.KidStart+i]; c >= 0 { stack = append(stack, c) } }
	}
	seen := map[int32]int{}
	open := []int{}
	prevEnd := int32(0)
	for i := range th {
		t := tb[i*${SITE_W} : i*${SITE_W}+${SITE_W}]
		kind, size := t[5]&3, int(t[3])
		for len(open) > 0 && i >= open[len(open)-1]+int(tb[open[len(open)-1]*${SITE_W}+3]) { open = open[:len(open)-1] }
		if t[0] >= t[1] || t[2] < t[1] { panic("tokens row " + fmt.Sprint(i)) }
		if size < 1 || i+size > len(th) || (kind != 1 && size != 1) { panic("size row " + fmt.Sprint(i)) }
		if kind == 1 {
			h := th[i]
			if h < 0 || int(h) >= len(in) || !in[h] { panic("row " + fmt.Sprint(i) + ": its node is not in the tree") }
			nd := &p.nodes[h]
			if uint32(t[0]) != nd.TokStart || uint32(t[1]) != nd.TokEnd { panic("span row " + fmt.Sprint(i)) }
			if j, ok := seen[h]; ok {
				around := false
				for _, q := range open { if q == j { around = true } }
				if !around { panic("row " + fmt.Sprint(i) + ": its node has a row already, not around it") }
			}
			seen[h] = i
		}
		if len(open) > 0 {
			q := open[len(open)-1]
			u := tb[q*${SITE_W} : q*${SITE_W}+${SITE_W}]
			if t[0] < u[0] || t[1] > u[1] || t[2] > u[2] || i+size > q+int(u[3]) { panic("sub-row " + fmt.Sprint(i) + " outside row " + fmt.Sprint(q)) }
		} else {
			if t[0] < prevEnd { panic("top row " + fmt.Sprint(i) + " before the end of the one before it") }
			prevEnd = t[1]
		}
		open = append(open, i)
	}
}
// diagEq / diagsEq: two diagnostics (lists) equal, related locations by value (validate: TotalAlign.TreeEq).
func diagEq(a, b *Diagnostic) bool {
	if a == nil || b == nil { return a == b }
	if a.Offset != b.Offset || a.End != b.End || a.Message != b.Message || (a.Related == nil) != (b.Related == nil) { return false }
	return a.Related == nil || *a.Related == *b.Related
}
func diagsEq(a, b []Diagnostic) bool {
	if len(a) != len(b) { return false }
	for i := range a { if !diagEq(&a[i], &b[i]) { return false } }
	return true
}
` : `
// ParseInterpreted is the strict interpreter of the parse plan (the recovery family) from the entry
// rule, depth rule levels interpreted and the native functions below: ParseWith's root and verdict
// on every input. steps: the interpreted steps it took. The native parse runs first (runW: the
// setup and the lex); the interpreter then parses again from the first token.
func ParseInterpreted(src string, b Builder, depth int) (h int32, ok bool, steps int) {
	p, _, _, err := runW(src, b, false${G(', 0')}${EN(', 0')})
	${ir.slash ? '_ = err // (with slash forms the tokens before a lex error are parsed: below)' : 'if err != nil { return 0, false, 0 }'}
	b.Restore(0, 0)${ir.slash ? `
	// (with slash forms: on the tokens before a lex error, the log empty, as runW parses: the trail's hooks in its steps)
	var le *lexErr
	if err != nil || p.lgAny { var t []Tok; t, le = lexInto(src, nil, ${lexReadsGoal(ir) ? 'p.lexIn()' : '&lexStacks{}'}); p.setToks(t); p.toksNew() }
	p.lgOpen(src); p.lxBad, p.lxK = le != nil, le` : ''}
	p.pos = 0
	p.scratch = p.scratch[:0]
	p.lookReset()
	p.capped, p.form, p.tail, p.ctx = false, 0, false, ${G(`p.gw & ${ir.goalCtx}`, '0')}${hasFailMemo(ir) ? '\n\tp.cfmOpen() // (a new epoch: the native parse before kept its own failures)' : ''}
	rv := newRecov(p)
	ok = rv.riRule(${ruleIdOf(ar, ir.entry)}, depth) && p.pos == len(p.toks)
${ir.slash ? '\tif !p.lexEnd() { ok = false }\n' : ''}	var fr int32
	present := len(p.scratch) == 1
	if present { fr = p.scratch[0] }
	p.toks, p.te, p.src, p.b = nil, nil, "", nil
	if !ok { return 0, false, rv.steps }
	if !present { panic(errNoRoot) }
	return fr, true, rv.steps
}
`}`;
  return out + decls.join('');
}

function recoveryRegionGo(ir: ParserIR, shared: SharedAlgorithms, verify: boolean): string {
  return `
// ---- recovery: the emit option { recovery: true }; generated from src/ir/recovery-family.ts (shared by the TS / Go / Rust targets) ----
type diag struct{ Kind, Off, End, RelOff, RelEnd, Arg${hasTagRepairs(ir) ? ', TxtOff, TxtEnd' : ''} int }
// The recovery interpreter's best longest-match candidate so far (recovery-family.ts BEST).
type bestCand struct{ Pos, Off, Won, Form, H0, Hb, T0 int; Tail, Capped bool }
// The words of a repair's message: a literal's text (by lid), a token kind's name, a rule's name.
// (the lexer's literal table _lids)
func litText(x int) string { return _lids[x] }
func kindText(x int) string { return kindStr[x] }
func ruleText(x int) string { return RULE_NAMES[x] }
${shared.recoveryFamily(ir, undefined, verify)}
${shared.lexDiags(ir)}
// ---- the total relex (the total document's): generated from src/ir/relex-family.ts ----
${shared.relexTotal(ir, STAY_GO, PART_GO)}
${hasMend(ir) ? `${shared.mendFamily(ir)}
// mendedOf is the mending lex of a text the strict parse rejected (toks: its total lex), nil where it closes nothing.
func mendedOf(src string, toks []Tok${lexReadsGoal(ir) ? ', gw int' : ''}) *mended {
	if mendAsk(src, toks) { if t, did${ir.slash ? ', went' : ''} := mendToks(src${lexReadsGoal(ir) ? ', gw' : ''}${ir.slash ? ', nil, true, nil' : ''}); did { return &mended{t${ir.slash ? ', went' : ''}} } }
	return nil
}
type mended struct { toks []Tok${ir.slash ? '; went []int' : ''} }
` : ''}${recoveryEngineGo(ir, shared, verify)}${REC_ROWS_GO ? `
// ---- the recovering interpreter again, over the direct engine: a total document's recovering parse (REC_ROWS_GO) ----
${shared.recoveryFamily(ir, true, verify, recRowsGo(ir), goLoweringFor('rv', 'recovE'))}
${recoveryEngineGo(ir, shared, verify, true)}` : ''}
// Diagnostic is a span of the source (byte offsets), its message, and a related location or nil.
type Diagnostic struct {
\tOffset, End int
\tMessage     string
\tRelated     *Related
}
// Related is a diagnostic's related location.
type Related struct {
\tOffset, End int
\tMessage     string
}
func diagnosticOf(src string, d diag) Diagnostic {
	out := Diagnostic{Offset: d.Off, End: d.End, Message: diagMessage(src, d)}
	if d.RelOff >= 0 { out.Related = &Related{Offset: d.RelOff, End: d.RelEnd, Message: diagRelated()} }
	return out
}
// lexDiagnostics is the lexer diagnostics of src lexed totally as toks, whose flagged tokens are flags
// (lexFlags): its unterminated tokens and identifiers with an invalid escape (lexDiags).
func lexDiagnostics(src string, toks []Tok, flags []int) []Diagnostic {
	u := lexDiags(src, toks, flags)
	out := []Diagnostic{}
	for i := 0; i+3 < len(u); i += 4 { out = append(out, diagnosticOf(src, diag{Kind: u[i+3], Off: u[i], End: u[i+1], RelOff: -1, RelEnd: -1, Arg: u[i+2]${hasTagRepairs(ir) ? ', TxtOff: -1, TxtEnd: -1' : ''}})) }
	return out
}

// TotalAlign is a total document's alignment after an edit: tokens before and after, tokens
// relexed, top-level entries reused, and (SetValidate) whether the tokens equal a fresh total lex's (StreamEq)
// and, where the recovering parse reuses rows (a grammar with nested sites), whether the tree, diagnostics and
// strict error are a fresh ParseTotal's (TreeEq; nil otherwise).
type TotalAlign struct {
	OldN     int   \`json:"oldN"\`
	NewN     int   \`json:"newN"\`
	Relexed  int   \`json:"relexed"\`
	Reused   int   \`json:"reused"\`
	StreamEq *bool \`json:"streamEq,omitempty"\`
	TreeEq   *bool \`json:"treeEq,omitempty"\`
}
${REC_ROWS_GO && !hasMend(ir) ? '' : `// begin readies the workspace p for toks with b.
func (p *parserW) begin(src string, toks []Tok, b Builder${G(', g Goal')}) {
	*p = parserW{cursor: cursor{${hasBracketCells(ir) ? 'bm: p.bm, bmLog: p.bmLog, ' : ''}${hasFailMemo(ir) ? 'cfmStore: p.cfmStore, ' : ''}bud: ${ir.depth.limit}, deepAt: -1${G(', goal: g')}}, src: src, b: b, drops: dropsOf(b), scratch: p.scratch[:0]}; p.setToks(toks)${hasBracketCells(ir) ? `; p.${goLib('bmOpen')}()` : ''}${hasFailMemo(ir) ? '; p.cfmOpen()' : ''}${G('; p.enterGoal()')}
	recordToks(b, p.toks)${ir.slash ? `
	p.lgOpen(src); p.tot, p.kg = true, 0 // (total tokens: a demand lexes totally again, as runW's of a soft text)` : ''}
}
`}${REC_ROWS_GO ? '' : `// runToks: the entry rule over toks with b, in the workspace p: runW's parse after its lex (the
// recovery region follows the default module unchanged, so runW cannot call it).
func (p *parserW) runToks(src string, toks []Tok, b Builder${G(', g Goal')}) (spanned, bool) {
	p.begin(src, toks, b${G(', g')})
	fr, ok := p.parse${ir.entry}W()
	return fr, ok && p.deepAt < 0
}
`}// hasUnknownTok: a token of no kind and no literal, a character no token begins with (a total lex's own token).
// (The total document's validation: its kept flagged tokens (lexFlags) say the same.)
func hasUnknownTok(toks []Tok) bool {
	for i := range toks { if toks[i].Kid == 0 && toks[i].Lid == 0 { return true } }
	return false
}
// TotalDoc is an incremental document of any text, lexed totally (total parsing's lex) and parsed
// totally (ParseTotal). Created from or edited into any text, its tokens and lexer diagnostics are
// a fresh total lex's${ir.slash ? ' (with each slash in the form its tree reads it in)' : ''}, and its tree (Tree, CstJSON), diagnostics (Errors) and strict error (Strict)
// are ParseTotal's of its text. An edit relexes a window (relex-family.ts, its total relex) and
// parses the document's own tokens: where the text before and after the edit parses strictly, as
// Doc does (its engine, its reuse of the top-level entries the edit cannot affect); otherwise
// totally. A total lex stops only at an invalid escape in a template: the document then holds no
// tokens and no tree, that error (LexError), and the next edit relexes the whole text.
type TotalDoc struct {
	// as Doc's: the total lex's tokens (tk) and the lexer state after each (toks)
	text string; toks []alignMeta; tk []Tok;${shared.relexTakes(ir) ? ' look []int;' : ''}
	// the flagged tokens (lexFlags: an unknown character, or a token with a lexer diagnostic), kept by the relex
	flags []int
	lexErr *SyntaxError; hard *lexErr; align *TotalAlign; validate bool
	// the tree: the strict parse's in e (root >= 0; no diagnostic, so the next edit may reuse it, as
	// Doc's), or else the total parse's in rb (rroot, when rtree)${REC_ROWS_GO ? `; a text that lexes is recovered in e
	// too (st.rec: its table is the recovered tree's, which the next edit adopts from)` : ''}
	e engine; root int32${SITES ? '; st siteDoc' : ''}
	rb CstBuilder; rroot int32; rtree bool${SITES ? `
	// whether the reclaim rule's kept counts equalled the walk's at the last edit that moved them (validate)
	liveOk bool` : ''}
	errs []Diagnostic; strict *Diagnostic
	// soft: the total lex found an error it continued past; its strict error (strictOfW) is computed when asked${ir.slash ? `; so is
	// that of a text whose strict run demanded a slash form` : ''}${/* (its rows' extents are indices of a token list that is gone) */ ''}
	soft bool; softStrict *Diagnostic${PART_GO ? "\n\tsoftMore bool // softStrict is the parse's: the strict lex was not read to its end" : ""}${STAY_GO ? `
	// stay: the tree is a broken text's, and an edit may keep it whole (none of its parses demanded a slash form): its repairs, its
	// lexer diagnostics (lexDiags), and where the strict parse stopped (not soft)
	stay bool; rep, lx []int; no diag
	// (the nodes without a child, which alone hold a place in the text: found at the first edit the tree is kept over)
	found bool; voids []int32` : ''}${judgesGo(ir, shared) ? `
	// parse()'s tree and tokens where it accepts a text the total lex cut a raw body of (whole -1: none), its nodes behind the total
	// parse's (wn, wk of them), which the next edit goes on from
	whole int32; wholeToks []Tok; wn, wk int` : ''}
}
func NewTotalDoc(src string) *TotalDoc {${G(` return NewTotalDocGoal(src, 0) }
// NewTotalDocGoal is NewTotalDoc whose every parse, edits included, begins in goal g.
func NewTotalDocGoal(src string, g Goal) *TotalDoc {`)}
	d := &TotalDoc{text: src, root: -1}${G('; d.e.goal = g')}${ir.slash && SITES ? `
	d.e.st = &d.e.siteTab // (the table a demand drops: lgPush)` : ''}
	var err *lexErr
	d.toks, d.tk, err${slResGo(ir, 'd.e.sl')} = scanMetaToksTotal(src${gwGo(ir, 'd.e.goal')})
	if err != nil { d.toks, d.tk = nil, nil; d.hard = err; d.lexErr = lexError(src, err) }
	d.flags = ${shared.flagsFn(ir) ? `${shared.flagsFn(ir)}(src, d.toks, d.tk, nil, -1, -1, len(d.tk))` : 'lexFlags(src, d.tk)'}
	d.reparse("", 0, 0, 0, false)${judgesGo(ir, shared) ? '\n\td.judge()' : ''}
	return d
}
func (d *TotalDoc) SetValidate(v bool) { d.validate = v }
func (d *TotalDoc) Text() string { return d.text }
func (d *TotalDoc) Align() *TotalAlign { return d.align }
// LexError is the error the total lex of the current text stops at (nil when there is none).
func (d *TotalDoc) LexError() *SyntaxError { return d.lexErr }
// Tokens is the document's tokens: a fresh slice the caller owns.
func (d *TotalDoc) Tokens() []Token {
	toks := ${ir.slash || hasMend(ir) || shared.hasCut(ir) ? 'd.treeToks()' : 'd.tk'}
	out := make([]Token, len(toks))
	for i := range toks {
		t := &toks[i]
		out[i] = Token{Kind: tokKind(t), Text: tokText(d.text, t), Off: int(t.Off), End: int(t.End), Nl: t.Nl, Kid: t.Kid, Lid: t.Lid${ir.indent ? ', Fl: t.Fl' : ''}}
	}
	return out
}
${ir.slash || hasMend(ir) || shared.hasCut(ir) ? `// treeToks is the list the tree's leaves are of: where ${ir.slash || hasMend(ir) ? `its parse demanded a slash form${hasMend(ir) ? ' or read the mending lex' : ''}` : 'parse() accepted a text whose raw body the total lex cut'} not d.tk, the list an edit relexes.
func (d *TotalDoc) treeToks() []Tok { if b, _, ok := d.Tree(); ok { return b.Toks }; return d.tk }
func (d *TotalDoc) LexDiagnostics() []Diagnostic {
	t := d.treeToks()
	if len(t) > 0 && len(d.tk) > 0 && &t[0] == &d.tk[0] { return lexDiagnostics(d.text, t, d.flags) }
	return lexDiagnostics(d.text, t, lexFlags(d.text, t))
}` : `func (d *TotalDoc) LexDiagnostics() []Diagnostic { return lexDiagnostics(d.text, d.tk, d.flags) }`}
// Tree is the document's tree: a CstBuilder view of the arena that holds it, and its root (ok=false: none).
// The view is for reading: a parse would write into the document's arena, so it is refused one (Workspace.held).
func (d *TotalDoc) Tree() (*CstBuilder, int32, bool) {${judgesGo(ir, shared) ? '\n\tif d.whole >= 0 { return heldView(d.e.nodes, d.e.kids, d.wholeToks), d.whole, true }' : ''}
	if d.root >= 0 { return heldView(d.e.nodes, d.e.kids, d.e.toks), d.root, true }${REC_ROWS_GO ? `
	// (a recovered tree of a text that lexes is in the strict run's arena: its table is the document's)
	if d.st.rec { return heldView(d.e.nodes, d.e.kids, d.e.toks), d.rroot, true }` : ''}
	return heldView(d.rb.Nodes, d.rb.Kids, d.rb.Toks), d.rroot, d.rtree
}
func heldView(nodes []Node, kids []int32, toks []Tok) *CstBuilder { return &CstBuilder{Nodes: nodes, Kids: kids, Toks: toks, ws: Workspace{held: true}} }
// CstJSON renders the document's tree ("" when it has none).
func (d *TotalDoc) CstJSON() string {
	b, h, ok := d.Tree()
	if !ok { return "" }
	return CstJSONWith(b, h)
}
// Errors is ParseTotal's diagnostics of the text: the lexer's and the repairs', in offset order.
func (d *TotalDoc) Errors() []Diagnostic { ${judgesGo(ir, shared) ? 'if d.whole >= 0 { return nil }; ' : ''}return d.errs }
// Strict is ParseTotal's strict error of the text (nil for a text that parses strictly).
func (d *TotalDoc) Strict() *Diagnostic {
	if ${ir.slash ? 'd.strict != nil || len(d.errs) == 0 || d.hard != nil' : judgesGo(ir, shared) ? '!d.soft || d.whole >= 0' : shared.hasCut(ir) ? '!d.soft || len(d.errs) == 0' : '!d.soft'} { return d.strict }
	if d.softStrict == nil { d.softStrict = strictOfW(d.text, &CstBuilder{}${G(', d.e.goal')}) }${PART_GO ? `
	if d.softMore {
		// (the strict lex did not end: a lexer error after what the parse read is parse()'s error)
		k := len(d.toks)
		if len(d.flags) > 0 { k = int(d.flags[0]) }
		if _, _, _, e := relexStrict(d.text, d.toks, d.tk, k, len(d.text)+1${gwGo(ir, 'd.e.goal')}); e != nil { d.softStrict = lexDiag(d.text, e) }
		d.softMore = false
	}` : ''}
	return d.softStrict
}
func (d *TotalDoc) Edit(edits []Edit) {${judgesGo(ir, shared) ? '\n\tif d.whole >= 0 { d.e.nodes, d.e.kids, d.whole, d.wholeToks = d.e.nodes[:d.wn], d.e.kids[:d.wk], -1, nil }' : ''}
	oldText, oldN := d.text, len(d.toks)
	text, toks, tk, ${shared.relexTakes(ir) ? 'look, ' : ''}flags, relexed, prefix, suffix, alignOk, err${STAY_GO ? ', held' : ''} := ${shared.relexEditsTotal(ir, { ...(STAY_GO ? { stay: 'd.stay && len(edits) == 1' } : {}), text: 'oldText', toks: 'd.toks', tkRead: 'd.tk', tk: 'd.tk', look: 'd.look', flags: 'd.flags', edits: 'edits', check: 'd.validate', goal: 'int(goalWords[d.e.goal])' })}
	// a malformed edit panics (checkEdits) before the document changes; the relex changes the lists in place
	if err != nil { text = applyEdits(oldText, edits) }
	d.text, d.toks, d.tk, d.flags, d.lexErr, d.hard = text, toks, tk, flags, nil, nil${shared.relexTakes(ir) ? '\n\td.look = look' : ''}
	// the error a total lex stops at: no tokens (the text and tokens the relex returns are unspecified)
	if err != nil { d.toks, d.tk, d.flags = nil, nil, nil;${shared.relexTakes(ir) ? ' d.look = nil;' : ''} relexed = 0; d.hard = err; d.lexErr = lexError(d.text, err) }
${STAY_GO ? `	reused := -1
	if len(held) > 0 { reused = d.move(held[0], held[1], len(d.text)-len(oldText), prefix, suffix) }
	if reused < 0 { reused = d.reparse(oldText, oldN, prefix, suffix, true) }
` : `	reused := d.reparse(oldText, oldN, prefix, suffix, true)
`}${judgesGo(ir, shared) ? '\td.judge()\n' : ''}	al := &TotalAlign{OldN: oldN, NewN: len(d.toks), Relexed: relexed, Reused: reused}
	if d.validate {
		var v bool
		// (alignOk also holds the kept flagged tokens' check against a fresh count; soft against the walks over every token)
		if err != nil { _, _, e${slResGo(ir)} := scanMetaToksTotal(d.text${gwGo(ir, 'd.e.goal')}); v = e != nil } else { v = alignOk && checkStreamEqTotal(d.text, d.toks, d.tk${gwGo(ir, 'd.e.goal')}) && d.soft == (hasUnknownTok(d.tk) || len(lexDiagnostics(d.text, d.tk, lexFlags(d.text, d.tk))) > 0${shared.flagsFn(ir) ? ` || len(d.flags) > 0` : ''}) }
		// (StreamEq also holds the alignment's check${SITES ? " and the check of the reclaim rule's kept counts against the walk's" : ''})
		${SITES ? 'v = v && d.liveOk\n\t\t' : ''}al.StreamEq = &v${REC_ROWS_GO ? `
		// (the tree an edit reused rows for against a fresh ParseTotal's: tree, diagnostics, and the strict error of a
		// text that is not soft: a soft text's is computed when asked, from the text alone)
		if d.hard == nil {
			fb := &CstBuilder{}
			fh, fok, ferrs, fstrict := ${G('ParseTotalGoal(d.text, fb, d.e.goal)', 'ParseTotal(d.text, fb)')}
			t := fok && CstJSONWith(fb, fh) == d.CstJSON() && diagsEq(ferrs, ${judgesGo(ir, shared) ? 'd.Errors()' : 'd.errs'}) && (d.soft || diagEq(fstrict, ${ir.slash ? 'd.Strict()' : 'd.strict'}))
			al.TreeEq = &t
		}` : ''}
	}
	d.align = al
}
${PART_GO ? `${!ir.slash ? `// strictOfDoc is parse()'s error of the document's text; nil: it accepts (whole). The tokens and rows (adopt) before the first flagged one, k, are
// parse()'s too; the strict lexer goes on from there only as far as the parse examines (relexStrict).
` : `// strictOfDoc is parse()'s error of the document's text, of which its total lex found an error; nil: ask over the whole text (the parse
// demanded a slash form${shared.hasCut(ir) ? ', or accepts' : ''}). Before the first token with an error (k) the total lex's tokens are the strict one's: the strict lexer goes on
// from there only as far as the parse examines (relexStrict), and the parse adopts the document's rows before k (adopt), none after the edit.
`}func (d *TotalDoc) strictOfDoc(adopt bool, prefix, sufStart, tokDelta, byteDelta int) *Diagnostic {
	p, k := &d.e, len(d.tk)
	if len(d.flags) > 0 { k = int(d.flags[0]) }
	for n := 64; ; n *= 4 {
		w, at, all, se := relexStrict(d.text, d.toks, d.tk, k, n${gwGo(ir, 'd.e.goal')})
		toks := append(append(make([]Tok, 0, int(at)+len(w)), d.tk[:at]...), w...)
		p.siteBegin(&d.st, adopt, prefix, sufStart, tokDelta, byteDelta, len(d.tk), len(d.text))
		// (toks may stop before k: a row past them must not be adopted, the parse would stand still at their end)
		if adopt { p.rPrefix, p.rSuf = min(p.rPrefix, k, len(toks)), 1<<30 }
		nb, kb, base := len(p.nodes), len(p.kids), p.arenaBaseline
${ir.slash ? '		p.lxBad = false\n' : ''}		root, far := p.parse(d.text, toks), p.lookEnd()
		var s *Diagnostic
		if se != nil { s = lexDiag(d.text, se) } else { s = rejected(d.text, &p.cursor, p.eok) }
${judgesGo(ir, shared) ? `		p.toks, p.arenaBaseline = d.tk, base
		if root >= 0 && se == nil && (all || far < len(toks)) { p.siteHold(&d.st); d.whole, d.wholeToks, d.wn, d.wk = root, toks, nb, kb; return nil }
		p.nodes, p.kids = p.nodes[:nb], p.kids[:kb]
` : `		if adopt { p.nodes, p.kids, p.arenaBaseline = p.nodes[:nb], p.kids[:kb], base } // (a demand ended the adoption: parse took the arena for its own)
`}		p.siteHold(&d.st) // (adopted before k alone: no node was moved)
${ir.slash ? '		if p.lgAny { return nil }\n' : ''}		if !all && far >= len(toks) { continue }
${judgesGo(ir, shared) ? '' : `		if root >= 0 && se == nil { ${shared.hasCut(ir) ? 'return nil' : 'panic("parseTotal: a total lex found an error in a text the strict parse accepts")'} }
`}		d.softMore = !all
		return s
	}
}
` : ''}${judgesGo(ir, shared) ? `// judge: parse()'s verdict of a text whose first token a strict lex does not know is a cut raw body, after the total parse, whose rows before
// that token the strict parse adopts: made again at each edit.
func (d *TotalDoc) judge() {
	d.whole = -1
	if d.hard != nil || len(d.flags) == 0 || ${shared.cutTest(ir)[1] ? '!' : ''}${shared.cutTest(ir)[0]}(d.text, d.tk, d.flags[0]) { return }
	n := len(d.tk)
	d.softStrict = d.strictOfDoc(d.st.ok, n, n, 0, 0)
}
` : ''}${STAY_GO ? `// move: the edit left the tokens as the parse reads them (relexHeld: every token's end at or before a stays, the others move by delta):
// the tree stays (a node names its tokens, one without a child its place), its rows too, its diagnostics move; -1: the lexer's errors are others, the mending lex is wanted, or the text parses.
func (d *TotalDoc) move(a, b, delta, prefix, suffix int) int {
	at := func(p int) int { if p >= b { return p + delta }; return p }
	lx := lexDiags(d.text, d.tk, d.flags)
	if len(lx) != len(d.lx) { return -1 }
	for i := 0; i+3 < len(lx); i += 4 { if lx[i] != at(d.lx[i]) || lx[i+2] != d.lx[i+2] || lx[i+3] != d.lx[i+3] { return -1 } }
${hasMend(ir) ? '	if len(d.rep) > 0 && mendAsk(d.text, d.tk) { return -1 }   // (a text that parses was not asked)\n' : ''}	d.softStrict = nil
${ir.slash ? `	if d.soft {
		if d.softStrict = d.strictOfDoc(true, prefix, len(d.tk)-suffix, 0, delta); d.softStrict == nil { return -1 }
	}
` : ''}	p := &d.e
	p.toks = d.tk
	if delta != 0 {
		d.st.ln = len(d.text)
		if !d.found {
			d.found, d.voids = true, d.voids[:0]
			for i := range p.nodes { if p.nodes[i].KidCount == 0 { d.voids = append(d.voids, int32(i)) } }
		}
		for _, i := range d.voids { nd := &p.nodes[i]; nd.KidStart = uint32(at(int(nd.KidStart))) }
	}
	for i := 0; i+2 < len(d.rep); i += 3 {
		if !(${repairAtToken('d.rep[i]', 'd.rep[i+2]')}) { d.rep[i+1] = at(d.rep[i+1]) }
	}
	d.errs = totalErrs(d.text, d.tk, d.rep, lexDiagnostics(d.text, d.tk, d.flags))
	if !d.soft {
		no := &d.no
		no.Off, no.End = at(no.Off), at(no.End)
		if no.RelOff >= 0 { no.RelOff, no.RelEnd = at(no.RelOff), at(no.RelEnd) }
		sd := diagnosticOf(d.text, *no)
		d.strict = &sd
	}
	d.lx, d.liveOk = lx, true
	if d.validate { p.assertRows(&d.st, d.rroot) }
	return len(d.st.th)
}
` : ''}// reparse parses the document's tokens after the text oldText (oldN tokens, of which prefix at the start
// and suffix at the end are kept) changed into its text (hasOld: an edit): the top-level entries it reused.
${ir.slash ? `func (d *TotalDoc) reparse(oldText string, oldN, prefix, suffix int, hasOld bool) int {
	d.e.lim, d.rb.ws.w.lim = nil, nil
	n := d.reparseRun(oldText, oldN, prefix, suffix, hasOld)
	e := d.e.lim
	if e == nil { e = d.rb.ws.w.lim }
	if e == nil { return n }
	// (the tokens in the forms the parse demanded are too many: ParseTotal's answer. The lists are the text's first lex, for the next edit)
	d.root, d.rtree = -1, false${REC_ROWS_GO ? '\n	d.st.ok, d.st.rec = false, false' : ''}
	d.errs = hardErrs(d.text, e${G(', d.e.goal')})
	d.strict, d.softStrict, d.hard = nil, nil, e
	return 0
}
` : ''}func (d *TotalDoc) ${ir.slash ? 'reparseRun' : 'reparse'}(oldText string, oldN, prefix, suffix int, hasOld bool) int {
${SITES ? `\toldRoot := d.root${REC_ROWS_GO ? `
	// (or the recovered tree, whose table the document keeps: its rows are native parses of their tokens)
	if oldRoot < 0 && d.st.rec { oldRoot = d.rroot }${ir.slash ? `
	// (a demand left the document no table: a parse afresh, over the old tree's arena)
	if !d.st.ok { oldRoot = -1 }` : ''}` : ''}\n\td.liveOk = true\n` : ''}	${STAY_GO ? 'd.stay, d.found = false, false\n\t' : ''}d.root, d.rtree, d.errs, d.strict, d.soft, d.softStrict = -1, false, nil, nil, false, nil${PART_GO ? "\n\td.softMore = false" : ""}
	if d.hard != nil {
		// ParseTotal's: no root, and parse()'s error (the strict lex's)${REC_ROWS_GO ? `
		d.st.ok, d.st.rec = false, false` : ''}
		d.errs = hardErrs(d.text, d.hard${ir.slash || lexReadsGoal(ir) ? G(', d.e.goal') : ''})
		return 0
	}
	toks := d.tk${hasMend(ir) && REC_ROWS_GO ? '\n	var mts *mended\n	ask := false // (asked for the mending lex: an edit may make it another)' : ''}
	lexd := lexDiagnostics(d.text, toks, d.flags)
	d.soft = len(d.flags) > 0 || len(lexd) > 0${SITES ? `
	if oldRoot >= 0 && hasOld${REC_ROWS_GO ? '' : ' && !d.soft'} {
		// before every run that appends to the kept arena: compacted when due (the tree and the table kept), or given room
		p := &d.e
		if d.st.ok { p.ob, p.oh = d.st.tb, d.st.th }
${REC_ROWS_GO ? `		// (a broken text's tree is often a small part of the accepted one's before it: compacted at half garbage, so that the text's
		// repair finds room instead of a larger arena)
		` : '\t\t'}if p.shouldReclaim(oldRoot)${REC_ROWS_GO ? ' || d.st.rec && p.liveFor == oldRoot+1 && len(p.nodes) > 2*p.liveN' : ''} { oldRoot = int32(p.arCompact(int(oldRoot))) } else { p.editRoom(oldRoot) }
	}` : ''}${REC_ROWS_GO ? `${ir.slash ? `
	if d.soft {
		// parse()'s verdict first, as ParseTotal's: with slash forms it may accept; the text then keeps parse()'s tree, no strict error
		if d.softStrict = d.strictOfDoc(oldRoot >= 0 && hasOld, prefix, len(toks)-suffix, len(toks)-oldN, len(d.text)-len(oldText)); d.softStrict == nil {
			b := &d.rb
			b.Restore(0, 0)
			b.Toks = make([]Tok, 0, len(toks)+1)
			if h, ok, _ := strictAcceptW(d.text, b${G(', d.e.goal')}); ok { d.st.ok, d.st.rec, d.rroot, d.rtree = false, false, h, true; return 0 }
		}
	}` : ''}` : ''}
	${REC_ROWS_GO ? '{' : 'if !d.soft {'}
		// the strict parse as Doc.Edit runs it: the old tree's entries reused, or a fresh parse
		p := &d.e
${SITES ? `		// reuse sites, as Doc.Edit: the table of the strict tree before the edit adopted from
		if oldRoot >= 0 && hasOld {
			newN := len(d.toks)
			p.siteBegin(&d.st, true, prefix, newN-suffix, newN-oldN, len(d.text)-len(oldText), newN, len(d.text))
		} else { p.siteBegin(&d.st, false, 0, 0, 0, 0, len(toks), len(d.text)) }
		nb := len(p.nodes)${REC_ROWS_GO ? `
		kb, fresh := len(p.kids), !p.held` : ''}
		${hasSlashSkips(ir) ? `p.slOk = !hasOld${REC_ROWS_GO && ir.slash ? ' && !d.soft' : ''}   // (the opening lex records its slash tokens; an edit keeps no list${REC_ROWS_GO && ir.slash ? ", nor does a soft text's strict run" : ''})\n\t\t` : ''}${REC_ROWS_GO && ir.slash ? 'p.softIn = d.soft\n\t\t' : ''}${STAY_GO && ir.elements?.signature ? 'if !hasOld || oldRoot < 0 { p.sigAsk = false }   // (a row adopted may be of a parse that asked)\n\t\t' : ''}d.root = p.parse(d.text, toks)${REC_ROWS_GO ? `
		${ir.slash ? 'p.softIn = false\n\t\t' : ''}if d.root < 0 {
			// The recovering parse records and adopts too, in this engine (its arena holds the old tree an adopted
			// row's node is in): the strict run's nodes are cut back (a parse afresh began at an empty arena) and
			// its table starts again (the strict run's rows are not the tree's).
			${ir.slash ? 'if !p.lgAny && !d.soft { d.strict = rejectedLx(d.text, &p.cursor, p.eok) }' : 'if !d.soft { d.strict = rejected(d.text, &p.cursor, p.eok) }'}${STAY_GO ? '\n\t\t\tif !d.soft { d.no = rejectedAt(&p.cursor, p.eok) }' : ''}${hasMend(ir) ? `
			// (a mended text's tree is of other tokens than the list an edit relexes: it keeps no table, and is made in rb)
			ask = mendAsk(d.text, toks)
			if ask { mts = mendedOf(d.text, toks${gwGo(ir, 'd.e.goal')}) }
		}
		if d.root < 0 && mts == nil {` : ''}
			if fresh { p.nodes, p.kids = p.nodes[:0], p.kids[:0] } else { p.nodes, p.kids = p.nodes[:nb], p.kids[:kb] }
			p.tn, p.rHint, p.rb, p.rcv = 0, 0, 0, true
			${STAY_GO ? 'var rep []int\n\t\t\td.rroot, rep, d.errs = p.recoverE(d.text, lexd)' : 'd.rroot, _, d.errs = p.recoverE(d.text, lexd)'}
			p.rcv = false
			if fresh { p.arenaBaseline = len(p.nodes) }
			d.liveOk = p.liveAfter(oldRoot, d.rroot, nb, d.validate)
			n := p.siteEnd(&d.st, true)
			d.st.rec = true${STAY_GO ? `
			if d.st.ok${hasMend(ir) ? ' && !ask' : ''}${ir.elements?.signature ? ' && !p.sigAsk' : ''} { d.stay, d.rep, d.lx = true, append(d.rep[:0], rep...), lexDiags(d.text, d.tk, d.flags) }` : ''}
			if d.validate { p.assertRows(&d.st, d.rroot) }
			return n
		}` : ''}
		d.liveOk = p.liveAfter(oldRoot, d.root, nb, d.validate)
		${REC_ROWS_GO ? `${hasMend(ir) ? 'if d.root >= 0 {\n\t\t' : ''}${ir.slash ? `if d.soft && p.lgAny { lexd = lexDiagnostics(d.text, p.toks, lexFlags(d.text, p.toks)) }
		` : ''}n := p.siteEnd(&d.st, true)
		// (a text with lexer diagnostics only: the tree is held as a recovered one)
		if len(lexd) > 0 { d.rroot, d.root, d.errs, d.st.rec = d.root, -1, lexd, true }${STAY_GO ? `
		if len(lexd) > 0 && d.st.ok${ir.elements?.signature ? ' && !p.sigAsk' : ''} { d.stay, d.rep, d.lx = true, d.rep[:0], lexDiags(d.text, d.tk, d.flags) }` : ''}
		if d.validate { if d.root >= 0 { p.assertRows(&d.st, d.root) } else { p.assertRows(&d.st, d.rroot) } }
		return n${hasMend(ir) ? '\n\t\t}' : ''}` : 'if n := p.siteEnd(&d.st, d.root >= 0); d.root >= 0 { return n }'}` : `		d.root = p.parse(d.text, toks)
		if d.root >= 0 { return 0 }`}
${REC_ROWS_GO ? `${hasMend(ir) ? `		p.siteEnd(&d.st, false)
		d.st.rec = false
	}
	// the recovery over the mended tokens, in rb
	b := &d.rb
	b.Restore(0, 0)
	pw := &b.ws.w
	pw.begin(d.text, toks, b${G(', d.e.goal')})
	d.rroot, d.errs, _ = pw.recoverMend(d.text, b, lexd, toks, mts)
	d.rtree = true
	return 0
` : '\t}\n'}}
` : `		${ir.slash ? 'if !p.lgAny { d.strict = rejectedLx(d.text, &p.cursor, p.eok) }' : 'd.strict = rejected(d.text, &p.cursor, p.eok)'}
	}
	// the recovery, in rb (a soft text's strict run is here: it may accept)
	b := &d.rb
	b.Restore(0, 0)
	pw := &b.ws.w
	if d.soft {${ir.slash || shared.hasCut(ir) ? `
		// parse()'s verdict first, as ParseTotal's (strictAcceptW): a soft text it accepts keeps its tree, no strict error
		b.Toks = make([]Tok, 0, len(toks)+1) // (a run before left it the document's own list, and parse()'s lex writes into it)
		if h, ok, _ := strictAcceptW(d.text, b${G(', d.e.goal')}); ok { d.rroot, d.rtree = h, true; return 0 }
		b.Restore(0, 0)` : ''}
		fr, ok := pw.runToks(d.text, toks, b${G(', d.e.goal')})
		d.rroot, d.errs, _, _ = pw.totalFrom(d.text, b, fr, ok, true, lexd)
	} else {
		pw.begin(d.text, toks, b${G(', d.e.goal')})
		d.rroot, d.errs, _ = pw.${hasMend(ir) ? `recoverMend(d.text, b, lexd, toks, mendedOf(d.text, toks${gwGo(ir, 'd.e.goal')}))` : 'recoverFrom(d.text, b, lexd)'}
	}
	d.rtree = true
	return 0
}
`}
// TotalWork is the work of a parse ParseTotalWork recovered: the steps it interpreted, the attempts
// it made, the most attempts one scope took, the repair-memory records its window scans walked.
type TotalWork struct{ Steps, Attempts, MaxAttempts, Scanned int }

// ParseTotal is ParseWith that also parses a rejected text: an accepted text gives ParseWith's root
// and no errors; a rejected one gives a tree all the same (ok), with its repairs (recovery-family.ts):
// $missing nodes (zero-width, no children) where a literal or token the parse required is absent,
// $error nodes over tokens it skipped, and one diagnostic per repair, in order; and strict, the
// error of the strict parse (where it stopped: the interpreter's primary error, with the farthest
// token it examined as its related location; nil for an accepted text). A repair is placed where
// the fix goes, which can lie before the place the strict parse noticed the error. A text the
// lexer refuses, or one of more tokens than a tree can name, gives ok=false and Parse's error. It does not panic on input.
func ParseTotal(src string, b Builder) (h int32, ok bool, errs []Diagnostic, strict *Diagnostic) {
	h, ok, errs, strict, _ = ${G('parseTotalWork(src, b, 0)', 'ParseTotalWork(src, b)')}
	return
}${G(`
// ParseTotalGoal is ParseTotal of a parse that begins in goal g.
func ParseTotalGoal(src string, b Builder, g Goal) (h int32, ok bool, errs []Diagnostic, strict *Diagnostic) {
	h, ok, errs, strict, _ = parseTotalWork(src, b, g)
	return
}`)}

// rejected is the strict error of src, from the cursor of the run that rejected it (either engine's).
// The examined extent is the furthest of every top-level entry's (lookEnd holds the last one's).
func rejected(src string, p *cursor, entryOk bool) *Diagnostic {
	sd := diagnosticOf(src, rejectedAt(p, entryOk))
	return &sd
}
func rejectedAt(p *cursor, entryOk bool) diag {
	look := p.lookEnd()
	return rejectDiag(p.toks, p.pos, entryOk, look${tplCookedUsed(ir) ? ', p.tfEnd - 1, p.tq' : ''}, p.deepAt${ir.slash ? ', p.conf' : ''})
}
// strictOfW is parse()'s error of a text a total lex found an error in: the strict lex's, or the
// strict parse's over its tokens (a strict parse that accepts would be a total lex that changed a
// valid text's tokens: loud), run in b's workspace.
func strictOfW(src string, b Builder${G(', g Goal')}) *Diagnostic {
	ps, _, okS, se := runW(src, b, false${G(', g')}${EN(', 0')})
	if se != nil {
		end := se.End
		if end < se.Off { end = se.Off }
		return &Diagnostic{Offset: se.Off, End: end, Message: lexError(src, se).Message}
	}
	if okS && ps.pos == len(ps.toks) { panic("parseTotal: a total lex found an error in a text the strict parse accepts") }
	return rejected(src, &ps.cursor, okS)
}
// hardErrs is ParseTotal's diagnostics of a text it gives no root for (e: why): Parse's one error.
func hardErrs(src string, e *lexErr${ir.slash || lexReadsGoal(ir) ? G(', g Goal') : ''}) []Diagnostic {
${ir.slash ? `	// (the lexer's in the forms the parse demands, or where it stopped before that)
	ps, _, okS, se := runW(src, &CstBuilder{}, false${G(', g')}${EN(', 0')})
	if se != nil { e = se } else if !okS || ps.pos != len(ps.toks) { return []Diagnostic{*rejected(src, &ps.cursor, okS)} }
` : `	if _, se := ${lexReadsGoal(ir) ? "lexInto(src, nil, &lexStacks{gw: goalWords[g]})" : 'lexAll(src)'}; se != nil { e = se }
`}	end := e.End
	if end < e.Off { end = e.Off }
	return []Diagnostic{{Offset: e.Off, End: end, Message: lexError(src, e).Message}}
}${ir.slash || shared.hasCut(ir) ? `
// lexDiag is a lexer error as a diagnostic${ir.slash ? "; rejectedLx is rejected, or the text's lex error in the forms the run demanded" : ''}.
func lexDiag(src string, e *lexErr) *Diagnostic {
	end := e.End
	if end < e.Off { end = e.Off }
	return &Diagnostic{Offset: e.Off, End: end, Message: lexError(src, e).Message}
}
${ir.slash ? `func rejectedLx(src string, p *cursor, entryOk bool) *Diagnostic {
	if p.lxE != nil { return lexDiag(src, p.lxE) }
	return rejected(src, p, entryOk)
}
` : ''}${ir.slash ? `// strictAcceptW: with slash forms parse() parses a text whose strict lex fails on the tokens before the error
// (the forms it demands may lex): where that accepts, its root (ParseTotal's, with no errors); else its error, of the same run.
` : `// strictAcceptW: a total lex may cut a raw body (lexElCut) of a text the strict parse accepts (a raw element that needs no end): its root
// then (ParseTotal's, with no errors); else parse()'s error, of the same run.
`}func strictAcceptW(src string, b Builder${G(', g Goal')}) (h int32, ok bool, d *Diagnostic) {
	ps, fr, okS, se := runW(src, b, false${G(', g')}${EN(', 0')})
	if se != nil { return 0, false, lexDiag(src, se) }
	if !okS || ps.pos != len(ps.toks) { return 0, false, rejected(src, &ps.cursor, okS) }
	if !fr.present { panic(errNoRoot) }
	return fr.h, true, nil
}` : ''}
// ParseTotalWork is ParseTotal and the work its recovery took (zero for an accepted text).
func ParseTotalWork(src string, b Builder) (h int32, ok bool, errs []Diagnostic, strict *Diagnostic, w TotalWork) {${G(`
	return parseTotalWork(src, b, 0)
}
func parseTotalWork(src string, b Builder, g Goal) (h int32, ok bool, errs []Diagnostic, strict *Diagnostic, w TotalWork) {`)}
	p, fr, entryOk, err := runW(src, b, true${G(', g')}${EN(', 0')})
${hardLexTest(!!ir.indent, 'err.Kind', '==', true) === null ? '' : `	if err != nil && ${ir.slash ? 'err != p.lxE && (' : ''}${hardLexTest(!!ir.indent, 'err.Kind', '==', true)}${ir.slash ? ')' : ''} {
		// A lexer error a total lex does not continue past: no root, and Parse's error.
		return 0, false, hardErrs(src, err${ir.slash || lexReadsGoal(ir) ? G(', g') : ''}), nil, w
	}
`}	// The lexer's diagnostics (an unterminated token; a character no token begins with is a token
	// the repairs skip): none for a text that lexes.
	var lexd []Diagnostic
	if err != nil {
		// parse()'s error, then the total parse again, in the workspace the strict run took
${ir.slash || shared.hasCut(ir) ? `		h, ok, d := strictAcceptW(src, b${G(', g')})
		if ok { return h, true, nil, nil, w }
		strict = d` : `		strict = strictOfW(src, b${G(', g')})`}
		p, fr, entryOk, _ = runW(src, b, true${G(', g')}${EN(', 0')})
		lexd = lexDiagnostics(src, p.toks, lexFlags(src, p.toks))
	}${ir.slash ? ` else if p.lgAny && !(entryOk && p.pos == len(p.toks)) {
		// The run began with the total lex's tokens and went on, from its first demand, with the strict lex's. For some texts (an element
		// that does not end) the two differ, and what it noted before is an index into the first: its error is a strict run's from the start.
		ps, fs, okS, se := runW(src, b, false${G(', g')}${EN(', 0')})
		if se == nil && okS && ps.pos == len(ps.toks) {
			if !fs.present { panic(errNoRoot) }
			return fs.h, true, nil, nil, w
		}
		if se != nil { strict = lexDiag(src, se) } else { strict = rejected(src, &ps.cursor, okS) }
		ps.lgAny = true // (recoverFrom then lexes totally again)
		h, errs, w = ps.recoverFrom(src, b, nil)
		if ps.lim != nil { return 0, false, hardErrs(src, ps.lim${G(', g')}), nil, w }
		return h, true, errs, strict, w
	}` : ''}
	h, errs, s, w := p.totalFrom(src, b, fr, entryOk, err != nil, lexd)
	if strict == nil { strict = s }
${ir.slash ? `	if p.lim != nil {
		// its tokens, in the forms this parse demanded, are more than a tree can name: no root, and Parse's error
		return 0, false, hardErrs(src, p.lim${G(', g')}), nil, w
	}
` : ''}	return h, true, errs, strict, w
}
// totalFrom is ParseTotal after the strict parse (fr, entryOk) of a total lex's tokens in p: soft,
// whether the lex found an error it continued past (lexd, its diagnostics). The strict error of a
// soft text (strictOfW) is the caller's: it needs a strict lex.
func (p *parserW) totalFrom(src string, b Builder, fr spanned, entryOk, soft bool, lexd []Diagnostic) (h int32, errs []Diagnostic, strict *Diagnostic, w TotalWork) {
	if entryOk && p.pos == len(p.toks) {${ir.slash ? `
		if p.lim = tooMany(p.toks); p.lim != nil { return 0, nil, nil, w }
		if soft && p.lgAny { lexd = lexDiagnostics(src, p.toks, lexFlags(src, p.toks)); recordToks(b, p.toks) }` : ''}
		p.toks, p.te, p.src, p.b = nil, nil, "", nil // the workspace keeps buffers, not the input or the builder
		if !fr.present { panic(errNoRoot) }
		return fr.h, lexd, nil, w
	}
	if !soft { strict = rejected(src, &p.cursor, entryOk) }
	h, errs, w = p.recoverFrom(src, b, lexd)
	return
}
// totalErrs is a recovering parse's diagnostics: its repairs (rep, three ints each: repairDiag's) and the lexer's (lexd), in offset
// order, the lexer's first where both begin at one offset.
func totalErrs(src string, toks []Tok, rep []int, lexd []Diagnostic) (errs []Diagnostic) {
	for i := 0; i+2 < len(rep); i += 3 { errs = append(errs, diagnosticOf(src, repairDiag(toks, rep[i], rep[i+1], rep[i+2]))) }
	for _, d := range lexd {
		k := 0
		for k < len(errs) && errs[k].Offset < d.Offset { k++ }
		errs = append(errs, Diagnostic{})
		copy(errs[k+1:], errs[k:])
		errs[k] = d
	}
	return errs
}
// recoverFrom is the recovering parse of p's tokens (after begin or a strict run).
func (p *parserW) recoverFrom(src string, b Builder, lexd []Diagnostic) (h int32, errs []Diagnostic, w TotalWork) {${hasMend(ir) ? `${ir.slash ? `
	if p.lgAny { t, _ := lexInto(src, nil, ${lexReadsGoal(ir) ? 'p.lexIn()' : '&lexStacks{}'}, true); p.setToks(t); recordToks(b, p.toks); p.toksNew()${hasFailMemo(ir) ? '; p.cfmOpen()' : ''}; p.lgAny = false }` : ''}
	return p.recoverMend(src, b, lexd, p.toks, mendedOf(src, p.toks${gwGo(ir, 'p.goal')}))
}
// recoverMend is recoverFrom of toks, the text's total lex (in p), or of mts, its mending lex, where that is not nil. A rejected text
// whose mended tokens need no repair is parsed again on its own: they say what is wrong.
func (p *parserW) recoverMend(src string, b Builder, lexd []Diagnostic, toks []Tok, mts *mended) (h int32, errs []Diagnostic, w TotalWork) {
	if mts != nil {
		p.begin(src, mts.toks, b${G(', p.goal')})
		${ir.slash ? 'p.md, p.went = true, mts.went\n\t\t' : ''}h, errs, w = p.recoverToks(src, b, lexDiagnostics(src, mts.toks, lexFlags(src, mts.toks)))
		if len(errs) > 0${ir.slash ? ' || p.lim != nil' : ''} { return }
		p.begin(src, toks, b${G(', p.goal')})
	}
	return p.recoverToks(src, b, lexd)
}
func (p *parserW) recoverToks(src string, b Builder, lexd []Diagnostic) (h int32, errs []Diagnostic, w TotalWork) {` : ''}
	b.Restore(0, 0)${ir.slash ? `
	// (the recovering parse demands slash forms as the strict run does, from the total lex's tokens again: the tree's, also where it demands none)${hasMend(ir) ? '' : `
	if p.lgAny { t, _ := lexInto(src, nil, ${lexReadsGoal(ir) ? 'p.lexIn()' : '&lexStacks{}'}, true); p.setToks(t); recordToks(b, p.toks); p.toksNew()${hasFailMemo(ir) ? '; p.cfmOpen()' : ''} }`}
	p.lgOpen(src); p.tot, p.kg = true, 0` : ''}
	p.pos = 0
	p.scratch = p.scratch[:0]
	p.lookReset()
	p.capped, p.form, p.tail, p.ctx = false, 0, false, ${G(`p.gw & ${ir.goalCtx}`, '0')}
	rv := newRecov(p)
	${endsLoops(ir) ? 'rv.p.repairs = true; rv.riTotal(); rv.p.repairs = false' : 'rv.riTotal()'}
	if len(p.scratch) != 1 { panic(errNoRoot) }
	h = p.scratch[0]${ir.slash ? `
	p.kpEnd(); p.lg = p.lg[:0]
	p.lim = tooMany(p.toks)
	if p.lgAny { lexd = lexDiagnostics(src, p.toks, lexFlags(src, p.toks)); recordToks(b, p.toks) }` : ''}
	errs = totalErrs(src, p.toks, rv.rm[${RM_DIAGS}:], lexd)
	w = TotalWork{Steps: rv.steps, Attempts: rv.rm[${RM_ATT}], MaxAttempts: rv.rm[${RM_AMAX}], Scanned: rv.scanned}
	p.toks, p.te, p.src, p.b = nil, nil, "", nil
	return h, errs, w
}
`;
}

// The trivia region (EmitOptions.trivia): the skip tokens of a gap between two tokens, from the
// shared trivia walk (lex-family.ts TRIVIA_FN).
function triviaRegionGo(ir: ParserIR, shared: SharedAlgorithms, recovery = false): string {
  return `
// TriviaKinds names the skip tokens (comments) the lexer reads between tokens; a trivia span's
// kind is an index into it.
var TriviaKinds = []string{${shared.triviaKinds(ir).map((k) => JSON.stringify(k)).join(', ')}}

${shared.lexTrivia(ir, recovery)}
// Trivia is the skip tokens of the gap [a, b) between two consecutive tokens of src (or before
// the first, or after the last), as flat (start, end, kind) triples; offsets are UTF-8 bytes.
func Trivia(src string, a, b int) []int { return lexTrivia(src, a, b) }
`;
}

// The checks region (EmitOptions.checks): Check, the diagnostics of a grammar's static semantics on a finished tree.
// The evaluator is shared (src/ir/check.algo.ts); this prints its tree access over the arena, its map of names and the entry.
function checksRegionGo(ir: ParserIR, shared: SharedAlgorithms, checks: Checks, recovery: boolean): string {
  const plan = shared.checkPlan(checks, ir), { ar } = plan, fam = shared.checkFamily(plan, recovery, !recovery, goLoweringFor('ck', 'checker'));
  const strs = plan.inputs.filter((i) => i.type === 'string');
  for (const i of plan.inputs) if (i.type === 'bool' && Math.floor(plan.root / 2 ** i.shift) % 2) throw new Error(`goTarget: the inherited attribute ${i.name} is true by default: a field of CheckContext left out is false`);
  const lit = ar.ruleNames.length + ar.ttNames.length;
  return `
// ── Checks: ${checks.spec.name} ──
${fam.table}
${strs.map((i) => `// Check${exported(i.name)} is what a CheckContext says of ${i.name}; 0: nothing (${/^\w+$/.test(i.preset!.text) ? i.preset!.text : J(i.preset!.text)}).
type Check${exported(i.name)} uint8
const (
${[...valueNames(i.name, i.values!.map((v) => v.text)).values()].map((name, k) => `\tCheck${exported(i.name)}${name} Check${exported(i.name)} = ${i.values![k]!.id}`).join('\n')}
)
`).join('')}
// CheckContext is what a caller knows of the text the tree is of; the zero value is ${checks.spec.name}'s default.
type CheckContext struct {
${plan.inputs.map((i) => `\t${exported(i.name)} ${i.type === 'bool' ? 'bool' : `Check${exported(i.name)}`}`).join('\n')}
}
// CheckDiagnostic is one thing the grammar's rules cannot say: the check's id, its message and the span it names (UTF-8 bytes).
// RelatedOffset, RelatedEnd: the earlier place that makes this one an error, -1 when there is none.
type CheckDiagnostic struct {
	ID, Message                string
	Offset, End                int
	RelatedOffset, RelatedEnd int
}
var checkMessages = [...][2]string{${plan.messages.map((m) => `{${J(m.id)}, ${J(m.message)}}`).join(', ')}}
// checker is one check's state (its engine fields: check.algo.ts), over a builder's arena.
type checker struct {
	ckSrc string
	nodes []Node
	kids []int32
	toks []Tok
	rows, needs []int32 // per node its row, and its conditions
	names []string
	ids map[string]int
	tabckT []int
	ckBh, ckBa, ckKh, ckVm, ckPc, ckNk, ckLo, ckHi, ckFv, ckAcc, ckCr, ckCc, ckMo, ckMs, ckAt, ckCa, ckCv, ckE0, ckE1 int
	ckSv, ckKs, ckCx, ckSt, ckDg, ckBg, ckBs, ckBl, ckMk, ckBf []int
}
// CheckWorkspace is the memory CheckWith works in, kept by the caller for its next call; the zero value is ready. It stays as
// large as the largest text needed: dropping it gives the memory back. A call reads nothing an earlier one left, one that ended in
// an error or a panic included. One goroutine at a time.
type CheckWorkspace struct{ ck checker }
func checkRows(v []int32, n int) []int32 {
	if cap(v) < n { return make([]int32, n) }
	clear(v[:n])
	return v[:n]
}
func (ck *checker) ckOpen(h int) int { return int(ck.nodes[h].KidCount) }
func (ck *checker) ckKids(h int) int { return int(ck.nodes[h].KidCount) }
func (ck *checker) ckFirst(h int) int { return int(ck.nodes[h].KidStart) }
func (ck *checker) ckKidAt(p int) int { return int(ck.kids[p]) }
func (ck *checker) ckNextEsc(i int) int {
	if e := strings.IndexByte(ck.ckSrc[i:], '\\\\'); e >= 0 { return i + e }
	return len(ck.ckSrc)
}
func (ck *checker) ckKid(h int, i int) int { return int(ck.kids[int(ck.nodes[h].KidStart)+i]) }
func (ck *checker) ckRule(h int) int { return int(ck.nodes[h].RuleId) }
func (ck *checker) ckSym(x int) int {
	if x >= 0 { return int(ck.nodes[x].RuleId) }
	ti, tt := decodeLeaf(int32(x))
	if tt == ${ttIdOf(ar, '$keyword')} || tt == ${ttIdOf(ar, '$punct')} { return ${lit} + int(ck.toks[ti].Lid) }
	return ${ar.ruleNames.length} + int(tt)
}
func (ck *checker) ckOff(x int) int {
	if x >= 0 { off, _ := cstKidOffEnd(ck.nodes, ck.kids, ck.toks, int32(x)); return int(off) }
	ti, _ := decodeLeaf(int32(x))
	return int(ck.toks[ti].Off)
}
func (ck *checker) ckEnd(x int) int {
	if x >= 0 { _, end := cstKidOffEnd(ck.nodes, ck.kids, ck.toks, int32(x)); return int(end) }
	ti, tt := decodeLeaf(int32(x))
	return int(leafEnd(ck.toks, ti, tt))
}
func (ck *checker) ckRow(h int) int { return int(ck.rows[h]) }
func (ck *checker) ckRowSet(h int, r int) { ck.rows[h] = int32(r) }
func (ck *checker) ckNeed(h int) int { return int(ck.needs[h]) }
func (ck *checker) ckNeedSet(h int, n int) { ck.needs[h] = int32(n) }
${recovery ? `func (ck *checker) ckBroken(h int) bool { return ck.nodes[h].RuleId >= ${ar.ruleNames.length} }\n` : ''}func (ck *checker) ckNameAt(a int, b int) int {
	s := ck.ckSrc[a:b]
	i := ck.ids[s]
	if i == 0 { ck.names = append(ck.names, s); i = len(ck.names); ck.ids[s] = i }
	return i
}
func (ck *checker) ckNameOf() int {
	// (half of a surrogate pair alone is no UTF-8: the key keeps which it is, the name shows U+FFFD)
	var key, name []byte
	for _, c := range ck.ckBf {
		name = utf8.AppendRune(name, rune(c))
		if c >= 0xd800 && c < 0xe000 { key = append(key, byte(0xe0|c>>12), byte(0x80|c>>6&63), byte(0x80|c&63)) } else { key = utf8.AppendRune(key, rune(c)) }
	}
	i := ck.ids[string(key)]
	if i == 0 { ck.names = append(ck.names, string(name)); i = len(ck.names); ck.ids[string(key)] = i }
	return i
}
${fam.methods}
// Check is every static error of the tree root that ParseWith(src, b) gave, in the order of the text (a node's own before
// its descendants').${recovery ? ` A tree with a repair (ParseTotal) is an error: what is
// missing in one would make names look undeclared. A text with only a token in error (a wrong escape, a string without its
// end) has a whole tree, which is checked.` : ''}
func Check(src string, b *CstBuilder, root int32, ctx CheckContext) ([]CheckDiagnostic${recovery ? ', error' : ''}) {
	return CheckWith(src, b, root, ctx, &CheckWorkspace{})
}
// CheckWith is Check, in memory the caller keeps from call to call.
func CheckWith(src string, b *CstBuilder, root int32, ctx CheckContext, kept *CheckWorkspace) ([]CheckDiagnostic${recovery ? ', error' : ''}) {
	word := ${plan.root}
${plan.inputs.map((i) => i.type === 'bool'
    ? `\tif ctx.${exported(i.name)} { word |= ${2 ** i.shift} }`
    : `\tif ctx.${exported(i.name)} != 0 { word = word&^${i.mask * 2 ** i.shift} | int(ctx.${exported(i.name)})<<${i.shift} }`).join('\n')}
	ck, was := &kept.ck, kept.ck
	// (a map is cleared at the cost of the most it ever held)
	if was.ids == nil || len(b.Nodes) < len(was.rows)>>4 { was.ids = map[string]int{} }
	clear(was.ids)
	*ck = checker{ckSrc: src, nodes: b.Nodes, kids: b.Kids, toks: b.Toks, rows: checkRows(was.rows, len(b.Nodes)), needs: checkRows(was.needs, len(b.Nodes)), ckKh: -1, names: was.names[:0], ids: was.ids, tabckT: tabckTDecoded(), ckCa: -1,
		ckBg: append(was.ckBg[:0], 0, 0, 0, 0), ckSv: append(was.ckSv[:0], 0), ckKs: was.ckKs[:0], ckCx: was.ckCx[:0], ckSt: was.ckSt[:0], ckDg: was.ckDg[:0], ckBs: was.ckBs[:0], ckBl: was.ckBl[:0], ckMk: was.ckMk[:0], ckBf: was.ckBf[:0]}
	${recovery ? `if bad := ck.ckUp(int(root)); bad >= 0 { return nil, fmt.Errorf("check: the tree has a repair at offset %d (check the tree of a text that parses)", ck.ckOff(bad)) }` : 'ck.ckUp(int(root))'}
	ck.ckDown(int(root), word)
	out := make([]CheckDiagnostic, 0, len(ck.ckDg)/6)
	for d := ck.ckDg; len(d) > 0; d = d[6:] {
		m := &checkMessages[d[0]]
		text := m[1]
		if d[5] > 0 { text = strings.ReplaceAll(text, "{name}", ck.names[d[5]-1]) }
		out = append(out, CheckDiagnostic{ID: m[0], Message: text, Offset: d[1], End: d[2], RelatedOffset: d[3], RelatedEnd: d[4]})
	}
	// (nothing of the tree or its text is kept)
	ck.ckSrc, ck.nodes, ck.kids, ck.toks = "", nil, nil, nil
	clear(ck.names)
	clear(ck.ids)
	return out${recovery ? ', nil' : ''}
}
`;
}
// batch-check: records in, "\0--\0" between them (a text may hold a NUL), one line per record out: the check's diagnostics as a JSON array of [id, message, offset,
// end, related offset, related end], or "!" and the parse's error (with recovery: the total parse's tree is checked, "!" and the refusal of a repaired one). A record is a line "name=value name=value ..." (the parse's
// goal as \`parse\`, then the check's context) and the text.
const goBatchCheck = (opts: EmitOptions): string => !opts.checks ? '' : `	if len(os.Args) > 1 && os.Args[1] == "batch-check" {
		var b strings.Builder
		var kept CheckWorkspace
		for _, r := range strings.Split(src, "\\x00--\\x00") {
			head, s, _ := strings.Cut(r, "\\n")
			var ctx CheckContext
${opts.goals ? '\t\t\tvar g Goal\n' : ''}			for _, kv := range strings.Fields(head) {
				k, v, _ := strings.Cut(kv, "=")
				switch k + "=" + v {
${(opts.goals ?? []).map((g) => `				case "parse=${g}": g = goalNamed("${g}")\n`).join('')}${Object.entries(opts.checks.spec.inherited ?? {}).filter(([, d]) => 'copy' in d && d.copy && d.type !== 'names').map(([k, d]) => d.type === 'bool'
    ? `				case "${k}=true": ctx.${exported(k)} = true\n				case "${k}=false":\n`
    : [...valueNames(k, (d as { values?: readonly string[] }).values ?? [])].map(([v, name]) => `				case ${J(`${k}=${v}`)}: ctx.${exported(k)} = Check${exported(k)}${name}\n`).join('')).join('')}				default: panic("batch-check: " + kv)
				}
			}
			cb := &CstBuilder{}
			root, err := ${opts.goals ? 'ParseWithGoal(s, cb, g)' : 'ParseWith(s, cb)'}
${opts.recovery ? `			if err != nil {
				cb = &CstBuilder{}
				if h, ok, _, _ := ${opts.goals ? 'ParseTotalGoal(s, cb, g)' : 'ParseTotal(s, cb)'}; ok { root, err = h, nil }
			}
` : ''}			if err != nil { b.WriteString("!" + strings.ReplaceAll(err.Error(), "\\n", " ") + "\\n"); continue }
			ds${opts.recovery ? ', err' : ''} := CheckWith(s, cb, root, ctx, &kept)
${opts.recovery ? `			if err != nil { b.WriteString("!" + err.Error() + "\\n"); continue }
` : ''}			rows := make([][6]interface{}, len(ds))
			for i, d := range ds { rows[i] = [6]interface{}{d.ID, d.Message, d.Offset, d.End, d.RelatedOffset, d.RelatedEnd} }
			j, _ := json.Marshal(rows)
			b.Write(j); b.WriteByte('\\n')
		}
		os.Stdout.WriteString(b.String())
		return
	}
`;

export const goTarget = defineParserTarget({
  name: 'go',
  ext: 'go',
  lowering: goLowering,
  trail: true,
  emitParser(grammar: Grammar, shared: SharedAlgorithms, opts: EmitOptions): string {
    const ir = keepsCallsAs(portableIR(grammar, FACTS, opts.entries), opts);
    { const K = keptCalls(ir); KEPT_GO = K && { ...K, runs: new Map(), state: ir.rules.some((r) => r.kind === 'pratt') }; }
    ENTRIES = ir.entries !== undefined;
    // A shape-building parser needs Lowering.shape, which this target does not have yet: refused.
    if (opts.shape) shared.shapeFamily(shared.shapePlan(opts.shape, ir));
    const ids = buildLexIdPlan(ir);
    goLibUses = new Set(); goLvFns = new Map(); goCmFns = new Map(); goPathFns = new Map();
    const lexText = goLexFull(opts.recovery ? goTotalParam(goGoalParam(ir, goSlashParam(ir, goRecords(shared, ir, lexer(ir, ids, shared, true))))) : goGoalParam(ir, goSlashParam(ir, goRecords(shared, ir, lexer(ir, ids, shared, false)))), !!opts.recovery);
    const ar = buildArenaIdPlan(ir, ids);
    ENTRY_SITES = hasEntrySites(ir);
    SLASH_LC_GO = !!ir.slash; REC_MEMO_GO = !!opts.recovery && shared.hasCut(ir);
    GOALS = ir.goals !== undefined;
    PLACE = ir.guards !== undefined;
    ENTRY_MULTI = ENTRY_SITES && ir.sites!.entry!.multi;
    SITES = hasSites(ir) || ENTRY_SITES;
    VOIDS_GO = !!opts.recovery || ir.voids;
    TOTAL_GO = !!opts.recovery;
    FLAT_SITES = ENTRY_SITES && !hasSites(ir);
    SITE_WORD = ir.sites !== null && ir.sites.word;
    TRAIL_VERIFY = opts.recovery === 'verify';
    SITE_TF = !!opts.recovery && hasSites(ir) && tplCookedUsed(ir);
    REC_ROWS_GO = !!opts.recovery && hasSites(ir) && !ENTRY_MULTI; HOLD_GO = REC_ROWS_GO && ir.slash !== undefined; PART_GO = REC_ROWS_GO && (ir.slash !== undefined || shared.hasCut(ir)); STAY_GO = REC_ROWS_GO && shared.relexStays(ir);
    ENTRY_ITER_GO = ''; SLASH_RULES_GO = slashReaders(ir)?.rules ?? new Set();
    SITE_FORMS = { rules: new Set(ir.forms.siteRules), shared: ir.forms.siteShared }; SITE_PRATT_GO = new Set(ir.rules.filter((r) => r.kind === 'pratt').map((r) => r.name));
    const ruleFns = [...ir.rules.filter((r) => ir.forms.buildRules.includes(r.name)).map((r) => {
      if (r.kind === 'pratt') return prattRuleGo(r, ir, ids, ar, ENGINE_GO);
      return rdRuleGo(r, ir, ids, ar, ENGINE_GO);
    }), ...ir.rules.filter((r) => SITES && (FLAT_SITES ? r.name === ir.entry : SITE_FORMS.rules.has(r.name))).map((r) => (r.kind === 'pratt' ? prattRuleGo(r, ir, ids, ar, ENGINE_GO, true) : rdRuleGo(r, ir, ids, ar, ENGINE_GO, true, ENTRY_SITES && r.name === ir.entry))), ...ir.rules.filter((r) => ir.forms.recognizeRules.includes(r.name) && !ir.forms.cursorOnly.rules.includes(r.name)).map((r) => ruleR(r, ids, ENGINE_GO, ir))].join('\n\n');
    // (a total document's recovering parse, recovE, dispatches to every hole's matcher, as the builder engine's does)
    const matchTemplate = matchTemplatesGo(ir, ids, ar, ENGINE_GO, REC_ROWS_GO);
    // Everything that may call a library helper (goLib) is printed before the library is: the
    // recovery region and the builder engine (whose own library they call), the edit blocks, the
    // engine's rules and the runtime pieces; then the cursor (whose recognizers every engine calls).
    const recovery = opts.recovery ? recoveryRegionGo(ir, shared, opts.recovery === 'verify') : '';
    const builderAddon = emitBuilderAddonGo(ir, ids, ar, shared, !!opts.recovery);
    const engineRest = `${rebindRuntimeGo('engine', ir, ids, shared, !!opts.recovery)}${demandFnsGo('engine', ir, ids, ar, shared)}${rebindCursorGo(ir, shared)}${candMemoCursorGo(ir, !!opts.recovery)}`;
    // Whether the template piece t, its lead delimiter lead bytes, has a cooked value (the span
    // scanner, strict: lex-family.ts tplSpan); a piece without one is recorded (rejectDiag).
    const tplCooked = tplCookedUsed(ir) ? `// tplEsc is the offset of the first backslash in the template piece's text from at that begins no
// escape, or -1.
func tplEsc(src string, at int) int {
\tq := ${shared.tplSpan(ir.tpl!).call('src', 'at', 'true')}
\tif q < -1 { return -2 - q }
\treturn -1
}
func (p *cursor) tplCooked(src string, t *Tok, lead int) bool {
\tq := tplEsc(src, int(t.Off) + lead)
${opts.recovery ? '\tif q >= 0 && p.pos >= p.tfEnd { p.tfEnd = p.pos + 1; p.tq = q }\n' : ''}\treturn q < 0
}
` : '';
    const engineTail = `${matchTemplate}${tplCooked}${lookFnsR(ir, ids, ENGINE_GO, false)}`;
    const engineTailR = `${sharedFnsR(ir, ids, ENGINE_GO, false)}${ruleFns}`;
    const engineSubs = sharedFnsGo(ir, ids, ar, ENGINE_GO);
    // (after every recording form: the row table prints siteMove only where a longest match records, goNeed('rowsDown'))
    const docEdit = docEditBlockGo(ir, shared);
    // The mark / NUD-state / target-context helpers after all that may call them.
    const engineRuntime = `${engineMarkGo('engine')}${targetRuntimeGo(ir, 'engine', 'int32')}${engineRest}`;
    const cursor = cursorGo(ir, ids, shared.elementFn('guess'), !!opts.recovery, !ENTRY_SITES || [engineTail, engineTailR, engineSubs, engineRuntime, docEdit, builderAddon, recovery, lexText].some((t) => /\.back\(/.test(t)));
    const markupRuntime = ir.container ? markupRuntimeGo(ir, ids, shared) : '';
    return goDropUncalled(`// GENERATED by parser-ir.ts (goTarget) — parser LIBRARY (package parser) for grammar "${ir.grammarName}".
// Public API: Tokenize(src) []Token (the lexer alone, a fresh slice the caller owns), ParseWith /
// NewDoc / NewDocWith (CST). The CLI runner (stdin → CST JSON) is goTarget.emitRunner(): the
// verification gates compile it with this file as one \`package main\`.
package parser

import (
\t"fmt"
${lexText.includes('bits.') ? '\t"math/bits"\n' : ''}\t"strings"
${recovery.includes('sync.') || opts.checks ? '\t"sync"\n' : ''}${relexCuts(ir) ? '\t"sync/atomic"\n' : ''}\t"unicode/utf8"
)

// Slim hot-path token (kind/text via kindStr / src[Off:End]).
type Tok struct {
\tOff, End uint32
\tKid, Lid uint16
\tNl       bool
${ir.indent ? '\tFl       uint8 // an indent grammar\'s token flags beyond Nl (indent-family.ts TOK_COMMENT / TOK_FLOW)\n' : ''}}
// Arena node: an int32 index into nodes; children are a flat range in kids (node indices or encoded leaf refs). It
// covers the tokens [TokStart, TokEnd); where it begins and ends in the text follows from them (SpanOf). A node without
// a child covers no token: its KidStart is its offset.
type Node struct {
\tRuleId uint16
${VOIDS_GO ? '\tVoid bool // its last leaf is a node without a child: it ends there, not at its last token\n' : ''}\tKidStart, KidCount, TokStart, TokEnd uint32
}
type bp struct{ lbp, rbp int; tgt, noUnary, ok bool }
type preOp struct{ rbp int; tgt bool; form uint8; ok bool }
type postOp struct{ lbp int; tgt bool; ok bool }

// engine is one parse's mutable state: the token stream it reads, the cursor and lookahead watermark, the arena it builds into and the reuse
// metadata. A Doc owns one for its lifetime; ParseWith uses a fresh one per call. Nothing the
// parser or lexer mutates is package-level, so different Docs, ParseWith and Tokenize are
// independent (and safe from concurrent goroutines); a single Doc is not safe for concurrent use.
// mark: the position, scratch length and arena (or builder checkpoint) lengths a construct that
// may have to undo what it tries starts from (engine.mark / reset, parserW.mark / reset).
type mark struct{ pos, sb, nb, kb int }
type engine struct {
\tcursor${EN('\n\tentry Entry // the rule the text is parsed as (parseRoot)')}${KEPT_GO ? '\n\tkn int32 // the node of the kept call that ended last\n\tkh []int32 // the nodes of the records (callKeep)\n\tkoN, koK int // the arena up to the last of them, which nothing drops' : ''}
\tcapped bool
\tform uint8 // assignment-target form of the node the last nud_/bp_ call returned${targetFieldsGo(ir)}
\ttail bool  // whether the node the last nud_ call returned closes the access tail
\tsrc string
\tnodes []Node
${VOIDS_GO ? '\tvoids bool // whether nodes may hold one without a token below the root (since they were emptied or compacted)\n' : ''}\tkids []int32
\tscratch []int32
\tarenaBaseline int
${SITES ? `\t// the reclaim rule's counts, kept from edit to edit (shouldReclaim): the nodes and kid slots of the tree at
\t// liveFor - 1 (0: none kept), and the marks of liveAfter
\tliveN, liveK int
\t// the kids' length before the last edit's parse (editRoom)
\teditK int
\tliveFor int32
\tliveMark []uint64
\tvtk []Tok // validate: the tokens of the text the table is of
\tcfwd []int32 // the compaction's forwarding list (arCompact), nil between compactions
` : ''}${opts.recovery && !PLACE ? '\teok bool // whether the last parse matched its entry rule\n' : ''}${REC_ROWS_GO ? '\tmo []int // the recovering parse\'s memo of rule entries (recovery-family.ts riMemo), kept for the next parse\'s\n' : ''}${SITES ? '\tsiteTab // reuse sites (parser-ir.ts SitePlan): the row table\n' : ''}}
const arenaCompactK = 4

${renderArenaTablesGo(opts.recovery ? withReservedRules(ar) : ar, ids)}

${lexText}

// Public token (the tokenizer's output model).
type Token struct {
\tKind, Text string
\tOff, End   int
\tNl         bool
\tKid, Lid   uint16
${ir.indent ? '\tFl         uint8 // an indent grammar\'s token flags beyond Nl (comment 2, multi-line flow 4)\n' : ''}}

// SyntaxError is the error of a text the grammar does not derive: where it stops (a byte offset), and why.
type SyntaxError struct {
\tOffset  int
\tMessage string
}

func (e *SyntaxError) Error() string { return e.Message }

func lexError(src string, e *lexErr) *SyntaxError {
\tswitch e.Kind {
${ir.indent ? INDENT_ERRORS.map((x) => `\tcase ${x.kind}:\n\t\treturn &SyntaxError{Offset: e.Off, Message: fmt.Sprintf("${x.head}${x.quote ? " '%s'" : ''} at offset %d", ${x.quote ? 'src[e.Off:e.End], ' : ''}e.Off)}\n`).join('') : ''}\tcase 0:
\t\tr, _ := utf8.DecodeRuneInString(src[e.Off:])
\t\treturn &SyntaxError{Offset: e.Off, Message: fmt.Sprintf("Unexpected character at offset %d: '%c'", e.Off, r)}
\tcase 1:
\t\treturn &SyntaxError{Offset: e.Off, Message: fmt.Sprintf("Invalid identifier escape at offset %d: '%s'", e.Off, src[e.Off:e.End])}
\t}
${LIMIT_ERRORS.map((e) => `\tif e.Kind == ${e.kind} { return &SyntaxError{Offset: e.Off, Message: fmt.Sprintf("${e.head}%d${e.tail}", e.Off)} }\n`).join('')}\treturn &SyntaxError{Offset: e.Off, Message: fmt.Sprintf("Unterminated template literal at offset %d", e.Off)}
}

// Tokenize is the lexer alone: a fresh slice the caller owns, or a *SyntaxError.
func Tokenize(src string) ([]Token, error) {
\tslim, lerr := lexAll(src)
\tif lerr != nil { return nil, lexError(src, lerr) }
\tout := make([]Token, len(slim))
\tfor i := range slim {
\t\tt := &slim[i]
\t\tout[i] = Token{Kind: tokKind(t), Text: tokText(src, t), Off: int(t.Off), End: int(t.End), Nl: t.Nl, Kid: t.Kid, Lid: t.Lid${ir.indent ? ', Fl: t.Fl' : ''}}
\t}
\treturn out, nil
}

func encodeLeaf(tokIdx uint32, ttId uint8) int32 {
\t// (an index past 25 bits names another token: a text with that many is an error, tooMany, asked again where a parse ends)
\tpacked := tokIdx | (uint32(ttId) << 25)
\treturn int32(^packed)
}
func decodeLeaf(v int32) (tokIdx uint32, ttId uint8) {
\tpacked := uint32(^v)
\treturn packed & ((1 << 25) - 1), uint8(packed >> 25)
}
${markupRuntime}${gtRuntimeGo(ids, ar)}
${goLibFn('pushLeaf', `func (p *engine) pushLeaf(ttId uint8, tokIdx uint32) {
\tp.scratch = append(p.scratch, encodeLeaf(tokIdx, ttId))
}
`)}
${tokenSetRuntimeGo(ir, ids)}
${cursor}
${engineRuntime}
// Wrap the scratch entries [sb:] as one node's children (flattened into kids); truncate scratch.
// tokStart is the parse-consumption start (entry pos / leftmost operand), tokEnd is pos at finish.
func (p *engine) finish(ruleId uint16, sb, tokStart int) int32 {
${nodeSlotGo('p.nodes', 'p.kids', 'len(p.scratch)-sb', 'p.pos, len(p.toks)')}\ts := p.scratch[sb:]
${putNodeGo('p.nodes', 'p.kids', 'uint32(tokStart)', 'uint32(p.pos)', 'uint32(p.offAt(tokStart))')}\tp.scratch = p.scratch[:sb]
\treturn int32(n)
}
${goLibFn('matchLit', `func (p *engine) matchLit(lid uint16) bool {
\ti := p.pos
\tp.peekEnd = i + 1 // the probe is a peek (TS/Rust matchLit go through peek())
\tif p.te[i].Lid != lid { return false }
\tif lid >= lidKw { p.scratch = append(p.scratch, encodeLeaf(uint32(i), ${ttIdOf(ar, '$keyword')})) } else { p.scratch = append(p.scratch, encodeLeaf(uint32(i), ${ttIdOf(ar, '$punct')})) }
\tp.pos = i + 1
\treturn true
}
`)}${goLibFn('matchTok', `// A token kind's leaf type id is its kid (ArenaIdPlan: TT_NAMES starts with the kids).
func (p *engine) matchTok(kid uint16) bool {
\ti := p.pos
\tp.peekEnd = i + 1
\tif p.te[i].Kid != kid { return false }
\tp.scratch = append(p.scratch, encodeLeaf(uint32(i), uint8(kid)))
\tp.pos = i + 1
\treturn true
}
`)}${goLibFn('cfmTry', `// A failure-memo site inside a recording rule's steps (memoRecGo): asked, then its start${ir.slash ? ", the demand log's length" : ''} and the answer.
func (p *cursor) cfmTry(k int) bool { p.cfmMl = p.cfmIn(k); return p.cfmMl >= 0 }
func (p *cursor) cfmAt() int { return p.pos }
func (p *cursor) cfmGot() int { return p.cfmMl }
${ir.slash ? 'func (p *cursor) cfmKm() int { return len(p.lg) }\n' : ''}`)}${goLibFn('rowsDown', `// Rows mid.. (to the table's end) move down to lo, over the rows lo..mid-1 of a candidate they beat
// (reuse sites; printed when a recording form has a longest match).
func (p *engine) rowsDown(lo, mid int) {
\tif mid == lo { return }
\thi := p.tn
\tif hi > mid { p.siteMove(lo, mid, hi); copy(p.th[lo:], p.th[mid:hi]) }
\tp.tn = lo + hi - mid
}
`)}${goLibFn('callRule', `// callRule pushes the node a rule call returned (id < 0: the rule did not match).
func (p *engine) callRule(id int32) bool {
\tif id < 0 { return false }
\tp.scratch = append(p.scratch, id); return true
}
`)}${stepFramesGo(FRAMES_GO)}
${engineTail}${engineSubs}${engineTailR}

func (p *engine) writeJSON(id int32, b *strings.Builder) { writeJSONWith(p.nodes, p.kids, p.toks, id, b) }

${goLibFn('headLeafText', `func (p *engine) headLeafText(id int32) string {
\tfor {
\t\tif id < 0 {
\t\t\tti, _ := decodeLeaf(id)
\t\t\tt := p.toks[ti]
\t\t\treturn p.src[t.Off:t.End]
\t\t}
\t\tnd := &p.nodes[id]
\t\tif nd.KidCount == 0 { return "" }
\t\tid = p.kids[nd.KidStart]
\t}
}
`)}${goLibFn('_inW', `func _inW(ws []string, s string) bool { for _, w := range ws { if w == s { return true } }; return false }
`)}
// parse runs the parser over t, the tokens of src, into p's arena (internal — the public CST
// entries are ParseWith / NewDoc). src is also the source head-leaf lookups read.
func (p *engine) parse(src string, t []Tok) int32 {
\tp.src = src
\tp.te = nil
\tp.setToks(t)
\tp.pos = 0${PLACE ? '; p.far = 0' : ''}${keepsReach(ir) ? '; p.fs, p.looking = p.fs[:0], 0' : ''}
${ir.slash ? `\tp.lgOpen(src)${SITES ? '; p.dem = false' : ''}${REC_ROWS_GO ? '; if p.softIn { p.tot, p.kg = true, 0 }' : ''}\n` : ''}\tp.lookReset()${hasBracketCells(ir) ? `; p.${goLib('bmOpen')}()` : ''}${hasSlashSkips(ir) ? '; p.slLo, p.slHi, p.slRan = 0, 0, 0' : ''}${hasFailMemo(ir) ? '; p.cfmOpen()' : ''}
\tp.depReset()${ir.calls ? `; p.koN, p.koK = 0, 0; ${SITES ? 'if !p.rec { p.cfmMay() }' : 'p.cfmMay()'}` : ''}
${G('\tp.enterGoal()\n')}${opts.recovery && tplCookedUsed(ir) ? '\tp.tfEnd, p.tq = 0, 0\n' : ''}${SITES ? `\t// A parse that may adopt (reuse sites: p.held) keeps the arena: the old tree's nodes are adopted where they
\t// are, and the baseline stays that of the last parse afresh.
\tif !p.held { p.nodes = p.nodes[:0]; p.kids = p.kids[:0]; p.liveFor = 0${VOIDS_GO ? '; p.voids = false' : ''} }; p.scratch = p.scratch[:0]; p.tn = 0
\t// A document's parse (rec) runs the recording forms; Parse / ParseWith the plain ones.
\tvar root int32
\tif p.rec { root = p.sparse${ir.entry}() } else { root = ${EN('p.parseRoot()', `p.parse${ir.entry}()`)} }
\tif !p.held { p.arenaBaseline = len(p.nodes) }
` : `\tp.nodes = p.nodes[:0]; p.kids = p.kids[:0]; p.scratch = p.scratch[:0]
\troot := ${EN('p.parseRoot()', `p.parse${ir.entry}()`)}
\tp.arenaBaseline = len(p.nodes)
`}${opts.recovery || PLACE ? `\tp.eok = root >= 0${PLACE ? EN('; p.began = p.entry') : ''}\n` : ''}${ir.slash ? '\tif !p.lexEnd() { return -1 } // (a lex error in the forms the parse demanded: the entry reports it, lxE)\n' : ''}\t// Full-consumption guard (mirrors the TS wrapper): a partial parse is a reject, not a
\t// tree. Without this, Doc keeps a partial root after a rejecting edit and the next
\t// edit's reuse path resurrects it as if it were a valid old tree.
\tif root >= 0 && (p.pos != len(p.toks) || p.deepAt >= 0) { return -1 }
\treturn root
}

${PLACE ? placeRuntimeGo(ir, ids) : ''}${docEdit}
${builderAddon}
${recovery}${opts.trivia ? triviaRegionGo(ir, shared, !!opts.recovery) : ''}${opts.checks ? checksRegionGo(ir, shared, opts.checks, !!opts.recovery) : ''}${['cursor', 'engine', 'parserW'].map((x) => keptRuntimeGo(ir, x)).join('')}`);
  },
  emitRunner(opts: EmitOptions = {}): string {
  // the runner's goal plumbing, for a grammar with goals (EmitOptions.goals)
  const RG = (s: string, f = ''): string => (opts.goals ? s : f);
    return `// CLI runner (harness only): stdin -> CST JSON. A SEPARATE file; the
// gate writes it as runner.go next to the parser library with the library's package clause
// set to main, so the two build into an executable. NOT part of the parser.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"runtime/debug"
${opts.recovery ? '\t"strconv"\n' : ''}	"strings"
)

// editSession runs one edit-session payload ({init, batches}): the Doc's alignment JSON (nil when
// it has none), its CST JSON, and whether the edited Doc accepts.
func editSession(data []byte, fast bool) ([]byte, string, bool) {
\td, align := editSessionDoc(data, fast)
\tif d.Root() < 0 { return align, "", false }
\treturn align, d.CstJSON(), true
}

// tryEdit runs a document's edit; a malformed edit (editRange's panic) is rejected and the session
// goes on, any other panic propagates.
func tryEdit(edit func()) {
\tdefer func() {
\t\tif r := recover(); r != nil {
\t\t\tif m, ok := r.(string); ok && strings.HasPrefix(m, "edit: ") { return }
\t\t\tpanic(r)
\t\t}
\t}()
\tedit()
}

// editSessionDoc: the edited Doc of a payload and its alignment JSON. A payload that does not
// decode ends the process with status 1.
func editSessionDoc(data []byte, fast bool) (*Doc, []byte) {
\tvar sess struct {
\t\tInit    string              \`json:"init"\`
\t\tBatches [][][3]interface{}   \`json:"batches"\`
\t\tGoal    string              \`json:"goal"\`
\t}
\tif json.Unmarshal(data, &sess) != nil { os.Exit(1) }
\t${RG(`// a payload's "goal": the document's goal, kept through every edit
\tfresh := NewDoc
\tif sess.Goal != "" { fresh = func(s string) *Doc { return NewDocGoal(s, goalNamed(sess.Goal)) } }
`)}d := ${RG('fresh', 'NewDoc')}(sess.Init)
\tif !fast { d.SetValidate(true) }
\tfor _, batch := range sess.Batches {
\t\tedits := make([]Edit, len(batch))
\t\tfor i, t := range batch {
\t\t\tedits[i] = Edit{Start: int(t[0].(float64)), End: int(t[1].(float64)), Text: t[2].(string)}
\t\t}
\t\ttryEdit(func() { d.Edit(edits) })
\t}
\t// (asked here for the first time: nothing is, between the edits)
\tif !fast { if a, b := d.LexError(), ${RG('fresh', 'NewDoc')}(d.Text()).LexError(); (a == nil) != (b == nil) || a != nil && *a != *b { panic(fmt.Sprint("the document's LexError is ", a, ", a new document's ", b)) } }
\tvar align []byte
\tif a := d.Align(); a != nil { align, _ = json.Marshal(a) }
\treturn d, align
}

${RG(`// goalNamed: the goal a runner argument names
func goalNamed(n string) Goal {
\tfor i, m := range [...]string{${(opts.goals ?? []).map((n) => J(n)).join(', ')}} { if m == n { return Goal(i + 1) } }
\tpanic("unknown goal " + n)
}
`)}// parseText is the engine's parse of src (the runner's): its root, or the error.
func (p *engine) parseText(src string) (int32, *SyntaxError) {
	toks, err := ${opts.lexGoal ? 'lexInto(src, nil, p.lexIn())' : 'lexAll(src)'}
	${opts.slash ? 'p.lxBad, p.lxK = err != nil, err' : 'if err != nil { return -1, lexError(src, err) }'}
	root := p.parse(src, toks)
	if root < 0 { return root, p.failed(src, ${opts.slash ? 'p.lxE' : 'nil'}) }
	return root, nil
}
func main() {
\t// Stacks capped at 4 MB (Go's default is 1 GB, which hides a recursion over a tree's depth until a text a hundred
\t// times deeper): the gates' deep trees (test/portable-edits.ts DEEP) then fail on a walk that recursed. The
\t// rules' own nesting in every gate input stays far below what 4 MB holds (about 4,000 rule entries).
\tdebug.SetMaxStack(4 << 20)
\tdata, _ := io.ReadAll(os.Stdin)
\tsrc := string(data)
\teditFast := len(os.Args) > 1 && os.Args[1] == "edit-session-fast"
\teditSess := editFast || (len(os.Args) > 1 && os.Args[1] == "edit-session")
\tif editSess {
\t\t// the alignment is written before the tree is read: a panic there still reports it
\t\td, align := editSessionDoc(data, editFast)
\t\tif align != nil { os.Stderr.Write(append(align, '\\n')) }
\t\tif d.Root() < 0 { fmt.Fprintln(os.Stderr, "parse error"); os.Exit(1) }
\t\tos.Stdout.WriteString(d.CstJSON())
\t\treturn
\t}
\t// batch-edit-session(-fast): NUL-separated edit-session payloads in, one line per session out:
\t// its alignment JSON (empty when it has none), a tab, then its CST JSON, or "-" when the edited
\t// Doc rejects; "!" for a session that panicked (the caller re-runs that one alone). One process
\t// start for a whole set of sessions.
\tif len(os.Args) > 1 && (os.Args[1] == "batch-edit-session" || os.Args[1] == "batch-edit-session-fast") {
\t\tfast := os.Args[1] == "batch-edit-session-fast"
\t\tvar b strings.Builder
\t\tfor _, s := range strings.Split(src, "\\x00") {
\t\t\tfunc() {
\t\t\t\tdefer func() { if r := recover(); r != nil { b.WriteString("!\\n") } }()
\t\t\t\talign, cst, ok := editSession([]byte(s), fast)
\t\t\t\tif !ok { cst = "-" }
\t\t\t\tb.WriteString(string(align) + "\\t" + cst + "\\n")
\t\t\t}()
\t\t}
\t\tos.Stdout.WriteString(b.String())
\t\treturn
\t}
${opts.recovery ? RG(goalTotalGo(GO_BATCH_TOTAL + GO_BATCH_TOTAL_EDIT), GO_BATCH_TOTAL + GO_BATCH_TOTAL_EDIT) + GO_BATCH_INTERP : ''}${opts.trivia ? GO_BATCH_TRIVIA : ''}${goBatchCheck(opts)}\t// batch: NUL-separated inputs in, one line per input out — the CST JSON, or "!" and the
\t// message of the error. One process start for a whole corpus.
\tif len(os.Args) > 1 && os.Args[1] == "batch" {${RG(`
\t\t// batch <goal>: every input parsed in that goal
\t\tvar g Goal
\t\tif len(os.Args) > 2 { g = goalNamed(os.Args[2]) }`)}
\t\tvar b strings.Builder
\t\tfor _, s := range strings.Split(src, "\\x00") {
\t\t\tp := &engine{}${RG('; p.goal = g')}
\t\t\troot, err := p.parseText(s)
\t\t\tif err != nil { b.WriteString("!" + strings.ReplaceAll(err.Message, "\\n", " ") + "\\n"); continue }
\t\t\tp.writeJSON(root, &b); b.WriteByte('\\n')
\t\t}
\t\tos.Stdout.WriteString(b.String())
\t\treturn
\t}
${opts.entries ? `\t// batch-entry <rule>: as batch, each input parsed as that rule, by ParseWithEntry.
\tif len(os.Args) > 1 && os.Args[1] == "batch-entry" {
\t\te := map[string]Entry{${opts.entries.map((n) => `${J(n)}: Entry${goCap(n)}`).join(', ')}}[os.Args[2]]
\t\tvar b strings.Builder
\t\tcb := &CstBuilder{}
\t\tfor _, s := range strings.Split(src, "\\x00") {
\t\t\troot, err := ParseWithEntry(s, cb, e${RG(', 0')})
\t\t\tif err != nil { b.WriteString("!" + strings.ReplaceAll(err.Error(), "\\n", " ") + "\\n"); continue }
\t\t\t// (a builder of another type takes the other engine: the same root)
\t\t\tif _, err := ParseWithEntry(s, docProbeBuilder{&CstBuilder{}}, e${RG(', 0')}); err != nil { panic("the builder engine rejects " + s) }
\t\t\tb.WriteString(CstJSONWith(cb, root)); b.WriteByte('\\n')
\t\t}
\t\tos.Stdout.WriteString(b.String())
\t\treturn
\t}
` : ''}\t// batch-doc: as batch, but each input is typed into an empty Doc (one edit), so the whole text
\t// is parsed from tokens the Doc rebuilds from its metadata — the CST JSON, or "-" when that
\t// Doc rejects. batch-doc-builder: the same through a builder Doc (DocWith), "+" or "-".
\tif len(os.Args) > 1 && (os.Args[1] == "batch-doc" || os.Args[1] == "batch-doc-builder") {
\t\tvar b strings.Builder
\t\tfor _, s := range strings.Split(src, "\\x00") {
\t\t\tfill := []Edit{{Start: 0, End: 0, Text: s}}
\t\t\tif os.Args[1] == "batch-doc" {
\t\t\t\td := NewDoc("")
\t\t\t\td.Edit(fill)
\t\t\t\tif d.Root() < 0 { b.WriteString("-\\n") } else { b.WriteString(d.CstJSON()); b.WriteByte('\\n') }
\t\t\t} else {
\t\t\t\td := newDocWith("", docProbeBuilder{&CstBuilder{}})
\t\t\t\td.Edit(fill)
\t\t\t\tif d.Root() < 0 { b.WriteString("-\\n") } else { b.WriteString("+\\n") }
\t\t\t}
\t\t}
\t\tos.Stdout.WriteString(b.String())
\t\treturn
\t}
\t// batch-tokens: NUL-separated inputs in, one line per input out — the token stream as a JSON
\t// array of [kind, text, newline-before, lid], or "!" and the message for a lexer error.
\tif len(os.Args) > 1 && os.Args[1] == "batch-tokens" {
\t\tvar b strings.Builder
\t\tfor _, s := range strings.Split(src, "\\x00") {
\t\t\ttoks, err := Tokenize(s)
\t\t\tif err != nil { b.WriteString("!" + strings.ReplaceAll(err.Error(), "\\n", " ") + "\\n"); continue }
\t\t\trows := make([][4]interface{}, len(toks))
\t\t\tfor i, t := range toks { rows[i] = [4]interface{}{t.Kind, t.Text, t.Nl, t.Lid} }
\t\t\tj, _ := json.Marshal(rows)
\t\t\tb.Write(j); b.WriteByte('\\n')
\t\t}
\t\tos.Stdout.WriteString(b.String())
\t\treturn
\t}
\tif len(os.Args) > 1 && os.Args[1] == "tok-spans" {
\t\tp := &engine{}
\t\troot, err := p.parseText(src)
\t\tif err != nil {
\t\t\tfmt.Fprintln(os.Stderr, err)
\t\t\tos.Exit(1)
\t\t}
\t\tnd := &p.nodes[root]
\t\tfor i := uint32(0); i < nd.KidCount; i++ {
\t\t\tv := p.kids[nd.KidStart+i]
\t\t\tif v < 0 {
\t\t\t\tti, tt := decodeLeaf(v)
\t\t\t\tfmt.Printf("%s\\t%d\\t%d\\n", TT_NAMES[tt], ti, ti+1)
\t\t\t} else {
\t\t\t\tk := &p.nodes[v]
\t\t\t\tfmt.Printf("%s\\t%d\\t%d\\n", RULE_NAMES[k.RuleId], k.TokStart, k.TokEnd)
\t\t\t}
\t\t}
\t\tfmt.Printf("total\\t0\\t%d\\n", p.pos)
\t\treturn
\t}
\tp := &engine{}
\troot, err := p.parseText(src)
\tif err != nil {
\t\tfmt.Fprintln(os.Stderr, err)
\t\tos.Exit(1)
\t}
\tvar b strings.Builder
\tp.writeJSON(root, &b)
\tos.Stdout.WriteString(b.String())
}

// The CST builder behind another type, so NewDocWith takes the builder (parserW) Doc.
type docProbeBuilder struct{ *CstBuilder }
`;
  },
});
