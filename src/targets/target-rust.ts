// The Rust Target for parser-ir. Renders the same language-agnostic ParserIR as
// tsTarget/goTarget into a self-contained Rust program (no external crates — the lexer is
// regex-free, so it compiles with rustc alone, no Cargo/network). Its CST JSON is checked
// against the interpreter on accept/reject parity, so `emitParser(grammar, rustTarget)` is a
// real, verified Rust parser derived from the same grammar definition.
//
// ARENA allocation (mirrors goTarget / tsgo / oxc): nodes live in a flat `nodes: Vec<Node>`,
// their children in a flat `kids: Vec<i32>`, and in-progress children accumulate on a
// `scratch: Vec<i32>` stack. A node is an `i32` index, never a heap pointer. Backtracking
// truncates the three vecs to saved lengths; they keep capacity across parses, so a warmed
// parser allocates ~nothing per parse. Rule fns return `i32` (-1 = fail); sub-sequence
// combinators take non-capturing `fn(&mut Parser) -> bool` pointers. Arena lives in
// `Parser.b` (CstBuilder by default); rule fns return `Option<Spanned<B::H>>`.
import { beforeTest, checkEndToken, emitCursorFamily, END_TOKEN, slashToks, slashTokTest } from '../ir/cursor-family.ts';
import { emitTrailFamily, LEXER_TRAIL } from '../ir/trail-family.ts';
import { hasMend } from '../ir/mend-family.ts';
import { dropUnreferencedRs } from './rs-unreferenced.ts';
import { allOf, lexReadsGoal, rowIdOf, tplSite, slashReaders, prattTakesBp, gtCompLit, beats, bestMark, type Cand, type CandList, type CommitArm, type NudCand, hasSlashSkips, type ParserIR, type PickLowering, type RuleLowering, type RdRule, type PrattRule, type RuleIR, type Step, type LexTok, type NewlineCfg, type Guard, type FirstSig, type LexFirstBytes, type LexIdPlan, type ArenaIdPlan, type AssignTargetsIR } from '../ir/parser-ir.ts';
import { hasSites, endsLoops, hasEntrySites, SITE_W, SITE_WORD_SHIFT, ENTRY_GID, DEPTH_QUANT, DEPTH_STICKY, MK_OPS, mkOpsOf, guardTests, type MarkForm, elementReadsEq, elementInnerName, innerInArm, elementTagAt, elementInertAt, EL_INERT, EL_NAME_AT, EL_ROOT_FRAME, EL_ROOT_RAW, EL_ROOT_STEP, tplCookedUsed, tplCookedHoles, hasNudCuts, hasSharedStart, pickShell, prattTail, hasRebind, demandTwinCond, demandLids, DEFER_SHIFT, blockBody, elementBraceSteps, elementSkipsText, portableIR, entryNames, buildLexDispatchPlan, lexTokFirstBytes, punctFirstBytes, buildLexIdPlan, buildLidPrefilter, buildLidTables, lidWordByte, buildArenaIdPlan, withReservedRules, lidOf, lidDeltaTable, ctxWordLids, ctxWordBits, ctxWord, kidOf, lidFlagTable, VALUE_FN, ESC_NOTE, ttIdOf, ruleIdOf, tokenSetBits, prattOpTables, prefixCapTest, prattOpRow, OP_ROW, prattForms, binaryForms, stepExpr as walkExpr, stepStmts as walkStmts, ruleShell, prattShell, compLeadLids, type PortableFacts, type StepLowering, type DispatchLowering, type PrattLowering, type CommitLowering, hasAdjacentSteps, hasFollowSteps, looksFlat, looksOne, looksWanted } from '../ir/parser-ir.ts';
import type { Grammar } from '../grammar/types.ts';
import { defineParserTarget, type SharedAlgorithms } from './define-parser-target.ts';
import { callsAskOff, callsOnly, hitTells, cfmCells, emitCandMemoFamily, hasFailMemo, keepsReach } from '../ir/candmemo-family.ts';
import { emitPlaceFamily, placePairs } from '../ir/place-family.ts';
import { inKey } from '../ir/kept.ts';
import { type CallKind, type CallTo, keptCall, keptCalls, keepsCallsAs, type KeptCalls } from '../ir/kept-calls.ts';
import { emitPickFamily, deepQuant, pickCells, pickEpochEnd } from '../ir/pick-family.ts';
import { emitRoomFamily } from '../ir/room-family.ts';
import type { EmitOptions } from './target.ts';
import type { Checks } from '../shape/checks.ts';
import { valueNames } from '../shape/checks-plan.ts';
import { repairAtToken, type RecRows, entryIterOne, RM_DIAGS, hasTagRepairs, RM_FAIL, RM_PROBE, RM_SP, RM_ATT, RM_AMAX, nativeCases, shorterDispatch } from '../ir/recovery-family.ts';
import { inside, leafItems, type Capture, type DirectEnd, type DirectPlan, type Item, type Source } from '../shape/direct-plan.ts';
import { beginRsShape, RS_SLOT, rsIsPlanFn, rsPlanFns, rsShapeCall, rsShapeLowering, rsShapeRuntime, setRsShape, type RsShape } from './rust-shape.ts';
import { ATOM, COMPARISON, findAnyName, stopBytes, unitMask, isList, isNum, isOpt, isRec, isRecList, isValList, isValTy, recName, type BinOp, type ListTy, type Lowering, type MkMeta, type R, type TokInt } from '../ir/algo-ir.ts';
import { E_CUT, LEAF_TOKS, LIMIT_ERRORS } from '../ir/reject-family.ts';
import { INDENT_ERRORS, INDENT_LEX_FN, IND_FROM, IND_TAIL, TOK_COMMENT, TOK_FLOW, hardLexTest } from '../ir/indent-family.ts';
import { uniIdentPlan, uniLookup } from '../grammar/uni-ident.ts';
import { type TextUnits, firstUnit, unitLen } from '../grammar/text-units.ts';

const relexCuts = (ir: ParserIR): boolean => rustTarget.shared.relexCuts(ir);

const J = (v: unknown) => JSON.stringify(v);
// The emitted helpers' forced inlining, for optimised builds only. rustc honours `inline(always)` at
// opt-level 0 too, where no stack slot is shared: each call site then gets its own copy of the
// helper's locals and spills, and a rule function's frame becomes the sum over its sites (Expr_nud
// of typescript: 25.6 KB, one level of parentheses 36.8 KB, 54 levels overflowed a 2 MB thread).
// Rust has no cfg for the optimisation level; debug_assertions is its default proxy (on exactly when
// opt-level is 0 unless set: cargo's dev and test profiles), so an optimised build keeps the attribute.
// It is for a helper of a few instructions. A LOOP inlined into another loop takes its registers, and the
// source does not show it: the walk of a moved subtree (arena.algo.ts arShiftWalk) inside site_adopt's loop
// over the rows cost a key in a broken HTML text 3 % more instructions than the walk as a function of its
// own (Callgrind, profile runs 51307654944 and 51314524363), and what it cost was counted as site_adopt's. So: the test that
// mostly answers is inlined (arShift), the loop behind it is not (`@cold` in algo-TS: inline(never)).
export const RS_INLINE = '#[cfg_attr(not(debug_assertions), inline(always))]';
// Rust strings are indexed by UTF-8 byte: every offset and length printed here is in bytes.
const UNITS: TextUnits = 'utf8';
const tlen = (text: string): number => unitLen(text, UNITS);

/** `starts_with` on a single byte collapses to a direct byte compare (no slice/bounds). */
const startByteEq = (posExpr: string, s: string): string =>
  tlen(s) === 1 ? `b[${posExpr}] == ${firstUnit(s, UNITS)}` : `src[${posExpr}..].starts_with(${J(s)})`;

// A longest-match candidate's Guard (parser-ir.ts guardTests) over the buffered token t.
const guardCond = (g: Guard, t: string, keyed: boolean, recv = 'self'): string[] => guardTests(g, keyed, {
  inSet: (set) => `in_token_set(${set}, &${t})`, second: (set) => `${recv}.${rsLib('second_in')}(${set})`,
  nth: (n, set) => `${recv}.${rsLib('nth_in')}(${n}, ${set})`,
  ctxWords: (bits) => `(${recv}.${rsLib('ctx')} & ${bits} != 0 && in_ctx_words(${recv}.ctx, &${t}))`,
  pair: (when, second) => `${recv}.${rsLib('pair_in')}(${when}, &${t}, ${second})`,
});
// `if <conds> <body>` as one statement (just the body when there is no condition).
const ifRs = (conds: string[], body: string) => (conds.length ? `        if ${conds.join(' && ')} ${body}` : `        ${body}`);
// A candidate list's Dispatch over the buffered token t: arm(i, keyed) is candidate i's statement.
// opt: t is an Option<Tok> (none left: no key matches), bound as `t` inside a keyed section.
const dispatchRsL: DispatchLowering = {
  sw: (by, cases) => `        match t.${by} {\n${cases.map((c) => `        ${c.key} => {\n${c.arms.join('\n')}\n        }`).join('\n')}\n        _ => {}\n        }`,
  nil: (sw) => sw,
};
// A match arm's keys (numeric ids), a run of three or more consecutive ones as one range pattern
// (Rust syntax; the same arm).
const keysRs = (keys: string[]): string => {
  const ks = keys.map(Number).sort((a, b) => a - b), out: string[] = [];
  for (let i = 0; i < ks.length;) {
    let j = i;
    while (j + 1 < ks.length && ks[j + 1] === ks[j]! + 1) j++;
    if (j - i >= 2) out.push(`${ks[i]}..=${ks[j]}`); else for (let k = i; k <= j; k++) out.push(String(ks[k]));
    i = j + 1;
  }
  return out.join(' | ');
};
// A Commit's switch (parser-ir.ts commitWalk) over the buffered token t.
const commitSwRs: CommitLowering = {
  sw: (by, cases, dflt) => `        match t.${by} {\n${cases.map((c) => `        ${keysRs(c.keys)} => {${c.stmt ? `\n${c.stmt}\n        ` : ''}}`).join('\n')}\n        _ => {${dflt ? `\n${dflt}\n        ` : ''}}\n        }`,
  ifAll: ifRs,
  notAll: (conds) => `!(${conds.join(' && ')})`,
  pickDecl: '        let mut _c = 0u8;',
  pick: (n) => `{ _c = ${n}; }`,
  picked: (cases) => `        match _c {\n${cases.map((c) => `        ${c.n} => ${c.stmt}`).join('\n')}\n        _ => {}\n        }`,
};
// A committed candidate's statement: `body` when conds hold, then `fail` (unless body always returns).
// With no condition the body's block is the statement's own (blockBody).
// `fail` is called only when the failure is printed (it may record a library method: nudFailRs).
const commitRs = (conds: string[], body: string, fail: string | (() => string), returns = false) =>
  `{ ${conds.length ? `if ${conds.join(' && ')} ${body.startsWith('{') ? body : `{ ${body} }`}` : blockBody(body) ?? body}${conds.length || !returns ? ` ${typeof fail === 'string' ? fail : fail()}` : ''} }`;
// How a longest match's frames name the best's end (parser-ir.ts beats).
const BEST_RS = { best: 'best_pos', eq: '==' };
const biRs = (l: CandList) => (l.ties ? ' let mut bi: i32 = -1;' : '');
// Reuse sites (parser-ir.ts SitePlan): the row table (reuse-family.ts) and what a document keeps of it.
const sitesRuntimeRs = (ir: ParserIR, shared: SharedAlgorithms): string => (FLAT_RS ? entrySitesRuntimeRs(ir, shared) : preSitesRuntimeRs(ir, shared));
// An entry group's table: rows made by site_iter (one per iteration of the entry repetition), found
// by a search on token end (site_seek: no start index) and adopted in runs (site_run); the rows this
// parse adopted counted (ra). The table a parse fills (tb / th) and the one it reads (ob / oh) are
// two buffers: begin swaps them, so the table being filled is never the table being read.
const entrySitesRuntimeRs = (ir: ParserIR, shared: SharedAlgorithms): string => `/// Reuse sites of the entry group: each iteration of the entry repetition that consumed has a row
/// (${SITE_W} ints: its tokens, the tokens its parse read, its slot) and its handle, made only by
/// the entry rule's recording form (sparse_${ir.entry}: a document's parse, begin .. end); the rows
/// partition the tokens in order. Between parses tb / th are the document's table (ok: its text has a
/// tree); during a parse ob / oh are the table before the edit (adopt: nodes may be taken from it),
/// prefix / suf / td / bd the edit (the tokens kept before it, the first token after it, the token and
/// text deltas), ra the rows adopted.
struct Sites<H> {
    tb: Vec<i32>, th: Vec<H>, tn: usize, ok: bool,
    adopt: bool, ob: Vec<i32>, oh: Vec<H>, prefix: isize, suf: isize, td: isize, bd: isize, ra: usize,
    // (as the nested table's)
    r_sd: isize, r_sb: isize, n: isize, ln: isize, p: usize, s: usize, held: bool, r_end: bool,
}
impl<H: Copy> Sites<H> {
    fn new() -> Self { Sites { tb: Vec::new(), th: Vec::new(), tn: 0, ok: false, adopt: false, ob: Vec::new(), oh: Vec::new(), prefix: 0, suf: 0, td: 0, bd: 0, ra: 0, r_sd: 0, r_sb: 0, n: 0, ln: 0, p: 0, s: 0, held: false, r_end: false } }
    fn site_room(&mut self, rows: isize) {
        let n = rows as usize * ${SITE_W};
        if n > self.tb.len() { let m = n + self.tb.len() / 2 + ${SITE_W * 64}; self.tb.resize(m, 0); }
    }
    ${RS_INLINE}
    fn site_new(&self, i: isize) -> isize { self.tb[i as usize] as isize }
    ${RS_INLINE}
    fn site_new_set(&mut self, i: isize, x: isize) { self.tb[i as usize] = x as i32; }
    ${RS_INLINE}
    fn site_old(&self, i: isize) -> isize { self.ob[i as usize] as isize }
    /// Old rows from.. (rows of them) copied to rows at.. of the table as one block (room made before).
    fn site_take(&mut self, from: isize, at: isize, rows: isize) {
        let (f, a, n) = (from as usize * ${SITE_W}, at as usize * ${SITE_W}, rows as usize * ${SITE_W});
        self.tb[a..a + n].copy_from_slice(&self.ob[f..f + n]);
    }
${shared.siteFamily(ir).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
    /// Before a document's parse: it records a table, and (adopt, and the document has one) takes
    /// nodes from the document's for the edit given.
    fn begin(&mut self, adopt: bool, prefix: usize, suf: usize, td: isize, bd: isize, new_n: usize, new_len: usize) {
        std::mem::swap(&mut self.tb, &mut self.ob);
        std::mem::swap(&mut self.th, &mut self.oh);
        self.adopt = adopt && self.ok; self.held = self.adopt; self.r_end = false;
        self.ok = false;
        self.prefix = prefix as isize; self.suf = suf as isize; self.td = td; self.bd = bd;
        self.r_sd = new_n as isize; self.r_sb = new_len as isize;
        self.tn = 0; self.ra = 0;
    }
    /// After it: an accepted parse's table is the document's (th cut to its rows: site_seek searches
    /// oh.len() rows; the nodes the edit reused are returned); a rejected one leaves the document none.
    fn end(&mut self, accepted: bool) -> usize {
        self.adopt = false;${REC_ROWS_RS ? `
        // (the caller marks a recovered tree's table: rec_tree)
        self.rec = false; self.rec_tree = false;` : ''}
        if !accepted { return 0; }
        self.th.truncate(self.tn); self.ok = true;
        self.n = self.r_sd; self.ln = self.r_sb; self.p = self.n as usize; self.s = self.p;
        self.ra
    }
${HOLD_FN_RS()}
    /// The document's rows as the entries Builder::validate_entries checks against the tree (their spans are the nodes').
    fn entry_metas<B: Builder<H = H>>(&self, b: &B, toks: &[Tok]) -> Vec<EntryMeta> {${ENTRY_MULTI_RS ? `
        // One per site row: a head row (kind 3) with its slot rows' count and span (first to last).
        let (mut out, mut sub) = (Vec::new(), 0usize);
        for i in 0..self.th.len() {
            let o = i * ${SITE_W}; let t = &self.tb[o..o + ${SITE_W}];
            if t[4] == 0 { assert!(t[5] & 3 == 1 && t[3] == 1, "slot row {}", i); sub += 1; continue; }
            let (kids, off, end) = if t[5] & 3 == 3 {
                assert!(t[3] as usize == sub + 1, "size of head row {}", i);
                for q in ((i - sub) * ${SITE_W}..o).step_by(${SITE_W}) { assert!(self.tb[q + 1] == t[1] && self.tb[q + 2] == t[2], "slot row of head row {}", i); }
                if sub == 0 { (0, 0, 0) } else { (sub as u32, b.span_of(self.th[i - sub], toks).0, b.span_of(self.th[i - 1], toks).1) }
            } else { assert!(sub == 0, "slot rows before row {}", i); let (off, end) = if t[5] & 3 == 1 { b.span_of(self.th[i], toks) } else { (0, 0) }; ((t[5] & 3) as u32, off, end) };
            out.push(EntryMeta { tok_start: t[0] as u32, tok_end: t[1] as u32, ext: t[2] as u32, off, end, kid_count: kids });
            sub = 0;
        }
        assert!(sub == 0, "slot rows after the last head row");
        out` : `
        (0..self.th.len()).map(|i| { let o = i * ${SITE_W}; let t = &self.tb[o..o + ${SITE_W}]; let (off, end) = if t[5] & 3 == 1 { b.span_of(self.th[i], toks) } else { (0, 0) }; EntryMeta { tok_start: t[0] as u32, tok_end: t[1] as u32, ext: t[2] as u32, off, end, kid_count: (t[5] & 3) as u32 } }).collect()`}
    }
}
`;
const HOLD_FN_RS = (): string => `    /// After a strict document's rejected parse (the nodes moved, iv, are back): keep the table; false: it cannot.
    fn hold(&mut self) -> bool {
        if !self.held || self.r_end { self.end(false); return false; }
        std::mem::swap(&mut self.tb, &mut self.ob);
        std::mem::swap(&mut self.th, &mut self.oh);
        self.adopt = false; self.ok = true;${REC_ROWS_RS ? ' self.rec = false;' : ''}
        true
    }`;
// Nested sites (rows in PRE-order, reuse-family.ts SITE_FNS), with or without an
// entry group above them. The table a parse fills (tb / th) and the one it reads (ob / oh) are two
// buffers: begin swaps them, so the table being filled is never the table being read.
const preSitesRuntimeRs = (ir: ParserIR, shared: SharedAlgorithms): string => `/// Reuse sites: a node a site made has a row (${SITE_W} ints: its tokens, the tokens its parse read, its
/// span, its key, its slot) and its handle. Rows are made only by the recording forms of the rules
/// (sparse_<Rule>: a document's parse, begin .. end); the plain forms, which every other parse runs,
/// make none. Rows are in PRE-order: a row's slot is taken when its site opens and filled when it
/// closes, its sub-rows are the size - 1 rows after it, and token start ascends with the row
/// (site_seek: one search finds the outermost row at a token). tn rows are alive: a recording-form
/// frame that undoes puts tn back to what it was when the frame opened, so the rows are those of the
/// site nodes built and not undone; where a longest match drops a beaten candidate and leaves its
/// nodes in the builder, the winner's rows move down over its rows (rows_down).
/// Between parses tb / th are the document's table (ok: its text has a tree); during a parse ob / oh
/// are the table before the edit (adopt: nodes may be taken from it) and prefix / suf / td / bd the
/// edit: the tokens kept before it, the first token after it, the token and text deltas; r_ga: the old
/// rows that start before the edit (reuse-family.ts site_zone: absolute; the rows after it relative to
/// the end); a row the parse makes from r_suf_tok on is relative to r_sd tokens and r_sb bytes; iv: the
/// blocks of old rows this edit shifted (site_shift), in order (its storage kept by the document: reserved
/// when its first table is made, cleared per edit); n / ln: what the table's rows after its edit are
/// relative to; p / s: how many tokens that text shares with the document's lists at the start and at the end; held: the parse had
/// a table to adopt from; r_end: an unlisted run was moved (hold).
/// r_hint: the old row after the last block adopted (site_seek starts there).${ENTRY_SITES_RS ? `
/// r_marked: the end of the furthest old block site_shift marked in this edit (site_adopt's rest).` : ''}
struct Sites<H> {
    tb: Vec<i32>, th: Vec<H>, tn: usize, ok: bool,
    adopt: bool, ob: Vec<i32>, oh: Vec<H>, prefix: isize, suf: isize, td: isize, bd: isize,
    r_hint: usize, r_ga: isize, r_suf_tok: isize, r_sd: isize, r_sb: isize, iv: Vec<i32>, n: isize, ln: isize, p: usize, s: usize, held: bool, r_end: bool,${ENTRY_SITES_RS ? ' r_marked: usize,' : ''}${REC_ROWS_RS ? `
    // (a recovery build: a total document's recovering parse records and adopts too) rec: a document's parse
    // runs (begin .. end: the recovering parse's en_rule calls the recording forms); rcv: its recovering parse
    // runs; ob_rec: the table read is a recovered tree's; rec_tree: the document's table is a recovered tree's;
    // rb: the re-binds open (no recording form is called under one)
    rec: bool, rcv: bool, ob_rec: bool, rec_tree: bool, rb: isize,` : ''}
}
impl<H: Copy> Sites<H> {
    fn new() -> Self { Sites { tb: Vec::new(), th: Vec::new(), tn: 0, ok: false, adopt: false, ob: Vec::new(), oh: Vec::new(), prefix: 0, suf: 0, td: 0, bd: 0, r_hint: 0, r_ga: 0, r_suf_tok: 1 << 30, r_sd: 0, r_sb: 0, iv: Vec::new(), n: 0, ln: 0, p: 0, s: 0, held: false, r_end: false${ENTRY_SITES_RS ? ', r_marked: 0' : ''}${REC_ROWS_RS ? ', rec: false, rcv: false, ob_rec: false, rec_tree: false, rb: 0' : ''} } }
    ${RS_INLINE}
    fn site_room(&mut self, rows: isize) {
        // (the test inlined, the growth not)
        if rows as usize * ${SITE_W} > self.tb.len() { self.site_grow(rows); }
    }
    #[cold]
    fn site_grow(&mut self, rows: isize) {
        // (an edit's own rows are few, or about as many as the document has: grown a second time, it has room for as many, but for no
        // more than eight times the rows it is grown for: end() lets a larger one go, and one that every edit grew and let go would cost each its whole length)
        let n = rows as usize * ${SITE_W}; let k = self.tb.len();
        let m = n + k / 2 + ${SITE_W * 64};
        self.tb.resize(if self.adopt && k > 0 { m.max(self.ob.len().min(8 * n)) } else { m }, 0);
    }
    ${RS_INLINE}
    fn site_suf(&self) -> isize { self.r_suf_tok }
    ${RS_INLINE}
    fn site_sd(&self) -> isize { self.r_sd }
    ${RS_INLINE}
    ${RS_INLINE}
    fn site_iv_len(&self) -> isize { (self.iv.len() >> 1) as isize }
    ${RS_INLINE}
    fn site_iv(&self, i: isize) -> isize { self.iv[i as usize] as isize }
    fn site_iv_ins(&mut self, i: isize, lo: isize, hi: isize) { let i = 2 * i as usize; self.iv.splice(i..i, [lo as i32, hi as i32]); }
    ${RS_INLINE}
    fn site_new(&self, i: isize) -> isize { self.tb[i as usize] as isize }
    ${RS_INLINE}
    fn site_new_set(&mut self, i: isize, x: isize) { self.tb[i as usize] = x as i32; }
    ${RS_INLINE}
    fn site_old(&self, i: isize) -> isize { self.ob[i as usize] as isize }
    ${RS_INLINE}
    fn site_old_set(&mut self, i: isize, x: isize) { self.ob[i as usize] = x as i32; }
    ${RS_INLINE}
    fn site_iv_cut(&mut self, n: isize) { self.iv.truncate(2 * n as usize); }
    // The document's table changed in place (reuse-family.ts site_commit), its handles with it: ob as long as its storage, oh its rows.
    fn site_old_room(&mut self, rows: isize) {
        let n = rows as usize * ${SITE_W};
        if n > self.ob.len() { let m = n + self.ob.len() / 2; self.ob.resize(m, 0); }
        // (every new place is written before the table is read: a handle to fill them with)
        if rows as usize > self.oh.len() { let h = self.th[0]; self.oh.resize(rows as usize, h); }
    }
    fn site_old_move(&mut self, from: isize, to: isize, rows: isize) {
        let (f, t, n) = (from as usize, to as usize, rows as usize);
        self.ob.copy_within(f * ${SITE_W}..(f + n) * ${SITE_W}, t * ${SITE_W});
        self.oh.copy_within(f..f + n, t);
    }
    fn site_keep(&mut self, i: isize, at: isize, n: isize) {
        let (q, o, n) = (i as usize, at as usize, n as usize);
        self.ob[o * ${SITE_W}..(o + n) * ${SITE_W}].copy_from_slice(&self.tb[q * ${SITE_W}..(q + n) * ${SITE_W}]);
        self.oh[o..o + n].copy_from_slice(&self.th[q..q + n]);
    }
    fn site_old_end(&mut self, rows: isize) { self.oh.truncate(rows as usize); }
${shared.siteFamily(ir, undefined, rsNeed('rows_down') || REC_ROWS_RS ? [] : ['siteMove']).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}${rsNeed('rows_down') || REC_ROWS_RS ? `
    /// Rows mid.. (to the table's end) move down to lo, over the rows lo..mid of a candidate they beat
    /// (a recording longest match).
    fn rows_down(&mut self, lo: usize, mid: usize) {
        if mid == lo { return; }
        let hi = self.tn;
        if hi > mid { self.site_move(lo as isize, mid as isize, hi as isize); self.th.copy_within(mid..hi, lo); }
        self.tn = lo + hi - mid;
    }` : ''}
    /// Before a document's parse: it records a table, and (adopt, and the document has one) takes
    /// nodes from the document's for the edit given.
    fn begin(&mut self, adopt: bool, prefix: usize, suf: usize, td: isize, bd: isize, new_n: usize, new_len: usize) {
        std::mem::swap(&mut self.tb, &mut self.ob);
        std::mem::swap(&mut self.th, &mut self.oh);
        self.adopt = adopt && self.ok; self.held = self.adopt; self.r_end = false;
        self.ok = false;
        self.prefix = prefix as isize; self.suf = suf as isize; self.td = td; self.bd = bd;
        self.r_suf_tok = 1 << 30; self.r_sd = new_n as isize; self.r_sb = new_len as isize;
        // (iv's first storage, as Go's and TS's: once per document, with its first table; this Sites is the
        // document's, moved into the parser by value per edit, so an array inside it would be copied each time)
        if self.iv.capacity() == 0 { self.iv.reserve(512); }
        self.iv.clear();
        if self.adopt {
            let (rows, old_n, old_suf) = (self.oh.len() as isize, new_n as isize - td, suf as isize - td);
            self.site_zone(rows, prefix as isize, old_suf, old_n);
            self.r_ga = self.site_at(rows, prefix as isize, old_n); self.r_suf_tok = suf as isize;
        }
        self.tn = 0; self.r_hint = 0;${ENTRY_SITES_RS ? ' self.r_marked = 0;' : ''}${REC_ROWS_RS ? `
        self.rec = true; self.rcv = false; self.ob_rec = self.rec_tree; self.rb = 0;` : ''}
    }
    /// After it: an accepted parse's table is the document's (th cut to its rows: site_seek searches
    /// oh.len() rows; the nodes the edit reused are returned): the table it adopted from, changed in place, or its
    /// own; a rejected one leaves the document none.
    fn end(&mut self, accepted: bool) -> usize {
        self.adopt = false;${REC_ROWS_RS ? `
        // (the caller marks a recovered tree's table: rec_tree)
        self.rec = false; self.rec_tree = false;` : ''}
        if !accepted { return 0; }
        self.ok = true;
        self.n = self.r_sd; self.ln = self.r_sb; self.p = self.n as usize; self.s = self.p;
        let kept = if self.held { self.site_commit(self.tn as isize) as usize } else { 0 };
        if kept == 0 { self.th.truncate(self.tn); return 0; }
        std::mem::swap(&mut self.tb, &mut self.ob);
        std::mem::swap(&mut self.th, &mut self.oh);
        // (one the first edit in a long expression filled, and the next ones do not need, is let go)
        if self.ob.len() > ${SITE_W * 8} * (self.tn + 64) { self.ob = Vec::new(); self.oh = Vec::new(); }
        kept
    }
${HOLD_FN_RS()}
}
/// validate: the document's rows against its tree, before an edit's parse. Every row: its tokens and
/// look, its size, its sub-rows (the rows after it) inside the row around them; a row with a node
/// (kind 1): the node's tokens and span the row's (through the builder). The outermost rows: ${ENTRY_SITES_RS ? `the entry
/// group's (row id ${ENTRY_GID}), partitioning the tokens in order, handed to the builder as the entry
/// list (Builder::validate_entries: CstBuilder checks them against the root's children).` : 'in token order.'}
/// rows_abs: a copy of a table's rows with every position absolute (validate; reuse-family.ts: a row whose
/// start is negative holds its positions relative to the end, n tokens). It checks that the
/// absolute rows come before the relative ones (site_seek's unsigned search relies on it).
fn rows_abs(tb: &[i32], rows: usize, n: isize) -> Vec<i32> {
    let mut out = tb[..rows * ${SITE_W}].to_vec();
    let mut rel = false;
    for o in (0..out.len()).step_by(${SITE_W}) {
        if out[o] < 0 { rel = true; for f in 0..3 { out[o + f] += n as i32; } }
        else { assert!(!rel, "row {}: an absolute row after a relative one", o / ${SITE_W}); }
    }
    out
}
fn assert_rows_vs_nodes<B: Builder>(b: &B, ${ENTRY_SITES_RS ? 'toks: &[Tok], ' : ''}tb: &[i32], th: &[B::H], n: isize${ENTRY_SITES_RS ? ', root: B::H' : ''}) {
    let rows = th.len();
    let tb = &rows_abs(tb, rows, n)[..];
    let mut open: Vec<usize> = Vec::new();
    let mut prev_end = 0i32;${ENTRY_SITES_RS ? `
    // (not named entries: test/bench-rust-profile/patch-count.ts reads that name as the old Parser field)
    let mut ents: Vec<EntryMeta> = Vec::new();` : ''}
    for i in 0..rows {
        let o = i * ${SITE_W};
        let t = &tb[o..o + ${SITE_W}];
        let size = t[3] as usize;
        while let Some(&q) = open.last() { if i >= q + tb[q * ${SITE_W} + 3] as usize { open.pop(); } else { break; } }
        assert!(t[0] < t[1] && t[2] >= t[1], "tok span row {}", i);
        assert!(size >= 1 && i + size <= rows && t[5] & 3 <= 1 && (t[5] & 3 == 1 || size == 1), "size row {}", i);
        if t[5] & 3 == 1 {
            let (ts, te) = b.tok_range(th[i]);
            assert!(ts as i32 == t[0] && te as i32 == t[1], "span row {}", i);
        }
        if let Some(&q) = open.last() {
            let p = &tb[q * ${SITE_W}..q * ${SITE_W} + ${SITE_W}];
            assert!(t[0] >= p[0] && t[1] <= p[1] && t[2] <= p[2] && i + size <= q + p[3] as usize${ENTRY_SITES_RS ? ` && t[4] & ${(1 << SITE_WORD_SHIFT) - 1} != ${ENTRY_GID}` : ''}, "sub-row {} outside row {}", i, q);
        } else {${ENTRY_SITES_RS ? `
            assert!(t[4] & ${(1 << SITE_WORD_SHIFT) - 1} == ${ENTRY_GID} && t[0] == prev_end, "entry row {}", i);
            let (off, end) = if t[5] & 3 == 1 { b.span_of(th[i], toks) } else { (0, 0) };
            ents.push(EntryMeta { tok_start: t[0] as u32, tok_end: t[1] as u32, ext: t[2] as u32, off, end, kid_count: (t[5] & 3) as u32 });` : `
            assert!(t[0] >= prev_end, "row {} before the row ahead of it", i);`}
            prev_end = t[1];
        }
        open.push(i);
    }${ENTRY_SITES_RS ? `
    b.validate_entries(&ents, root, toks);` : ''}
}
`;
// validate: the document's rows against its tree before an edit's parse (a flat entry table: its
// entries, Builder::validate_entries; nested rows: assert_rows_vs_nodes).
// (they are checked over the tokens before the edit, `old_tk`: the relex has taken the document's; rowToksRs)
const rowCheckRs = (b: string, toks = '&old_tk'): string => `if self.validate && self.st.ok { if let Some(${FLAT_RS || ENTRY_SITES_RS ? 'r' : '_'}) = old_root { ${FLAT_RS ? `${b}.validate_entries(&self.st.entry_metas(&${b}, ${toks}), r, ${toks});` : `assert_rows_vs_nodes(&${b}, ${ENTRY_SITES_RS ? `${toks}, ` : ''}&self.st.tb, &self.st.th, self.st.n${ENTRY_SITES_RS ? ', r' : ''});`} } }`;
// Whether rowCheckRs reads old_tk, for the byte span of an entry's node: a copy of the tokens before the edit, made only with validation.
const rowToksRs = (): boolean => sitesRs() && (FLAT_RS || ENTRY_SITES_RS);
// The parser's side: a site's call of a rule (from a recording form), or an entry group's iteration.
const siteFnsRs = (): string => (FLAT_RS ? entrySiteFnsRs() : preSiteFnsRs());
// A row's slot is what the iteration left on the child list: one handle (kind 1), or none when the
// builder dropped the node (kind 0: the row adopts nothing but its tokens); its span the builder's
// (span_of). After the edit an adopted handle is the builder's shift of it (a document records only
// over a builder that shifts: B::SUPPORTS_SHIFT).
const entrySiteFnsRs = (): string => `
    /// One iteration of the entry repetition (f) from the position, in a document's parse: the old row
    /// that starts here adopted with the run of rows after it, or the iteration parsed and its row
    /// made (an iteration that consumed nothing has none); the look extent folded back.
    fn site_iter(&mut self, f: fn(&mut Self) -> bool, rid: isize) -> bool {
        if self.st.adopt {
            let (rows, prefix, suf, td) = (self.st.oh.len() as isize, self.st.prefix, self.st.suf, self.st.td);
            let r = self.st.site_seek(rows, self.pos as isize, rid, prefix, suf, td);
            if r >= 0 { self.site_adopt_run(r, rid); return true; }
        }
        let s0 = self.pos; let sb = self.scratch.len();
        let mut sv = self.max_look; if self.peek_end > sv { sv = self.peek_end; }
        self.look_reset();
        let ok = f(self);
        let mut ext = self.look_end(); if self.pos > ext { ext = self.pos; }
        if ok && self.pos > s0 {
            let (h, kind) = match self.scratch.len() - sb {
                0 => (B::dummy_h(), 0),
                1 => (self.scratch[sb], 1),
${ENTRY_MULTI_RS ? `                // n slot rows (row id 0; the builder's handles are opaque: a slot row starts where its
                // head does), then the iteration's head row (kind 3, size n + 1)
                n => {
                    for j in sb..sb + n {
                        let h = self.scratch[j];
                        let at = self.st.tn;
                        self.st.site_row(at as isize, s0 as isize, self.pos as isize, ext as isize, 1, 0, 1);
                        self.st.th.truncate(at); self.st.th.push(h);
                        self.st.tn = at + 1;
                    }
                    (B::dummy_h(), 3)
                }` : `                n => panic!("reuse site: an iteration of the entry repetition left {} children, not one", n),`}
            };
            let at = self.st.tn;
            self.st.site_row(at as isize, s0 as isize, self.pos as isize, ext as isize, ${ENTRY_MULTI_RS ? `if kind == 3 { (self.scratch.len() - sb + 1) as isize } else { 1 }` : '1'}, rid, kind);
            self.st.th.truncate(at); self.st.th.push(h);
            self.st.tn = at + 1;
        }
        self.max_look = if ext > sv { ext } else { sv };
        ok
    }
    /// The run of old rows from r (site_run: how many) taken as the iterations from the position: the
    /// rows copied as one block, their handles pushed, the position after the last. After the edit
    /// each handle is the builder's shift of it, and the run is the rest of the text. An entry row is
    /// adopted at most once in an edit and never dropped again (the entry repetition never goes back
    /// over an iteration).
    fn site_adopt_run(&mut self, r: isize, rid: isize) {
        let (rows, prefix) = (self.st.oh.len() as isize, self.st.prefix);
        let count = self.st.site_run(rows, r, self.pos as isize, rid, prefix) as usize;
        let tn = self.st.tn;
        let (td, bd) = if self.pos as isize >= prefix { (self.st.td, self.st.bd) } else { (0, 0) };
        if td != 0 || bd != 0 { self.st.r_end = true; }
        self.st.site_take_run(r, tn as isize, count as isize, td);
        self.st.th.truncate(tn);
        let mut look = self.max_look;
        for i in 0..count {
            let q = (tn + i) * ${SITE_W};
            let e = self.st.tb[q + 2] as usize; if e > look { look = e; }
            let mut h = self.st.oh[r as usize + i];${ENTRY_MULTI_RS ? `
            // (a head row's children are the slot rows before it; a slot row is no node of the count)
            if self.st.tb[q + 4] != 0 { self.st.ra += 1; }
            if self.st.tb[q + 5] & 3 == 1 {` : `
            if self.st.tb[q + 5] & 3 != 0 {`}
                if td != 0 || bd != 0 { h = self.b.shift(h, bd, td); }
                self.scratch.push(h);
            }
            self.st.th.push(h);
        }
        self.max_look = look;
        self.st.tn = tn + count;${ENTRY_MULTI_RS ? '' : `
        self.st.ra += count;`}
        self.pos = (self.st.tb[(tn + count) * ${SITE_W} - ${SITE_W - 1}] as usize).min(self.toks.len());   // (Toks: a row's end is from a table)
    }`;
// Nested sites in PRE-order (the parser's side of preSitesRuntimeRs): one site function for a rule's
// call at a site and, in an entry group, for an iteration of the entry repetition (row id ENTRY_GID).
// A slot is what the call left on the child list: one handle (kind 1), or none when the builder
// dropped the node (kind 0: the row keeps its tokens, adopted it pushes nothing; the rows under it
// are cut). After the edit an adopted handle is the builder's shift of it (a document records only
// over a builder that shifts: B::SUPPORTS_SHIFT).
const preSiteFnsRs = (): string => `
    /// A site's call f of row id rid (a rule's recording form; in an entry group one iteration of the
    /// entry repetition): the old row that starts here adopted (run: the site is a repetition's whole
    /// body, and the rows of the iterations after it with it), else the call, its node's row made (an
    /// empty node has none: nothing of it could be adopted); the look extent folded back.
    fn site(&mut self, f: fn(&mut Self) -> bool, rid: isize, run: bool) -> bool {${SITE_WORD_RS ? `
        // (the row's key: the row id and the context word the node is parsed under: its parse reads it)
        let rid = rid | (self.ctx as isize) << ${SITE_WORD_SHIFT};` : ''}
        if self.st.adopt {
            let (rows, prefix, suf, hint) = (self.st.oh.len() as isize, self.st.prefix, self.st.suf, self.st.r_hint as isize);
            let r = self.st.site_seek(rows, self.pos as isize, rid, prefix, suf, hint);
            if r >= 0 && self.site_adopt(r as usize, rid, run${REC_ROWS_RS ? ', isize::MAX, -1' : ''}) { return true; }
        }
        let s0 = self.pos; let sb = self.scratch.len(); let tn0 = self.st.tn;
        let mut sv = self.max_look; if self.peek_end > sv { sv = self.peek_end; }
${HOLD_RS ? '        let sm = self.tr.lg.len();\n' : ''}        self.look_reset();
        // (the node's row is slot tn0: taken now, filled below; the rows its parse makes follow it.
        // dup: the site call around this one started at this token: no row, site_seek could not find it.
        // An open slot holds s0 absolute (site_row writes the row as the table holds it at close), a closed
        // row its start as the table holds it: the row before is read as a start (a relative one, < 0, plus
        // the token count))
        // (z >> 31 is -1 for a relative start, 0 for an absolute one: no branch on the zone)
        let dup = tn0 > 0 && { let z = self.st.tb[(tn0 - 1) * ${SITE_W}]; z as isize + (self.st.r_sd & (z >> 31) as isize) == s0 as isize };
        if !dup {
            self.st.th.truncate(tn0); self.st.th.push(B::dummy_h());
            self.st.site_room(tn0 as isize + 1); self.st.tb[tn0 * ${SITE_W}] = s0 as i32;
            self.st.tn = tn0 + 1;
        }
        // The nesting limit (target-ts.ts _site): the call gets the levels left, R, in DEPTH_QUANT steps;
        // the budget it ends with bounds the levels it reached (hq steps: the row's flags).
        let (b0, rr) = (self.bud, self.bud + self.room);
        if self.deep_at < 0 { let nb = if rr < ${DEPTH_QUANT} { rr } else { ${DEPTH_QUANT} }; self.bud = nb; self.room = rr - nb; }
        let ok = f(self);
        let mut hq = 0isize;
        if self.deep_at < 0 { let h = self.bud; hq = (h + ${DEPTH_QUANT - 1}) >> ${Math.log2(DEPTH_QUANT)}; let nb = if h > b0 { h } else { b0 }; self.bud = nb; self.room = rr - nb; }
        let mut ext = self.look_end(); if self.pos > ext { ext = self.pos; }${SITE_TF_RS ? `
        // Nor has a node whose parse noted a refused template piece (tf at or past its first token)
        // that is the farthest token it examined (ext <= tf + 1): only then can the register decide
        // reject_diag, which an adopting run would miss (docs/REGIONS.md, the refused-piece rule).` : ''}
        if dup {
            if !(ok && self.pos > s0${SITE_TF_RS ? ' && (self.tf < s0 as isize || self.tf + 1 < ext as isize)' : ''} && self.scratch.len() - sb == 1) { self.st.tn = tn0; self.st.th.truncate(tn0); }
        } else if ok && self.pos > s0${SITE_TF_RS ? ' && (self.tf < s0 as isize || self.tf + 1 < ext as isize)' : ''} {
            let (h, kind) = match self.scratch.len() - sb {
                0 => { self.st.tn = tn0 + 1; (B::dummy_h(), 0) }
                1 => (self.scratch[sb], 1),
                n => panic!("reuse site: the call left {} children, not one node", n),
            };
            let size = self.st.tn - tn0;
            self.st.site_row(tn0 as isize, s0 as isize, self.pos as isize, ext as isize, size as isize, rid, kind | hq << 2);
            self.st.th[tn0] = h;
        } else { self.st.tn = tn0; }
${HOLD_RS ? '        if self.tr.lg.len() > sm { sv = self.look_map(sm as isize, sv as isize) as _; }\n' : ''}        self.max_look = if ext > sv { ext } else { sv };
        ok
    }
    /// Old row r taken as the node at the position, and with it (run) the rows of the iterations after
    /// it for as long as the site would adopt each: the next row (the row after r's sub-rows) starts
    /// where the one before ends, has the site's key and passes site_seek's tests. The rows are one slot
    /// of the parse's table (site_take_rows), each block's node pushed, the position after the last. After the
    /// edit each node is moved in place (site_shift: once per edit; a row it refuses ends the run, and is
    /// parsed when it is the first).${ENTRY_SITES_RS ? `
    /// An entry run needs no test per iteration where no row of it was shifted:
    ///  before the edit, it ends at the first iteration (its sub-rows need no test) whose parse read past the prefix:
    ///  a sub-row's look lies inside its row's (validate: assert_rows_vs_nodes), so that row is an
    ///  iteration's; the iterations follow one another and share the key (the context word is the
    ///  entry rule's in every iteration: a context change is scoped to the call that makes it);
    ///  rest: after the edit, when no old row from r on was shifted in this edit (r_marked): the new
    ///  tokens from here are the old ones from row r and an iteration's parse depends on nothing
    ///  before its first token, so every row from r on is taken. The run is listed as one block (site_shift):
    ///  the parse can still be refused, past the nesting limit, and the recovering parse then adopts these rows
    ///  again.` : ''}
    /// Each block's node is pushed as the run passes it (a block without one, kind 0, pushes none).
    fn site_adopt(&mut self, r: usize, rid: isize, run: bool${REC_ROWS_RS ? ', lim: isize, set: isize' : ''}) -> bool {
        // (a run before the edit stays in the rows that start before it, r_ga; after it the rows are relative
        // to the end: sd added)
        let suf = self.pos as isize >= self.st.suf;
        let (rows, prefix, sd) = (if suf { self.st.oh.len() } else { self.st.r_ga as usize }, self.st.prefix, if suf { self.st.r_sd } else { 0 });
        let moved = suf && (self.st.td != 0 || self.st.bd != 0);
        let (td, bd) = if moved { (self.st.td, self.st.bd) } else { (0, 0) };${ENTRY_SITES_RS ? `${REC_ROWS_RS ? `
        // (the recovering parse runs, or the old table is a recovered tree's: an attempt may be undone and its
        // rows adopted again, and a recovered tree's top rows are not all entry rows that partition the tokens:
        // an entry run then needs every test, and no row is final where it is adopted: end counts the table)
        let plain = !self.st.rcv && !self.st.ob_rec;` : ''}
        let rest = ${REC_ROWS_RS ? 'plain && ' : ''}suf && rid == ${ENTRY_GID} && self.st.r_marked <= r;` : ''}
        // (end: the last iteration's end; ext: the furthest look; the rows' coordinates; each block's node
        // pushed as it passes: a block without one (kind 0) pushes none)
        let (mut e, mut end, mut ext) = (r, 0i32, i32::MIN);
        // (the nesting limit: a row is adopted where its call's reach, hm steps at most, fits the levels left.
        // Rust keeps the multiply-and-compare, not the TS / Go masked compare (DEPTH_ROW_MASK): the same
        // test, but under LLVM's register assignment of this function the masked form measured +51
        // instructions per adoption more (Callgrind, profile run 48999738277, html-strict session))
        let (rr, mut hm) = (self.bud + self.room, 0isize);
        ${ENTRY_SITES_RS ? `if ${REC_ROWS_RS ? 'plain && ' : ''}rid == ${ENTRY_GID} && !suf {
            while e < rows {
                let o = e * ${SITE_W};
                let (x, size, f) = (self.st.ob[o + 2], self.st.ob[o + 3], self.st.ob[o + 5]);
                if e != r && x as isize > prefix { break; }
                if x > ext { ext = x; }
                if f & 3 == 1 { self.scratch.push(self.st.oh[e]); }
                end = self.st.ob[o + 1];
                e += size as usize;
            }
        } else if rest {
            // (the rest: its look read from the blocks' first rows, a sub-row's look inside its row's)
            if moved { self.st.r_end = true; let at = self.st.site_iv_len(); self.st.site_iv_ins(at, r as isize, rows as isize); self.st.r_marked = rows; }
            while e < rows {
                let o = e * ${SITE_W};
                let (x, size, f) = (self.st.ob[o + 2], self.st.ob[o + 3], self.st.ob[o + 5]);
                if x > ext { ext = x; }
                if f & 3 == 1 {
                    let h = if moved { let h = self.b.shift(self.st.oh[e], bd, td); self.st.oh[e] = h; h } else { self.st.oh[e] };
                    self.scratch.push(h);
                }
                end = self.st.ob[o + 1];
                e += size as usize;
            }
        } else ` : ''}{
            while e < rows {
                let o = e * ${SITE_W};
                let (s, en, x, size, key) = (self.st.ob[o], self.st.ob[o + 1], self.st.ob[o + 2], self.st.ob[o + 3], self.st.ob[o + 4]);
                if e != r && (s != end || key as isize != rid || (!suf && x as isize > prefix)) { break; }
                let hq = (self.st.ob[o + 5] >> 2 & 31) as isize;
                if hq * ${DEPTH_QUANT} > rr { break; }
                if hq > hm { hm = hq; }${REC_ROWS_RS ? `
                // (a block run of the recovering parse, en_run: the row's look ends more than 2 tokens before the
                // bar lim, and its first token is in the repetition's guard set)
                if lim != isize::MAX || set >= 0 {
                    let dl = sd;
                    if x as isize + dl + 2 >= lim { break; }
                    if set >= 0 {
                        let t = self.toks[(s as isize + dl) as usize];
                        let k = set as usize;
                        if (TOKEN_SETS[t.lid as usize][k >> 5] | TOKEN_SETS[TOKEN_SET_KID + t.kid as usize][k >> 5]) & (1 << (k & 31)) == 0 { break; }
                    }
                }` : ''}
                if moved {
                    let how = self.st.site_shift(e as isize);
                    if how < 0 { break; }
                    if how > 0 {
                        if self.st.ob[o + 5] & 3 == 1 { let h = self.b.shift(self.st.oh[e], bd, td); self.st.oh[e] = h; }${ENTRY_SITES_RS ? `
                        if e + size as usize > self.st.r_marked { self.st.r_marked = e + size as usize; }` : ''}
                    }
                }
                if x > ext { ext = x; }
                if self.st.ob[o + 5] & 3 == 1 { self.scratch.push(self.st.oh[e]); }
                end = en;
                e += size as usize;
                if !run { break; }
            }
        }
        if e == r { return false; }
        if hm * ${DEPTH_QUANT} > self.bud { self.room -= hm * ${DEPTH_QUANT} - self.bud; self.bud = hm * ${DEPTH_QUANT}; }
        let tn = self.st.tn;
        self.st.site_take_rows(r as isize, tn as isize, (e - r) as isize);
        // (a run's slot has a handle, as every slot: th is as long as the table; nothing reads it)
        self.st.th.truncate(tn); self.st.th.push(B::dummy_h());
        let (look, last) = (ext as isize + sd, end as isize + sd);
        if look > self.max_look as isize { self.max_look = look as usize; }
        self.pos = (last as usize).min(self.toks.len()); self.st.tn = tn + 1; self.st.r_hint = e;
        true
    }`;
// ── The two frames of a construct that may have to undo what it tried ──
// Every one is printed by one of these, so what a frame costs in the output is decided here.
// The checkpoint (position, scratch length, builder checkpoint) taken over the parser `p`, and the
// undo back to it.
// The calls this parser keeps (kept-calls.ts), null: none; what each id runs, over `self`. A call's key: its id (odd: it leaves no node) above the
// six bits of a binding power. A frame that may have read one counts what it goes back over (candmemo.algo.ts wentBack).
let KEPT_RS: (KeptCalls & { runs: string[]; alone: boolean }) | null = null;
const wentRs = (went: boolean, p: string, at: string): string => (went && KEPT_RS ? `${p}.went_back(${at}); ` : '');
// The builder taken back to a checkpoint, never before a node that is kept.
const restoreRs = (p: string, ck: string): string => (KEPT_RS ? `${p}.restore(${ck})` : `${p}.b.restore(${ck})`);
// (a led's: a call out of line, since the operator loop around it is the hottest code there is and its registers are few)
const wentLedRs = (went: boolean): string => (went && KEPT_RS ? `self.${rsLib('went_led')}(led_save); ` : '');
// The first key of a kept call, null: not kept.
function keyRs(to: CallTo): number | null {
  const k = keptCall(KEPT_RS, to);
  if (k === null) return null;
  const { kind, rule, recognized, site } = k.run;
  KEPT_RS!.runs[k.id] = kind === 'rule' ? `self.${recognized ? 'rec' : 'parse'}_${rule}()`
    : `${kind === 'power' ? `self.${rule}_bp((k & ${OP_ROW.bpMask}) as i64)` : `self.match_template${kind === 'cooked' ? '_ck' : ''}(${site}, Parser::parse_${rule})`}${recognized ? '.is_some()' : ''}`;
  return k.key;
}
const keyOfRs = (on: true | undefined, kind: CallKind, rule: string, site?: number): string | null => { const k = on === undefined ? null : keyRs({ kind, rule, recognized: false, bp: 0, site }); return k === null ? null : `${k}`; };
const KEPT_HERE = '\n// (kept calls)';   // where keptRuntimeRs is put, once every rule that makes a call is printed
// What candmemo.algo.ts KEPT CALLS asks of the parser. The nodes of the records are the parser's, not the store's, which outlives it.
function keptRuntimeRs(ir: ParserIR): string {
  const K = KEPT_RS;
  if (K === null) return '';
  const S = Math.log2(OP_ROW.bpMask + 1), state = rsNeed('pratt_state');
  return `
    /// call_run runs a kept call (kept-calls.ts) by its key, its node in \`kn\`; \`kh\`: the nodes of the records.
    fn call_run(&mut self, k: isize) -> bool {
        match k >> ${S} {
${K.runs.flatMap((x, id) => (x === undefined ? [] : [`            ${id} => ${id & 1 ? x : `{ let r = ${x}; self.kn = r; r.is_some() }`},\n`])).join('')}            _ => false,
        }
    }
    fn call_keep(&mut self, r: isize, ok: bool) -> isize {
        if ok && ((self.cfm_r_get(r, 1) - ${ir.failMemo.n}) >> ${S}) & 1 == 0 {
            if self.kh.len() <= r as usize { self.kh.resize(r as usize + 1, None); }
            self.kh[r as usize] = self.kn;
            self.ko_ck = self.b.checkpoint();
        }
        ok as isize${state ? ' | (self.capped as isize) << 1 | (self.form as isize) << 2' : ''}
    }
    fn call_take(&mut self, r: isize, f: isize) -> bool {
${state ? '        self.capped = f & 2 != 0; self.form = (f >> 2) as u8;\n' : ''}        if f & 1 == 0 { return false; }
        if let Some(n) = self.kh.get(r as usize) { self.kn = *n; }
        true
    }
    fn call_drop(&mut self) {}
    /// A kept call whose budget is spent, its node pushed; call_n: its node.
    #[cold] #[inline(never)]
    fn call_b(&mut self, k: isize) -> bool {
        if !self.cfm_call(k) { return false; }
        if (k >> ${S}) & 1 == 0 { if let Some(n) = self.kn { if n.present { self.scratch.push(n.h); } } }
        true
    }
    #[cold] #[inline(never)]
    #[allow(dead_code)]
    fn call_n(&mut self, k: isize) -> Option<Spanned<B::H>> { if self.cfm_call(k) { self.kn } else { None } }
    ${RS_INLINE}
    #[allow(dead_code)]
    fn enter_kept(&mut self) -> bool { self.bud -= 1; self.bud >= 0 }${rsNeed('went_led') ? '\n    #[cold] #[inline(never)]\n    fn went_led(&mut self, sp: usize) { self.went_back(sp) }' : ''}
    ${RS_INLINE}
    fn restore(&mut self, ck: (usize, usize)) { self.b.restore((ck.0.max(self.ko_ck.0), ck.1.max(self.ko_ck.1))) }`;
}
const ckptRs = (p: string) => `let m = ${p}.${rsLib('mark')}();`;
// Whether the library being printed has reuse sites (parser-ir.ts SitePlan; a shape emission prints
// none). The rules that can make a row (Forms.siteRules, SITE_FORMS_RS) are then printed a second
// time in RECORDING form (`sparse_<Rule>`, `sub_<id>_s`), which a document's parse runs. Only there
// the table's length `st.tn` exists for the frames: each recording-form frame that undoes keeps it
// in a local and puts it back where it undoes (an rd rule's frame `tn`; a mark's frame `tm`: a
// branch, a commit, a full-mark body, a longest suffix). Mark, mark / reset and every plain-form
// function are those of a grammar without sites: a parse without a document pays nothing for them.
// (No site grammar has a Pratt rule: planSites; a Pratt rule has no recording form.)
let SITES_RS = false;
// Whether a node without a token can be a child of the module's trees (Node::void): ParserIR.voids, or its recovery.
let VOIDS_RS = false;
// An entry group (SitePlan.entry): the sites are the iterations of the entry repetition and the
// entry rule alone has a recording form (`sparse_<Entry>`, its repetition's body a site: site_iter);
// its callees are called in their plain form. Nested sites or an entry group, never both.
let ENTRY_SITES_RS = false;
// The grammar's goals (ParserIR.goals; docs/GRAMMAR.md "Goals"): the Goal enum and the entries that take one
// (parse_with_goal, Doc::new_with_goal, parse_total_goal, TotalDoc::new_goal) are printed only for a grammar that
// declares goals; G(s) is s for such a grammar and '' (or f) for every other, whose emission is unchanged.
let GOALS_RS = false, GOAL_CTX_RS = 0;
const G = (s: string, f = ''): string => (GOALS_RS ? s : f);
function goalsRs(ir: ParserIR): string {
  const gs = ir.goals!;
  return `/// A goal the grammar declares: the context a parse begins in (None: the entry's reading).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Goal { ${gs.map((g, i) => `${g.name[0]!.toUpperCase()}${g.name.slice(1)}${i === 0 ? ' = 1' : ''}`).join(', ')} }
// each goal's word (parser-ir.ts ParserIR.goals), by \`Goal as usize\`
const GOAL_WORDS: [u8; ${gs.length + 1}] = [0, ${gs.map((g) => g.word).join(', ')}];
fn goal_word(g: Option<Goal>) -> u8 { g.map_or(0, |g| GOAL_WORDS[g as usize]) }
`;
}
// The entries a parse can begin at beside the grammar's (ParserIR.entries): the Entry enum and parse_with_entry, likewise; EN as G.
let ENTRIES_RS = false;
const EN = (s: string, f = ''): string => (ENTRIES_RS ? s : f);
function entriesRs(ir: ParserIR): string {
  const [main, ...rest] = entryNames(ir);
  return `/// A rule parse_with_entry can begin at: the text is then one such rule (${main}: the grammar's entry).
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Entry { #[default] ${[main, ...rest].join(', ')} }
`;
}
function entryRootRs(ir: ParserIR): string {
  const [main, ...rest] = entryNames(ir);
  return `    fn parse_entry(&mut self, e: Entry) -> ${rsRuleTy()} {
        match e {
            Entry::${main} => self.parse_${ir.entry}(),
${ir.entries!.map((x, i) => `            Entry::${rest[i]} => self.parse_${x}(),\n`).join('')}        }
    }
`;
}
// An entry group whose iteration can leave other than one child (EntryGroup.multi: plan B): head rows and slot rows.
let ENTRY_MULTI_RS = false;
// An entry group without nested sites (plan B, or no rule qualifies): its flat table (entrySitesRuntimeRs).
let FLAT_RS = false;
// Rows are keyed by the context word (SitePlan.word): key = row id | ctx << SITE_WORD_SHIFT.
let SITE_WORD_RS = false;
// A total parser of a grammar with a `cooked` template and nested sites: no row while the refused-piece register is past the row's first token.
let SITE_TF_RS = false;
let SITE_FORMS_RS: { rules: Set<string>; shared: boolean[] } = { rules: new Set(), shared: [] };
let SITE_PRATT_RS = new Set<string>();
// (target-ts.ts onEditTs: what stands below an operator rule records in an edit's parse only)
const onEditRs = (recv: string, plain: string, rec: string): string => `(if ${recv}.st.held { ${rec} } else { ${plain} })`;
// The recovering parse of a total document records and adopts too (docs/REGIONS.md "Reuse in a broken text"): a
// recovery build of a grammar with nested sites (not a multi-slot entry group: its flat table records nothing
// while recovering, owed there as in the TypeScript target).
let REC_ROWS_RS = false;
// Whether a total document asks parse()'s verdict of a text whose raw body the total lex cut after the total parse (judgesGo in target-go.ts).
const judgesRs = (ir: ParserIR, shared: SharedAlgorithms): boolean => REC_ROWS_RS && !ir.slash && shared.hasCut(ir);
// A total document keeps a broken text's whole tree over an edit that leaves its tokens as they were (relex-family.ts relexHeld).
let STAY_RS = false;
// (target-ts.ts HOLD)
let HOLD_RS = false;
// A total document reads parse()'s verdict of a broken text from its first wrong token on (relex-family.ts relexStrict).
let PART_RS = false;
// The entry repetition's iteration body (entryStepsRs), which the recovering parse's en_iter runs through site.
let ENTRY_ITER_RS = '';
// The rules that can read a slash (slashReaders).
let SLASH_RULES_RS: ReadonlySet<string> = new Set();
const sitesRs = (): boolean => SITES_RS && !SHAPE_RS;
const entrySitesRs = (): boolean => ENTRY_SITES_RS && sitesRs();
const undoRs = (p: string) => `${p}.reset(m);`;
// BRANCH frame: one branch of an ordered choice (`alt`), over `p`: it returns true from the
// choice when the branch matched, and undoes it when it did not (recognized, `r`: the position only).
// A branch that fails clean (Step.clean) has nothing to undo: no frame.
const branchRs = (cond: string, r = false, clean = false, rec = false, went = false) => clean ? `{ if ${cond} { return true; } }` : r
  ? `{ let sp = p.pos; if ${cond} { return true; } ${wentRs(went, 'p', 'sp')}p.back(sp); }`
  : rec ? `{ ${ckptRs('p')} let tm = p.st.tn; if ${cond} { return true; } ${undoRs('p')} p.st.tn = tm; }`
  : `{ ${ckptRs('p')} if ${cond} { return true; } ${wentRs(went, 'p', 'm.pos')}${undoRs('p')} }`;
// CANDIDATE frame: one candidate of a longest-match list (an rd rule's alternatives, a Pratt
// rule's NUD arms) of rule `rid`, tried from `save`: when it matched and beats the best so far,
// its node is finished as the best, `more` records its index / form, and `ck` moves past the node;
// else what it built is dropped; either way the position goes back to `save` for the next
// candidate. Printed as the `cand!` macro (macrosRs), which expands to exactly that frame.
const lostRs = (): string => `self.scratch.truncate(sb); ${restoreRs('self', 'ck')};`;
// A memo site (parser-ir.ts planFailMemo; the building forms only): the candidate runs unless its
// failure at its start (cs) is kept (cfm_in: -1, the extent folded), and its outcome is offered to the
// memo (cfm_end; bound first: an argument of a `&mut self` call may not borrow self again). Printed as
// the `cfm!` macro (macrosRs), which expands to exactly that frame: in place it was about 100 bytes a site.
const memoCondRs = (site: number | null, cond: string, recv: 'self' | 'p' = 'self') => (site === null ? cond : `${rsMacro('cfm')}!(${recv}, ${site}, ${cond})`);
// (the demand log's length at the start, `km`: a grammar with slash forms)
const memoStartRs = (site: string | number): string => `${SLASH_RS ? 'let km = self.lg_len(); ' : ''}let ml = self.cfm_in(${site});`;
const memoEndRs = (site: string | number, start: string, ok: string): string => `self.cfm_end(${site}, ${start}, ${SLASH_RS ? 'km' : '0'}, ml, ${ok})`;
// The same frame around the steps of an attempt built from locals, which ends in more than one place: `start` before them (in a block of its
// own), `end(ok)` where they matched and where they failed; `known`: the attempt is known to fail here. n: a number no frame around has.
const memoFrameRs = (site: number, n: number | string): { start: string; end: (ok: boolean) => string; known: string } => {
  const own = (x: string): string => x.replace(/\b(km|ml)\b/g, `$1_${n}`);
  return { start: `let cs_${n} = self.pos as isize; ${own(memoStartRs(site))} `, end: (ok) => `${own(memoEndRs(site, `cs_${n}`, String(ok)))};`, known: `ml_${n} < 0` };
};
// A candidate that may read a slash (Cand.slash): its comparison settles it first (trail.algo.ts won), and where it
// is not taken its demands are undone (ended), to its mark, the log's length at its start: the `sl!` macro
// (macrosRs) around the frame's condition, so the frames have no hooked forms of their own.
const candRs = (c: Cand, rid: number, more: string, rec = false, cond = memoCondRs(c.site, c.cond), sl = c.slash) =>
  `{ cand!(${rsMacro(`cand${c.last ? '_last' : ''}${rec ? '_s' : c.went && KEPT_RS ? '_w' : ''}`)}self, sb, ck, ${rec ? 't0, tn, ' : ''}save, best, best_pos, ${SHAPE_RS ? slotArmRs(rid) : rid}, ${c.went && !rec && KEPT_RS ? 'went ' : ''}${sl ? `${rsMacro('sl')}!(self, best_pos, ${cond}${c.ties ? `, ${beats(c, 'self.pos', BEST_RS)}` : ''})` : `${cond} && ${beats(c, 'self.pos', BEST_RS)}`}, {${more}}); }`;
// Whether a candidate just ended beats the best, with the trail's settle where it may read a slash; the end of one that failed.
const beatsRs = (c: Cand) => (c.slash ? `self.${rsLib('won')}(${beats(c, 'self.pos', BEST_RS)}, best_pos, lm)` : beats(c, 'self.pos', BEST_RS));
const endSlRs = (sl: boolean) => (sl ? `self.${rsLib('ended')}(lm); ` : '');
let SLASH_RS = false;   // the grammar has slash forms
// Whether the grammar's errors name their exact place (ParserIR.guards; the TS target's PLACE): a candidate that wins gave nothing up.
let PLACE = false;
const wonBackRs = (p: string, at: string, went = false): string => (PLACE ? ` ${wentRs(went, p, at)}${p}.${rsLib('unread')}(${at});` : ''), lostBackRs = (p: string, at: string, went = false): string => (PLACE ? ` ${wentRs(went, p, at)}${p}.back(${at}); }` : ` } ${wentRs(went, p, at)}${p}.back(${at});`);
let REC_MEMO_RS = false;   // (target-ts.ts REC_MEMO_TS)
let FAILS_RS = false;   // the failure memo has sites
let START_RS = false;   // two leds of a rule share a start (hasSharedStart)
// What a document takes back of its parser p beside the builder, the scratch and the tokens (rsParserInit's `self`).
const docBackRs = (): string => `${rsNeed('bm_at') ? ' self.bm = p.bm; self.bm_log = p.bm_log;' : ''}${cfmStays() ? ' self.cfm = p.cfm;' : ''}${SLASH_RS ? ' self.tr = p.tr;' : ''}`;
// The macro rules the printed rules call, recorded as they are printed (candRs, commitBodyRs):
// emitParserMachine prints the rules first and then only the macro rules they called.
let rsMacroUses = new Set<string>();
// Records the use of macro rule `form` and returns the call's form word (cand: none).
// The `_s` forms: a recording form's frame (SITES_RS above).
const rsMacro = (form: 'cand' | 'cand_last' | 'cand_s' | 'cand_last_s' | 'cand_w' | 'cand_last_w' | 'gone' | 'gone_ne' | 'undo' | 'undo_ne' | 'undo_s' | 'undo_ne_s' | 'clean' | 'nud' | 'cfm' | 'cfm_cut' | 'sl' | 'sl_arm'): string => {
  if (form === 'sl_arm') { rsMacroUses.add(form); rsLib('ended'); return 'sl'; }
  if (form === 'sl') rsLib('sl_end');
  if (form === 'cfm_cut') { rsMacroUses.add('cfm'); rsMacroUses.add(form); return 'cfm'; }
  rsMacroUses.add(form);
  if (form.startsWith('undo') || form.startsWith('gone')) rsLib('mark');
  if (form === 'cand_s' || form === 'cand_last_s') rsLib('rows_down');
  return form === 'cand' || form === 'cand_w' ? '' : form === 'cand_last' || form === 'cand_last_w' ? 'last ' : form === 'cand_s' ? 'rec ' : form === 'cand_last_s' ? 'rec last ' : form;
};
// The same for the typed build's `commit_v!` (a Pratt rule's committed arm: its node's value returned, not pushed).
const rsMacroV = (form: 'undo' | 'undo_ne' | 'undo_s' | 'undo_ne_s' | 'clean' | 'nud' | string): string => { rsMacroUses.add(`v_${form}`); if (form.startsWith('undo')) rsLib('mark'); return form; };
// The Parser library's methods that a grammar may not need (the star / opt / sep_by forms, the
// guards, nud_none ...) likewise: the emission point that spells a call records it (rsLib), with the
// library methods its body calls (RS_LIB_DEPS), and the library prints only those (rsNeed).
let rsLibUses = new Set<string>();
const RS_LIB_DEPS: Record<string, string[]> = {
  star_in_r: ['ahead'], star_in_c: ['ahead'], star_in_l: ['ahead'],
  follow: ['close_at', 'follow_in'], close_at: ['bm_at', 'bm_scan'], closes_before: ['bm_at', 'bm_scan'], bm_scan: ['bm_at', 'bm_put', 'bm_none_ok', 'bm_none_set'],
  pair_in: ['second_in'], nll_blocked: ['head_leaf_text'], head_leaf_text: ['src'], tpl_cooked: ['src'],
  // a markup container's tests (parser-ir.ts MkOp) read the register and the names' text
  mk_open: ['mk_reg'], mk_more: ['mk_reg', 'src'], mk_same: ['mk_reg', 'src'], mk_optional: ['mk_reg', 'src'],
  // (an arm that may read a slash: trail.algo.ts)
  won: ['won_of'], sl_end: ['won_of'], untake: ['unread'],
  star: ['mark'], opt: ['mark'], opt_out: ['mark'], star_in: ['ahead', 'mark'], sep_by: ['mark', 'match_lit'], sep_by_out: ['mark', 'match_lit'],
  sep_by_c: ['match_lit'], sep_by_out_c: ['match_lit'], sep_by_l: ['match_lit'], sep_by_out_l: ['match_lit'], alt_lit: ['match_lit'],
  sep_by_r: ['match_lit_r'], sep_by_out_r: ['match_lit_r'], sep_by_c_r: ['match_lit_r'], sep_by_out_c_r: ['match_lit_r'], alt_lit_r: ['match_lit_r'],
};
const rsLib = (name: string): string => {
  if (!rsLibUses.has(name)) { rsLibUses.add(name); for (const d of RS_LIB_DEPS[name] ?? []) rsLib(d); }
  return name;
};
const rsNeed = (name: string): boolean => rsLibUses.has(name);
// Whether the failure memo's store goes from parse to parse. Where calls alone are kept few parses write it: such a one makes its own and lets it go.
const cfmStays = (): boolean => rsNeed('cfm') && KEPT_RS?.alone !== true;
// Parser fields read only by some grammars, by need as the methods are: `ctx` (a ctx / when step, a
// context-gated prefix or lead test, ctx_word with context words, the recovery engine) and `src`
// (head_leaf_text and a markup container's tests read it). Without `src` nothing borrows the input, so the struct, its impls
// and the guard that holds it take no lifetime: rsLt is the lifetime argument, `'a, ` or nothing.
// Spanned's `tok_start` likewise (read by a Pratt rule's finish).
// The Pratt frame's state (capped, form, tail): read by Pratt rules, target
// contexts and the recovery engine; a grammar with none of them has no such fields.
const rsPrattInit = (ir: ParserIR): string => (rsNeed('pratt_state') ? ` capped: false, form: 0,${targetInitRs(ir)} tail: false,${hasNudCuts(ir) ? ' cut_hit: false,' : ''}${RS_TOTAL && endsLoops(ir) ? ' repairs: false,' : ''}` : '');
// A finish's (handle, offset, present) as Spanned.
const rsFinSpanned = (): string => rsSpanned('h', 'tok_start as u32', 'present');
const rsLt = (): string => (rsNeed('src') ? "'a, " : '');
// own: the owner of the bracket cells the parser is given (bm_open) and hands back after: a document
// (`self`) or a builder's workspace (`ws`); null: a one-shot parse, fresh cells.
const rsParserInit = (src: string, own: string | null = null, gw = '0'): string => ` bud: ${DEPTH_INIT_RS}, room: 0, deep_at: -1,${rsNeed('memo') ? ' mm: Vec::new(), mm_toks: (0, 0), pk_epoch: 0, pk_depth: 0,' : ''}${rsNeed('rbm') ? ' rbm: Vec::new(), rbm_depth: 0, rbm_epoch: 0, rbm_cap: 0,' : ''}${rsNeed('cfm') ? ` cfm: ${own !== null && cfmStays() ? `std::mem::take(&mut ${own}.cfm)` : 'CfmStore::default()'}, cfm_hi: 0,${FAILS_RS ? ' cfm_far: 0, cfm_seen: 0,' : ''}${START_RS ? ' cfm_start: 0,' : ''}${SLASH_RS ? ' cfm_ln: 0, cfm_ls: 0,' : ''}${rsNeed('rbm') ? ' cfm_off: 0,' : ''}${KEPT_RS ? ' cfm_on: 2, cfm_gone: 0, cfm_low: 0, cfm_r: -1, kn: None, kh: Vec::new(), ko_ck: (0, 0),' : ''}` : ''}${rsNeed('bm_at') ? (own !== null ? ` bm: bm_open(&mut ${own}.bm, &mut ${own}.bm_log), bm_log: std::mem::take(&mut ${own}.bm_log), bm_none: usize::MAX,` : ' bm: Vec::new(), bm_log: Vec::new(), bm_none: usize::MAX,') : ''}${SLASH_RS ? ` tr: ${own === 'self' ? 'self.tr.open()' : 'Trail::default()'},` : ''}${rsNeed('ctx') ? G(` ctx: ${gw} & ${GOAL_CTX_RS},`, ' ctx: 0,') : ''}${G(` gw: ${gw},`)}${rsNeed('mk_reg') ? ' mk: 0,' : ''}${rsNeed('won_arm') ? ' won_arm: 0,' : ''}${rsNeed('src') ? ` src: ${src},` : ''}${rsNeed('tpl_far') ? ' tf: -1, tq: 0,' : ''}${sitesRs() ? ' st: Sites::new(),' : ''}`;
const rsSpanned = (h: string, tok: string, present: string): string =>
  `Spanned { h${h === 'h' ? '' : `: ${h}`},${rsNeed('span_tok') ? ` tok_start: ${tok},` : ''} present${present === 'present' ? '' : `: ${present}`} }`;
// A node-valued call's result (Spanned v) appended to the child list: the one way a Pratt rule makes a node a
// child (Parser::push_node, which tests whether the builder kept a node for it).
const pushRs = (v: string): string => `self.${rsLib('push_node')}(${v});`;
// The checkpoint `ck` moves past a winner only where a later candidate may be tried (Cand.last: else the macro's `last`
// form), and so is reassigned (`mut`) only in a list with such a candidate.
const mutRs = (l: CandList) => (l.moves ? 'mut ' : '');
// The candidate frame as a macro, not a method: a helper over the list's state was measured to
// cost instructions (+2 to +9%: LLVM does not treat the call as it treats the frame in place),
// and a macro expands to the frame in place. The list's locals are passed by name (hygiene).
// The two macros, with only the rules in `uses` (rsMacroUses); a macro none of whose rules is used is not printed.
const macrosRs = (uses: Set<string>, typed: boolean): string => {
  // node $rid finished from `sb` (the arm's const argument in the typed build: finRs), and a commit's
  // hand-over of it after `$set` (rsAcceptRs)
  const fin = (sb: string, save: string) => (typed ? `$p.fin::<{ $rid }>(${sb}, $p.off_at(${save}), ${save})` : `$p.finish($rid, ${sb}, $p.off_at(${save}), ${save})`);
  const accept = (sb: string, save: string) => (typed ? `$p.fin_push::<{ $rid }>(${sb}, $p.off_at(${save}), ${save}); $($set)* return true;` : `let n = ${fin(sb, save)}; $($set)* return Some(n);`);
  // The recording forms (`rec`; `$t0`: the row table's length at the list's open, `$tn`: at the
  // checkpoint): the winner's rows move down over the rows of the best it beat, whose nodes stay in
  // the builder (the `last` form too: it re-takes no checkpoint, but its winner may beat an earlier
  // best), and a loser's rows go as what it built goes.
  // (`went`: one that may have read a counted call says how far it goes back, as `gone` does of a commit's)
  const cand = (last: boolean, rec: boolean, went = false) => `    (${rec ? 'rec ' : ''}${last ? 'last ' : ''}$p:ident, $sb:ident, $ck:ident, ${rec ? '$t0:ident, $tn:ident, ' : ''}$save:ident, $best:ident, $best_pos:ident, $rid:expr, ${went ? 'went ' : ''}$c:expr, $more:block) => {
        if $c { $best = Some(${fin('$sb', '$save')}); $best_pos = $p.pos; $more${rec ? ' $p.st.rows_down($t0, $tn);' : ''}${last ? '' : ` $ck = $p.b.checkpoint();${rec ? ' $tn = $p.st.tn;' : ''}`}${wonBackRs('$p', '$save', went)} } else { $p.scratch.truncate($sb); ${restoreRs('$p', '$ck')};${rec ? ' $p.st.tn = $tn;' : ''}${lostBackRs('$p', '$save', went)}
    };`;
  const candRules = [...(uses.has('cand_last_s') ? [cand(true, true)] : []), ...(uses.has('cand_s') ? [cand(false, true)] : []), ...(uses.has('cand_last_w') ? [cand(true, false, true)] : []), ...(uses.has('cand_last') ? [cand(true, false)] : []), ...(uses.has('cand_w') ? [cand(false, false, true)] : []), ...(uses.has('cand') ? [cand(false, false)] : [])];
  const commitForms = (name: string, accept: (sb: string, save: string) => string): Record<string, string> => ({
    nud: `    ($p:ident, $rid:expr, $c:expr, $m:ident, nud $t:tt $cp:tt) => { ${name}!($p, $rid, $c, $m, { $p.form = 0; $p.tail = $t; $p.capped = $cp; }) };`,
    undo: `    ($p:ident, $rid:expr, $c:expr, undo, { $($set:tt)* }) => {{ let m = $p.mark(); if $c { ${accept('m.sb', 'm.pos')} } $p.reset(m); }};`,
    undo_ne: `    ($p:ident, $rid:expr, $c:expr, undo_ne, { $($set:tt)* }) => {{ let m = $p.mark(); if $c && $p.pos > m.pos { ${accept('m.sb', 'm.pos')} } $p.reset(m); }};`,
    gone: `    ($p:ident, $rid:expr, $c:expr, gone, { $($set:tt)* }) => {{ let m = $p.mark(); if $c { ${accept('m.sb', 'm.pos')} } $p.went_back(m.pos); $p.reset(m); }};`,
    gone_ne: `    ($p:ident, $rid:expr, $c:expr, gone_ne, { $($set:tt)* }) => {{ let m = $p.mark(); if $c && $p.pos > m.pos { ${accept('m.sb', 'm.pos')} } $p.went_back(m.pos); $p.reset(m); }};`,
    undo_s: `    ($p:ident, $rid:expr, $c:expr, undo_s, { $($set:tt)* }) => {{ let m = $p.mark(); let tm = $p.st.tn; if $c { ${accept('m.sb', 'm.pos')} } $p.reset(m); $p.st.tn = tm; }};`,
    undo_ne_s: `    ($p:ident, $rid:expr, $c:expr, undo_ne_s, { $($set:tt)* }) => {{ let m = $p.mark(); let tm = $p.st.tn; if $c && $p.pos > m.pos { ${accept('m.sb', 'm.pos')} } $p.reset(m); $p.st.tn = tm; }};`,
    clean: `    ($p:ident, $rid:expr, $c:expr, clean, { $($set:tt)* }) => {{ let save = $p.pos; let sb = $p.scratch.len(); if $c { ${accept('sb', 'save')} } }};`,
  });
  const used = (rules: Record<string, string>, pre: string) => Object.keys(rules).filter((k) => uses.has(pre + k)).map((k) => rules[k]!);
  const commits = used(commitForms('commit', accept), '');
  const valued = used(commitForms('commit_v', (sb, save) => `let v = $p.fin_v::<{ $rid }>(${sb}, ${save}); $($set)* return v;`), 'v_');
  // (sl!: with $bp / $b a longest-match candidate, candRs; without a committed arm, commitBodyRs)
  return `${uses.has('sl') || uses.has('sl_arm') ? `/// An arm that may read a slash (trail.algo.ts): not taken, it undoes the demands it made.
macro_rules! sl {
${uses.has('sl') ? '    ($p:ident, $bp:ident, $c:expr) => { sl!($p, $bp, $c, $p.pos > $bp) };\n    ($p:ident, $bp:ident, $c:expr, $b:expr) => {{ let lm = $p.lg_len(); let c = $c; let w = c && $b; if $p.lg_len() > 0 { $p.sl_end(c, w, $bp, lm) } else { w } }};\n' : ''}${uses.has('sl_arm') ? '    ($p:ident, $c:expr) => {{ let lm = $p.lg_len(); let w = $c; if !w { $p.ended(lm); } w }};\n' : ''}}
` : ''}${uses.has('cfm') ? `/// A failure-memo site's attempt \`$c\` (target-rust.ts memoCondRs), started at the position.
${uses.has('cfm_cut') ? '/// \`cut\`: a commit point\'s arm (PrattLowering.nudCut), whose failure past its point is not kept (cfm_end_cut).\n' : ''}macro_rules! cfm {${uses.has('cfm_cut') ? `
    ($p:ident, cut $k:expr, $c:expr) => {{ let cs = $p.pos as isize; ${SLASH_RS ? 'let km = $p.lg_len(); ' : ''}let ml = $p.cfm_in($k); ml >= 0 && { let ok = $c; $p.cfm_end_cut($k, cs, ${SLASH_RS ? 'km' : '0'}, ml, ok) } }};` : ''}
    ($p:ident, $k:expr, $c:expr) => {{ let cs = $p.pos as isize; ${SLASH_RS ? 'let km = $p.lg_len(); ' : ''}let ml = $p.cfm_in($k); ml >= 0 && { let ok = $c; $p.cfm_end($k, cs, ${SLASH_RS ? 'km' : '0'}, ml, ok) } }};
}
` : ''}${candRules.length ? `/// A longest-match candidate (target-rust.ts candRs): if \`$c\` (it matched and beats the best so far),
/// node \`$rid\` is finished as the best, \`$more\` records its index / form and (not the \`last\` form: a
/// candidate after which none is tried) the checkpoint moves past it, else what it built is dropped;
/// then the position goes back to the list's start.
macro_rules! cand {
${candRules.join('\n')}
}
` : ''}${commits.length ? `/// A committed candidate (parser-ir.ts Commit; target-rust.ts commitBodyRs): \`$c\` from here;
/// matched (\`undo_ne\`: and past its start), node \`$rid\` is returned after \`$set\` (a NUD's form, tail
/// and capped flag), else what it did is undone to the checkpoint (\`clean\`: a clean failure left
/// nothing to undo, so none is taken) and the statement after the macro runs.
macro_rules! commit {
${commits.join('\n')}
}
` : ''}${valued.length ? `/// commit! of a Pratt rule's arm in the typed build: its value is returned, nothing is pushed.
macro_rules! commit_v {
${valued.join('\n')}
}
` : ''}`;
};
// A typed form's group (parser-ir.ts AltShare): the arm Parser.won_arm names, finished by `fin` (an arm is a constant of it).
const wonRs = (won: number[], id: (i: number) => number, fin: (arm: number | string) => string): string => {
  rsLibUses.add('won_arm');
  return `match self.won_arm { ${won.map((i, k) => `${k === won.length - 1 ? '_' : i} => ${fin(slotArmRs(id(i)))}`).join(', ')} }`;
};
// (a best that is dropped later was still held)
const droppedRs = (): string => (PLACE ? 'if best_pos > self.far { self.far = best_pos; } ' : '');
const candWonRs = (c: Cand, id: (i: number) => number, more: string): string => {
  const cond = memoCondRs(c.site, c.cond);
  return `{ if ${c.slash ? `${rsMacro('sl')}!(self, best_pos, ${cond}${c.ties ? `, ${beats(c, 'self.pos', BEST_RS)}` : ''})` : `${cond} && ${beats(c, 'self.pos', BEST_RS)}`} { best = Some(${wonRs(c.won!, id, (a) => `self.fin::<{ ${a} }>(sb, self.off_at(save), save)`)}); best_pos = self.pos; ${more}${c.last ? '' : ' ck = self.b.checkpoint();'}${wonBackRs('self', 'save')} } else { self.scratch.truncate(sb); self.b.restore(ck);${lostBackRs('self', 'save')} }`;
};
const commitWonRs = (c: Omit<CommitArm, 'slash'>, id: (i: number) => number, set: string, val: boolean): string =>
  `{ let m = self.mark(); if ${memoCondRs(c.site, c.cond)}${c.nullable ? ' && self.pos > m.pos' : ''} { ${val ? `let v = ${wonRs(c.won!, id, (a) => `self.fin_v::<{ ${a} }>(m.sb, m.pos)`)}; ${set}return v;` : `${wonRs(c.won!, id, (a) => `self.fin_push::<{ ${a} }>(m.sb, self.off_at(m.pos), m.pos)`)}; ${set}return true;`} } self.reset(m); }`;
// A committed candidate's body in the building form: the \`commit!\` macro (as \`cand!\`: expanded in place);
// \`set\`: the statements after its node is made (\`nud <tail> <capped>\`: a NUD arm's state, spelled by the macro).
const commitBodyRs = (rid: number, { cond, undo, nullable, went }: Pick<CommitArm, 'cond' | 'undo' | 'nullable'> & { went?: boolean }, set = '{}', rec = false, sl = false, val = false) => {
  const gone = !!went && !rec && KEPT_RS !== null;
  const form = (f: Parameters<typeof rsMacro>[0]) => (val ? rsMacroV(f) : rsMacro(f));
  return `commit${val ? '_v' : ''}!(self, ${SHAPE_RS ? slotArmRs(rid) : rid}, ${!sl ? cond : `${rsMacro('sl_arm')}!(self, ${nullable ? `{ let q = self.pos; ${cond} && self.pos > q }` : cond})`}, ${form(nullable ? (rec ? 'undo_ne_s' : gone ? 'gone_ne' : 'undo_ne') : undo ? (rec ? 'undo_s' : gone ? 'gone' : 'undo') : 'clean')}, ${set.startsWith('nud ') ? form('nud') + set.slice(3) : set});`;
};

// '>'-led composite operators (LexIdPlan.gtComps): the lexer scans every '>' alone. gt_op reads the
// operator at toks[i]: a lone '>' extends over each adjacent single-character punct token after it
// while the text stays a composite (gt_step: prefix lid × next character lid → composite lid). A
// punct token (kid 0) is the text of its lid, and gt_step names only one-character lids, so no
// length (which is in bytes here, not characters) is compared.
// Whether lid expression x is (rsLeadEq) / is not (rsLeadNe) a composite's lead: GT_LID, and
// GT_LID2 when a second lead is declared (compLeadLids: `>`, `<`).
const rsLeadEq = (ids: LexIdPlan, x: string) => compLeadLids(ids).length > 1 ? `(${x} == GT_LID || ${x} == GT_LID2)` : `${x} == GT_LID`;
const rsLeadNe = (ids: LexIdPlan, x: string) => compLeadLids(ids).length > 1 ? `${x} != GT_LID && ${x} != GT_LID2` : `${x} != GT_LID`;
function gtRuntimeRust(ids: LexIdPlan): string {
  const arms = ids.gtComps.map((c) => {
    const a = lidOf(ids, c.slice(0, -1)), b = lidOf(ids, c.slice(-1)), r = lidOf(ids, c);
    if (a === 0 || b === 0 || r === 0) throw new Error(`rustTarget: composite ${J(c)} needs lids for its prefix and last character`);
    return `(${a}, ${b}) => ${r}, `;
  }).join('');
  const leads = compLeadLids(ids);
  return `const GT_LID: u16 = ${leads.length > 0 ? leads[0] : 'u16::MAX'};${leads.length > 1 ? `\nconst GT_LID2: u16 = ${leads[1]};` : ''}
/// The first word lid (LexIdPlan.kwLid): a literal from here on is a \`$keyword\` leaf, one before it a \`$punct\` leaf.
const LID_KW: u16 = ${ids.kwLid};
${RS_INLINE} fn gt_step(a: u16, b: u16) -> u16 { match (a, b) { ${arms}_ => 0 } }
#[inline]
fn gt_op(toks: &[Tok], i: usize) -> (u16, usize, u32) {
    let t = toks[i];
    let (mut lid, mut n, mut end) = (t.lid, 1usize, t.end);
    if ${rsLeadNe(ids, 'lid')} { return (lid, n, end); }
    let mut j = i + 1;
    while j < toks.len() {
        let u = toks[j];
        if u.kid != 0${PLACE ? ` && u.kid != ${ids.kids.length}` : ''} || u.off != end { break; }
        let c = gt_step(lid, u.lid);
        if c == 0 { break; }
        lid = c; n += 1; end = u.end; j += 1;
    }
    (lid, n, end)
}`;
}

/** Emit kid/lid lookup tables into generated lexer source (length-bucketed lid_of match). */
// indent: the grammar's Tok carries `fl` (an indent grammar's token flags beyond nl; mk_tok gives 0).
function renderIdTablesRust(ids: LexIdPlan, indent = false): string {
  const kidsLit = ids.kids.map(J).join(', ');
  const lidsLit = ids.lids.map(J).join(', ');
  const kidArms = ids.kids.map((k, i) => `${J(k)} => ${i}`).join(', ');
  const tables = buildLidTables(ids, UNITS);
  const lenArmsOf = (byLen: [number, { text: string; id: number }[]][]) =>
    byLen.map(([len, ents]) => {
      const arms = ents.map((e) => `${rsByteStr(e.text)} => ${e.id}`).join(', ');
      return `        ${len} => match text { ${arms}, _ => 0 },`;
    }).join('\n');
  const kwArms = lenArmsOf(tables.word);
  const puArms = lenArmsOf(tables.rest);
  // a table with no literal is not printed: its lookup is 0
  const kwCall = kwArms ? 'lid_of_kw(text, text.len())' : '0', puCall = puArms ? 'lid_of_punct(text, text.len())' : '0';
  const lenFn = (name: string, arms: string) => arms ? `#[inline(never)]
fn ${name}(text: &[u8], n: usize) -> u16 {
    match n {
${arms}
        _ => 0,
    }
}
` : '';
  const pf = buildLidPrefilter(ids, UNITS);
  const bitsLit = [...pf.firstByLenBits].join(', ');
  // The byte pattern of lidWordByte, from the function itself (ranges of consecutive bytes).
  const wordBytes: string[] = [];
  for (let b = 0; b < 256; b++) {
    if (!lidWordByte(b) || lidWordByte(b - 1)) continue;
    let e = b;
    while (e < 255 && lidWordByte(e + 1)) e++;
    wordBytes.push(e === b ? `${b}` : `${b}..=${e}`);
  }
  return `${gtRuntimeRust(ids)}
const KIND_STR: &[&str] = &[${kidsLit}];
const _LIDS: &[&str] = &[${lidsLit}];
const _LID_MAX_LEN: usize = ${pf.maxLen};
const _LID_FIRST_BITS: &[u8] = &[${bitsLit}];
${RS_INLINE} fn tok_kind(t: &Tok) -> &'static str { KIND_STR[t.kid as usize] }
${RS_INLINE} fn tok_text<'a>(src: &'a str, t: &Tok) -> &'a str { &src[t.off as usize..t.end as usize] }
${RS_INLINE} fn mk_tok(off: usize, end: usize, nl: bool, kid: u16, lid: u16) -> Tok { Tok { off: off as u32, end: end as u32, kid, lid, nl${indent ? ', fl: 0' : ''} } }
fn kid_of(kind: &str) -> u16 { match kind { ${kidArms}, _ => 0 } }
/// O(1) length×first-byte prefilter: false when no literal has the text's key (its bits hold every
/// literal's key).
${RS_INLINE}
fn lid_key_is_literal(text: &[u8]) -> bool {
    let n = text.len();
    if n == 0 || n > _LID_MAX_LEN { return false; }
    let b0 = text[0] as usize;
    (_LID_FIRST_BITS[n * 32 + (b0 >> 3)] & (1u8 << (b0 & 7))) != 0
}
/// The prefilter, then the match table of the text's first-byte class: a word is compared with
/// word literals only. Over the text's bytes: a literal is compared byte for byte, so the lexer
/// passes its token's bytes without the char boundary checks a \`&str\` slice makes.
${RS_INLINE}
fn lid_of(text: &[u8]) -> u16 {
    if !lid_key_is_literal(text) { return 0; }
    if matches!(text[0], ${wordBytes.join(' | ')}) { ${kwCall} } else { ${puCall} }
}
/// lid_of for a token whose kind can equal word literals only (the generator proved it from the
/// kind's shape, tokenLiterals): the word table, without the first-byte routing.
${RS_INLINE}
fn lid_of_word(text: &[u8]) -> u16 {
    if !lid_key_is_literal(text) { return 0; }
    ${kwCall}
}
${lenFn('lid_of_kw', kwArms)}${lenFn('lid_of_punct', puArms)}`;
}

/** Emit TT_NAMES / RULE_NAMES from ArenaIdPlan (slim arena leaf + rule ids). */
function renderArenaIdTablesRust(ar: ArenaIdPlan): string {
  return `/// The kind of a leaf, by the number a Builder's leaf is given.
${rsCstPub()}const TT_NAMES: &[&str] = &[${ar.ttNames.map(J).join(', ')}];
/// The rule of a node, by the number a Builder's node is given.
${rsCstPub()}const RULE_NAMES: &[&str] = &[${ar.ruleNames.map(J).join(', ')}];
`;
}


// Whether a skipped token's bytes hold a line terminator (LF, CR, U+2028, U+2029), read as bytes:
// eight per round test for LF, CR and E2 (the lead byte of U+2028 / U+2029: E2 80 A8 / A9); the
// lowest flagged byte of a round is the first candidate (a zero-byte mask is exact at its lowest
// bit), which is then checked whole, and the search goes on after it.
const RS_HAS_LINE_TERM = `#[inline(never)]
fn _lx_has_line_term(b: &[u8]) -> bool {
    const L: u64 = 0x0101_0101_0101_0101;
    let z = |v: u64| v.wrapping_sub(L) & !v & (L << 7);
    let mut i = 0;
    loop {
        let c = match b.get(i..i + 8) {
            Some(w) => {
                let v = u64::from_le_bytes([w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7]]);
                let m = z(v ^ (L * 10)) | z(v ^ (L * 13)) | z(v ^ (L * 0xE2));
                if m == 0 { i += 8; continue; }
                i += (m.trailing_zeros() >> 3) as usize;
                b[i]
            }
            None => match b.get(i) { Some(&c) => c, None => return false },
        };
        match c {
            10 | 13 => return true,
            0xE2 if b.get(i + 1) == Some(&0x80) && matches!(b.get(i + 2), Some(&(0xA8 | 0xA9))) => return true,
            _ => i += 1,
        }
    }
}
`;

// The relex family steps `lex_from` one token at a time; out of line, every step rebuilds and
// returns the whole lexer state through memory.
const LEX_FROM_ATTR = `${RS_INLINE}\n`;

// The literal id of a token whose text is `bytes`, given the literals its kind can be
// (shared.tokenLiterals): 0 when it can be none, the word table alone when it can be words only.
function lidCall(lits: string[], bytes: string): string {
  if (lits.length === 0) return '0';
  return lits.every((l) => lidWordByte(firstUnit(l, UNITS))) ? `lid_of_word(${bytes})` : `lid_of(${bytes})`;
}
// The same for a token of kind t, by the literal-id rule (lex-family.ts signLiterals): a sign's id is not its own. A word begins with
// a word's byte, so only words are looked up here, and the one table holds the signs that begin with such a byte: `@`.
function tokLidRs(shared: SharedAlgorithms, ir: ParserIR, t: LexTok, ids: LexIdPlan, bytes: string): string {
  const lits = ids.lids.slice(1), inWords = (l: string): boolean => lidWordByte(firstUnit(l, UNITS)), words = shared.tokenLiterals(ir, t, lits), call = lidCall(words, bytes);
  return words.length && shared.signLiterals(ir, t, lits).some(inWords) ? `(match ${call} { l if l < LID_KW => 0, l => l })` : call;
}

// The push of a token that can be one of lits: `emit` where the lexer keeps state for one of them.
const pushAtRs = (shared: SharedAlgorithms, ir: ParserIR, lits: readonly string[]): string => (shared.changesState(ir, lits) ? 'st.emit' : 'st.push');
const rsPush = (list: string, total: string): string => `    /// Records a token whose literal changes no state but the list (lex-family.ts stateLiterals).
    fn push(&mut self, off: usize, end: usize, kid: u16, lid: u16) { put(${list}, mk_tok(off, end, self.pending_nl, kid, lid), off, ${total}, 2); self.pending_nl = false; }
`;
// One token at a dispatch site: the shared scanner says where it ends; the lexer records it.
// A lexer error (relex-family.ts LexErr): recorded in the lexer's error (`at`: a local `err`, or
// the element scan's field, which its loop head reads: a local there would be carried around every
// iteration, +1.2% lex instructions on the TSX inputs, profile run 45113125143), and the step ends
// the lex: pos is the end of input, so the loop exits.
const rsFail = (at: string, kind: string, off: string, end: string): string => `${at} = Some(LexErr { kind: ${kind}, off: ${off}, end: ${end} }); pos = n; continue;`;
const RS_LEX_ERR = `/// A lexer error (relex-family.ts LexErr): its kind, offset and end; lex_error spells its message.
#[derive(Clone, Copy)]
struct LexErr { kind: isize, off: isize, end: isize }
/// A text the grammar does not derive: where it stops, and why.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyntaxError { pub offset: usize, pub message: String }
impl std::fmt::Display for SyntaxError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(&self.message) }
}
impl std::error::Error for SyntaxError {}
/// The SyntaxError of e in src.
#[cold] #[inline(never)] fn lex_error(src: &str, e: LexErr) -> SyntaxError {
    let off = e.off as usize;
    let message = match e.kind {
        0 => format!("Unexpected character at offset {}: '{}'", off, _char_at(src, off).map(|(ch, _)| ch).unwrap_or(src.as_bytes()[off] as char)),
        1 => format!("Invalid identifier escape at offset {}: '{}'", off, &src[off..e.end as usize]),
${LIMIT_ERRORS.map((e) => `        ${e.kind} => format!("${e.head}{}${e.tail}", off),\n`).join('')}        _ => format!("Unterminated template literal at offset {}", off),
    };
    SyntaxError { offset: off, message }
}
`;
// (with slash forms a parse takes the tokens before a lex error)
// The lists a parse grows itself (the tokens, the nodes, the kid lists), made larger by what the rest of
// the input needs (room.algo.ts).
// The run of white space after a line break: breaks and tabs by their own test first (a file indented
// with tabs asks for no word), then the spaces of the indentation.
const RS_WS_RUN = `/// The end of the white space at i, line breaks included: spaces are read eight at a time.
fn ws_run(b: &[u8], mut i: usize) -> usize {
    loop {
        while i < b.len() && matches!(b[i], 9..=13) { i += 1; }
        if i >= b.len() || b[i] != 32 { return i; }
        while let Some(w) = b.get(i..i + 8) {
            let x = u64::from_le_bytes([w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7]]) ^ 0x2020_2020_2020_2020;
            if x != 0 { i += (x.trailing_zeros() >> 3) as usize; break; }
            i += 8;
        }
        while i < b.len() && b[i] == 32 { i += 1; }
    }
}
`;
const roomRs = (): string => `${emitRoomFamily(rustLowering, sitesRs())}
/// Room in v, full, for at least need more elements: done of the input's total units are read.
#[cold]
#[inline(never)]
fn grow<T>(v: &mut Vec<T>, need: usize, done: usize, total: usize, most: isize) {
    let n = v.len();
    v.reserve_exact((room_for(n as isize, done as isize, total as isize, most) as usize - n).max(need));
}
/// x appended to v; done, total and most as in grow.
${RS_INLINE}
fn put<T>(v: &mut Vec<T>, x: T, done: usize, total: usize, most: isize) {
    let n = v.len();
    if n == v.capacity() { grow(v, 1, done, total, most); }
    unsafe { v.as_mut_ptr().add(n).write(x); v.set_len(n + 1); }
}
`;
const RS_LEX_FN = `fn lex_all<'a>(src: &'a str) -> (Vec<Tok>, Option<LexErr>) {
    let mut toks = Vec::new();
    let err = lex_into(src, &mut toks, &mut LexStacks::default());
    (toks, err)
}
`;
// No token begins here: the lex stops. A total lex (the recovery module's, total parsing's) records
// it as its last error and delivers the character as a token of no kind and no literal, which no rule
// accepts, so total parsing skips it with its diagnostic. `stateful`: the push is the scan state's.
const rsUnexpected = (at: string, recovery = false, stateful = false): string => (recovery
  ? `        if total {
            ${at} = Some(LexErr { kind: 0, off: pos as isize, end: pos as isize });
            let w = src[pos..].chars().next().map_or(1, |ch| ch.len_utf8());
            ${stateful ? 'st.emit(pos, pos + w, 0, 0);' : 'put(toks, mk_tok(pos, pos + w, pending_nl, 0, 0), pos, n, 2); pending_nl = false;'} pos += w; continue;
        }
` : '') + `        ${rsFail(at, '0', 'pos as isize', 'pos as isize')}`;
// An unterminated token (a total lex; lex-family.ts openForm): where no token matched, its form,
// before punctuation; delivered as its kind, recorded as the lex's last error.
function openTok(ir: ParserIR, t: LexTok, shared: SharedAlgorithms, stateful: boolean, ids: LexIdPlan, errAt: string): string {
  const nlVar = stateful ? 'st.pending_nl' : 'pending_nl';
  const kid = kidOf(ids, t.name);
  const lid = tokLidRs(shared, ir, t, ids, '&b[pos..e]');
  const push = t.skip
    ? (shared.mayHoldLineTerm(t) ? `if _lx_has_line_term(&b[pos..e]) { ${nlVar} = true; } ` : '')
    : stateful
      ? `${pushAtRs(shared, ir, shared.tokenLiterals(ir, t, ids.lids.slice(1)))}(pos, e, ${kid}, ${lid}); `
      : `put(toks, mk_tok(pos, e, pending_nl, ${kid}, ${lid}), pos, n, 2); pending_nl = false; `;
  const scan = `if total { let e = ${shared.openScanner(t.name)}(src, pos as isize); if e >= 0 { let e = e as usize; ${errAt} = Some(LexErr { kind: 4, off: pos as isize, end: e as isize }); ${slashRecRs(ir, t.name)}${push}pos = e; continue; } }`;
  return `        ${scan}`;
}
// The record of a slash token (cursor.algo.ts sl_at): its index, where the grammar's bracket checks ask
// them (hasSlashSkips) and the token is the regex token or a slash literal (ParserIR.slash). lex_from
// pushes it onto tr.sl (rsSlashParam); a grammar with slash forms lexes statefully (its regex context).
const slashRecRs = (ir: ParserIR, name: string, lit = false): string => (hasSlashSkips(ir) && (lit ? ir.slash!.lits.includes(name) : name === ir.slash!.regex) ? `if let Some(x) = tr.as_mut() { x.sl.push(st.acc.len() as u32); } ` : '');
// The record of the bracket after `<Name>`: a signature's, or a tag's text the lexer guessed to be one (retag).
const sigRecRs = (ir: ParserIR, ids: LexIdPlan, p: string): string => (hasSlashSkips(ir) && ir.elements?.signature?.open === p
  ? `{ let n = st.acc.len(); if ${beforeTest(slashToks(ir, ids).at(-1)!, { tok: (k, f) => `st.acc[n - ${k}].${f}`, eq: '==', room: 'n > 2' })} { if let Some(x) = tr.as_mut() { x.sl.push(n as u32); } } } ` : '');
// A lexer that records the state after each token (SharedAlgorithms.metaAfter): lex_from takes the list of metas, ms, before acc. Given one it
// goes on where it would have stopped at limit; the test is made there alone.
function rsRecords(shared: SharedAlgorithms, ir: ParserIR, text: string): string {
  const m = shared.metaAfter(ir);
  if (m === null) return text;
  const own: Record<string, string> = { t: 'st.acc[st.acc.len() - 1]', elEnded: 'st.acc.len() as isize == st.el_end_at', laEnd: 'st.la_end', flowDepth: 'st.flow_depth', parenHead: '&st.paren_head', lastClose: 'st.last_close', lastBang: 'st.last_bang', templateStack: '&st.template_stack', inertRoot: 'st.inert_root' };
  const rules: [RegExp, string][] = [
    [/(fn lex_from<'a>\([^)]*)(?=acc: &mut Vec<Tok>, limit: usize\))/, '$1mut ms: Option<&mut Vec<AlignMeta>>, '], [/    let base = acc\.len\(\);\n/, '$&    let mut limit = limit;\n'], [/(lex_from\(src, [^\n]*)(?=toks, 0\))/, '$1None, '],
    [/(pos < n && \(limit == 0 \|\| st\.acc\.len\(\) - base < limit)\)/, `$1 || match ms.as_deref_mut() { Some(m) => { m.push(${snake(m.fn)}(${m.args.map((a) => own[a]!).join(', ')})); limit += 1; true } None => false })`],
  ];
  for (const [at] of rules) if (text.match(new RegExp(at, 'g'))?.length !== 1) throw new Error('rust: a lexer that records metas needs one lex_from with a limit, and a lex_into that calls it (rsRecords)');
  return rules.reduce((t, [at, to]) => t.replace(at, to), text);
}
// A grammar with slash forms: lex_from takes the parse's trail, tr (before acc): its log decides a slash's form
// (rx_lc), and it takes the slash tokens' indices. One pointer: a relex step passes None (an empty list made there
// cost every token of a document's open, measured +0.9% Rust instructions; a second argument would be stored at every
// step). lex_into passes its stacks' own.
// The trail's state (Trail), the parser's between lexes and, moved into the stacks, the lexer's in one:
//   lg      the log (trail.algo.ts), empty outside a parse;
//   sl      the slash tokens' indices, where sl_ok (else made from toks when asked: sl_len); sl_lo, sl_hi the stretch
//           between two of them (cursor.algo.ts slash_in);
//   any     this parse made a demand; gs: then the list the parse was given (a document relexes from it, not from the
//           tree's);
//   lx_e    the lex error toks stop at: the parse reads the ones before it (its demands may give a slash there a form
//           that lexes), and each relex sets it (a demand that changes no token changes no error);
//   cf, cc  under a re-bind's cap, the tokens cut off toks (toks then cf is the whole list) and the innermost cap's
//           offset (cap_open);
//   tot, lgi, gid, conf  total parsing: toks are a total lex's; the id of each entry of the log and the last given
//           (recovery-family.ts enGen); deep_at is a slash read in two forms (lg_conflict).
// open: the trail for a next parse: the two lists' storage. (sl's first storage before the tokens': its growths among
// theirs made the token list's move, +16 k instructions on a 40 KB text.)
// Win: a document's window step over an unchanged text at a slash, and what it needs. The document hands it to its parser (Trail::win),
// which calls it by a pointer: a program that only parses links no second copy of the lexer (with one, its parse took 0.2 to 4% more
// instructions). It leaves sl_ok false: sl holds indices of the list before (slash_in would miss a slash, and follow skip a candidate that
// matches). step: None once a window met a lex error. gm, gl: the states and long readers of the document's list; mt, ml: the parse's
// own from its first demand on. Boxed: the lexer works through the Trail.
function rsSlashParam(ir: ParserIR, text: string): string {
  if (!ir.slash) return text;
  const sk = hasSlashSkips(ir);
  const from = /(fn lex_from<'a>\([^)]*)acc: &mut Vec<Tok>, limit: usize\)/;
  const into = /(fn lex_into<'a>\(src: &'a str, toks: &mut Vec<Tok>, stk: &mut LexStacks\) -> Option<LexErr> \{\n    toks\.clear\(\);\n)([^\n]*lex_from\([^\n]*), toks, 0\)/;
  if (!from.test(text) || !into.test(text)) throw new Error('rust: a lexer with slash forms needs lex_from and a lex_into that calls it (rsSlashParam)');
  return `${text.replace(from, `$1mut tr: Option<&mut Trail>, acc: &mut Vec<Tok>, limit: usize)`).replace(into, `$1    stk.tr.so.clear();\n${sk ? '    stk.tr.sl.clear(); stk.tr.sl.reserve(256); stk.tr.sl_ok = true;\n' : ''}$2, Some(&mut stk.tr), toks, 0)`)}
${relexCuts(ir) ? `// Not an error of the text: an edit's lexing stopped here, where the parser has refused the text already.
fn cut_off(e: &Option<LexErr>) -> bool { matches!(e, Some(e) if e.kind == ${E_CUT}) }\n` : ''}type WinStep = fn(&str, &mut Win, Vec<Tok>, isize, &mut Trail${lexReadsGoal(ir) ? ', u8' : ''}) -> (Vec<Tok>, usize, Option<LexErr>);
struct Win { step: Option<WinStep>, gm: Vec<AlignMeta>, gl: Vec<isize>, mt: Vec<AlignMeta>, ml: Vec<isize> }
/// The slash trail (src/ir/trail.algo.ts).
#[derive(Default)]
struct Trail { lg: Vec<isize>, so: Vec<isize>, so_k: isize, any: bool,${STAY_RS && ir.elements?.signature ? ' sig: bool,' : ''} win: Option<Box<Win>>, gs: Option<Vec<Tok>>, lx_e: Option<LexErr>${sk ? ', sl: Vec<u32>, sl_ok: bool, sl_lo: usize, sl_hi: usize, sl_ran: usize' : ''}${hasRebind(ir) ? ', cf: Vec<Tok>, cc: Option<isize>' : ''}${RS_TOTAL ? ', tot: bool, kp: Vec<(isize, Vec<isize>, Vec<Tok>, isize)>, kl: Vec<isize>, kg: isize, lgi: Vec<isize>, gid: isize, lim: Option<LexErr>' : ''}${RS_TOTAL && hasMend(ir) ? ', md: bool, went: Vec<isize>' : ''}, conf: isize${relexCuts(ir) ? ', cut_ask: bool, cut_open: bool' : ''} }
impl Trail {
    fn open(&mut self) -> Trail { let mut t = std::mem::take(self); t.lg.clear(); Trail { lg: t.lg, so: t.so, ${sk ? 'sl: t.sl, ' : ''}..Trail::default() } }
    fn lg_len(&self) -> isize { self.lg.len() as isize }
    fn lg_at(&self, k: isize) -> isize { self.lg[k as usize] }
    fn so_len(&self) -> isize { self.so.len() as isize }
    fn so_at(&self, k: isize) -> isize { self.so[k as usize] }
    fn so_set(&mut self, k: isize, v: isize) { self.so[k as usize] = v; }
    fn so_push(&mut self, v: isize) { self.so.push(v); }
${emitTrailFamily(rustLowering, hasFailMemo(ir), LEXER_TRAIL).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
}
${RS_INLINE} fn rx_lc(x: Option<&mut Trail>, o: usize, d: bool) -> bool { match x { Some(x) if !x.lg.is_empty() => x.rx_at(o as isize, d), _ => d } }`;
}
// The recovery module's lex_from takes `total`; every call passes it (lex_into and the relex step:
// false, as the default module lexes; RS_TOTAL). Total parsing's lex_into_t, lex_into passing true,
// is printed in the recovery region (rsLexIntoTotal), after the default module's text.
let RS_TOTAL = false;
// Whether the emission checks each re-lex (trail.algo.ts `verify`; set by emitParser).
let TRAIL_VERIFY = false;
// A grammar with gated tokens (ParserIR.gates): lex_from takes the goal word after its limit, and lex_into passes the one its stacks
// hold (LexStacks.gw; 0, the default: no goal), so every other call of lex_into is the one of a grammar without.
function rsGoalParam(ir: ParserIR, text: string): string {
  if (!lexReadsGoal(ir)) return text;
  const from = /(fn lex_from<'a>\([^)]*limit: usize)\) -> /, call = /(lex_from\([^\n]*, toks, 0)\)/;
  if (!from.test(text) || !call.test(text)) throw new Error('rust: a lexer with gated tokens needs lex_from and a lex_into that calls it (rsGoalParam)');
  return text.replace(from, '$1, gw: u8) -> ').replace(call, '$1, stk.gw)');
}
// The goal word (`gw`) as a further field of the stacks a lex begins with, and as an argument of the relex family (an isize), where the lexer reads it.
const gwStk = (ir: ParserIR, gw: string): string => (lexReadsGoal(ir) ? ` gw: ${gw},` : '');
const gwRs = (ir: ParserIR, gw: string): string => (lexReadsGoal(ir) ? `, ${gw} as isize` : '');
function rsTotalParam(text: string): string {
  const from = /(fn lex_from<'a>\([^)]*limit: usize(?:, gw: u8)?)\) -> /;
  const into = /(fn lex_into<'a>\(src: &'a str, toks: &mut Vec<Tok>, [a-z_]+: &mut LexStacks\) -> Option<LexErr> \{\n[\s\S]*?lex_from\([\s\S]*?, toks, 0(?:, stk\.gw)?)\)/;
  // (a lexer whose loop is lex_into's own: it reads `total` as false, lex_into_t as true)
  const loopInto = /(fn lex_into<'a>\(src: &'a str, [a-z_]+: &mut Vec<Tok>, [a-z_]+: &mut LexStacks\) -> Option<LexErr> \{\n)/;
  if (!from.test(text)) {
    if (!loopInto.test(text)) throw new Error('rust: no lex_from / lex_into to give `total`');
    return text.replace(loopInto, '$1    let total = false;\n');
  }
  if (!into.test(text)) throw new Error('rust: no lex_into to give `total`');
  return text.replace(from, '$1, total: bool) -> ').replace(into, '$1, false)');
}
// lex_into and lex_into_t as the parses call them: the lexer (renamed), and no tokens but an error for a text of more than a leaf can name.
const rsLexFull = (name: string, text: string): string => {
  const head = new RegExp(`fn ${name}<'a>\\(src: &'a str, [a-z_]+: &mut Vec<Tok>, [a-z_]+: &mut LexStacks\\) -> Option<LexErr> \\{\\n`);
  if (!head.test(text)) throw new Error(`rust: no ${name} to bound`);
  // (inline(never): inlined into this, its one caller, the HTML lexer's loop executes 0.4% more instructions)
  return `${text.replace(head, (h) => `#[inline(never)]\n${h.replace(name, `${name}_all`)}`)}
fn ${name}<'a>(src: &'a str, toks: &mut Vec<Tok>, stk: &mut LexStacks) -> Option<LexErr> {
    let long = too_long(src);
    if long.is_some() { toks.clear(); return long; }
    let e = ${name}_all(src, toks, stk);
    let full = too_many(toks);
    if full.is_none() { return e; }
    toks.clear();
    full
}`;
};
function rsLexIntoTotal(text: string): string {
  const m = /fn lex_into_all<'a>\(src: &'a str, ([a-z_]+): &mut Vec<Tok>, ([a-z_]+): &mut LexStacks\) -> Option<LexErr> \{\n([\s\S]*?)\n\}/.exec(text);
  if (!m) throw new Error('rust: no lex_into to copy');
  return rsLexFull('lex_into_t', `/// lex_into of a total lex (total parsing's).\nfn lex_into_t<'a>(src: &'a str, ${m[1]}: &mut Vec<Tok>, ${m[2]}: &mut LexStacks) -> Option<LexErr> {\n${m[3]!.replace(/, toks, 0((?:, stk\.gw)?), false\)/, ', toks, 0$1, true)').replace('let total = false;', 'let total = true;')}\n}\n`);
}

function scanTok(ir: ParserIR, t: LexTok, shared: SharedAlgorithms, stateful: boolean, ids: LexIdPlan, rxTok: string | undefined, identLike: Set<string>, errAt: string, recovery: boolean): string {
  const name = t.name;
  const nlVar = stateful ? 'st.pending_nl' : 'pending_nl';
  const kid = kidOf(ids, name);
  const lid = tokLidRs(shared, ir, t, ids, '&b[pos..e]');
  const push = t.skip
    ? (shared.mayHoldLineTerm(t) ? `if _lx_has_line_term(&b[pos..e]) { ${nlVar} = true; } ` : '')
    : stateful
      ? `${pushAtRs(shared, ir, shared.tokenLiterals(ir, t, ids.lids.slice(1)))}(pos, e, ${kid}, ${lid}); `
      : `put(toks, mk_tok(pos, e, pending_nl, ${kid}, ${lid}), pos, n, 2); pending_nl = false; `;
  // Identifier(-prefixed) token: fold a trailing non-ASCII ID_Continue run into the match
  // (caf|é → café), mirroring the interpreter's uniIdentContReY extension (lexer.ts).
  // (Markup mode extends none: MarkupPlan takes an identifier only with an attribute-name token, which takes every unit beyond ASCII in a tag.)
  // (A root region extends none: its tag tokens take every unit beyond ASCII first, parser-ir.ts elementPlanOf.)
  const ext = identLike.has(name) && !ir.elements?.root ? 'let e = if e < b.len() && b[e] >= 0x80 { _lx_ext(b, e) } else { e }; ' : '';
  // An identifier whose escapes spell no IdentifierName is the lexer error -2 - e (lex-family.ts);
  // a total lex records it and delivers the identifier (its diagnostic: lexDiags).
  const escTotal = recovery ? `if total { let e = (-2 - e) as usize; ${errAt} = Some(LexErr { kind: 1, off: pos as isize, end: e as isize }); ${ext}${push}pos = e; continue; } ` : '';
  const escErr = shared.readsEscapes(ir, t) ? ` if e < -1 { ${escTotal}${rsFail(errAt, '1', 'pos as isize', '-2 - e')} }` : '';
  const cut = recovery ? shared.quoteCut(ir, name) : null, cutE = cut === null ? '' : `let e = if total && (e < 0 || b.get(e as usize).map_or(false, |c| *c > 32 && *c != ${cut.end})) { let z = ${cut.fn}(src, pos as isize, e); if z >= 0 { ${errAt} = Some(LexErr { kind: 4, off: pos as isize, end: z }); z } else { e } } else { e }; `;
  const scan = `{ let e = ${shared.scanner(name)}(src, pos as isize); ${cutE}if e >= 0 { let e = e as usize; ${ext}${slashRecRs(ir, name)}${push}pos = e; continue; }${escErr} }`;
  const g = shared.tokenAsks(ir, t);
  if (g) {
    const asks = [...(g.next !== null ? [`pos + 1 < b.len() && b[pos + 1] == ${g.next}`] : []), ...(g.mask ? [`gw & ${g.mask} == ${g.val}`] : []), ...(g.first ? ['(st.pending_nl || !st.prev().0)'] : [])];
    return `        if ${asks.join(' && ')} ${scan}`;
  }
  return rxTok !== undefined && name === rxTok ? `        if ${ir.slash ? `rx_lc(tr.as_deref_mut(), pos, !st.prev_is_value())` : '!st.prev_is_value()'} ${scan}` : `        ${scan}`;
}

/** A Rust byte-string literal of text's UTF-8 bytes (printable ASCII as is, the rest escaped). */
function rsByteStr(text: string): string {
  let out = 'b"';
  for (const byte of Buffer.from(text, 'utf8')) {
    out += byte >= 0x20 && byte < 0x7f && byte !== 0x22 && byte !== 0x5c ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, '0')}`;
  }
  return out + '"';
}

function rustByteLit(b: number): string {
  if ((b >= 97 && b <= 122) || (b >= 65 && b <= 90) || (b >= 48 && b <= 57)) return `b'${String.fromCharCode(b)}'`;
  if ([33, 35, 36, 37, 38, 42, 43, 44, 45, 46, 47, 58, 59, 61, 63, 64, 94, 95].includes(b)) return `b'${String.fromCharCode(b)}'`;
  return String(b);
}

function rustMatchLabels(bytes: number[]): string {
  const sorted = [...bytes].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const lo = sorted[i];
    let hi = lo;
    while (i + 1 < sorted.length && sorted[i + 1] === hi + 1) hi = sorted[++i];
    if (lo === hi) {
      parts.push(rustByteLit(lo));
    } else {
      const ls = rustByteLit(lo), hs = rustByteLit(hi);
      parts.push(ls.startsWith('b') && hs.startsWith('b') ? `${ls}..=${hs}` : `${lo}..=${hi}`);
    }
  }
  return parts.join(' | ');
}

function buildLexCandidates(
  ir: ParserIR, shared: SharedAlgorithms, stateful: boolean, ids: LexIdPlan, rxTok: string | undefined,
  punctLine: (p: string) => string, errAt: string, recovery: boolean,
): { codes: string[]; firsts: (LexFirstBytes | null)[] } {
  const identLike = new Set(ir.identLike);
  const codes: string[] = [];
  const firsts: (LexFirstBytes | null)[] = [];
  for (const t of shared.scannedTokens(ir)) {
    codes.push(scanTok(ir, t, shared, stateful, ids, rxTok, identLike, errAt, recovery));
    firsts.push(lexTokFirstBytes(t));
  }
  if (recovery) for (const t of shared.openTokens(ir)) {
    codes.push(openTok(ir, t, shared, stateful, ids, errAt));
    firsts.push(lexTokFirstBytes(t));
  }
  for (const p of ir.puncts) {
    codes.push(punctLine(p));
    firsts.push(punctFirstBytes(p));
  }
  return { codes, firsts };
}

/** Shared first-byte dispatch for all lexFrom variants in this target. */
// `armHead`: code that runs first in the arm of one ASCII byte (and nowhere else), for a test that
// only that byte can pass.
// `taken`: the bytes specialAsciiArms take whole, no matter which token could begin with one (rustc refuses a label no byte can reach).
function renderLexByteDispatchRust(codes: string[], firsts: (LexFirstBytes | null)[], indent: string, specialAsciiArms: string, taken: number[], nonAsciiWsCheck: string, armHead: { byte: number; code: string } | null = null, moreHeads: Map<number, string> = new Map()): string {
  const { arms: all, fallbackIndices } = buildLexDispatchPlan(firsts);
  const arms = all.map((a) => ({ ...a, bytes: a.bytes.filter((b) => !taken.includes(b)) })).filter((a) => a.bytes.length);
  const fallback = fallbackIndices.map((i) => codes[i]).join('\n');
  let matchArms = specialAsciiArms;
  // A byte no candidate starts with gets an arm of its own for the head code.
  if (armHead && !arms.some((a) => a.bytes.includes(armHead.byte))) matchArms += `${indent}        ${rustMatchLabels([armHead.byte])} => {\n${armHead.code}${indent}        }\n`;
  for (const [byte, code] of moreHeads) if (!arms.some((a) => a.bytes.includes(byte))) matchArms += `${indent}        ${rustMatchLabels([byte])} => {\n${code}${indent}        }\n`;
  for (const arm of arms) {
    matchArms += `${indent}        ${rustMatchLabels(arm.bytes)} => {\n`;
    if (armHead && arm.bytes.includes(armHead.byte)) matchArms += armHead.code;
    matchArms += [...new Set(arm.bytes.map((b) => moreHeads.get(b) ?? ''))].join('');
    matchArms += arm.indices.map((i) => codes[i]).join('\n') + '\n';
    matchArms += `${indent}        }\n`;
  }
  return `${indent}        if c >= 128 {
${nonAsciiWsCheck}${fallback}
${indent}        } else {
${indent}        match b[pos] {
${matchArms}${indent}        _ => {}
${indent}        }
${indent}        }`;
}

// The lexer of a grammar with an element region (ElementPlan): the frame stack is the template
// stack, and the frame decisions are the shared family's (lex-family.ts elementFns); what is here
// is their placement in the dispatch loop and the token push.
function elementLexerRust(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, p: {
  recovery: boolean; head: string; scans: string; tplFn: string; lexCodes: string[]; lexFirsts: (LexFirstBytes | null)[]; specialArms: string; takenBytes: number[]; nonAscii: string;
  tplCloseTest: string; tplOpenPreCheck: string; closeByte: number | null; uniIdentOrPanic: string; pavHot: string; lexStacks: string; takeStk: (f: string) => string; tplEof: string;
}): string {
  const el = ir.elements!, rx = ir.regexCtx, tpl = ir.tpl, sig = el.signature, raw = elementTagAt(el), ia = elementInertAt(el), ir_ = !!el.root?.inert, dirs = !!el.directives;
  const operand = el.entry === 'operand', root = el.root;
  // A total lex ends a raw body at an unfinished close tag (lex-family.ts lexElCut): its last error. In a root region the element
  // ends there as its close tag ends it.
  const cut = p.recovery && shared.hasCut(ir);
  // (target-ts.ts elementLexerTS: the open tag asks the raw functions for the kind alone in a total lex; t: the name's token)
  const feAt = cut && root ? 'if total { src.len() as isize - 1 } else { fe }' : 'fe', rawOpen = (at: string, rl = 'rl'): string => `let (re, rk, ${rl}) = ${shared.elementFn('raw')}(src, t.off as isize, t.end as isize, ${at}, st.la_end);`, kindAt = el.rawText.some((r) => r.unless !== null) ? 'pos' : 'src.len()';
  const rawBody = (which: 'raw' | 'rootRaw'): string => { const f = (at: string) => `${shared.elementFn(which)}(src, t.off as isize, t.end as isize, ${at} as isize, st.la_end)`; return `let (re, rk, rl) = ${cut ? `if total { let (re, rl) = ${shared.elementFn('cut')}(src, t.off as isize, t.end as isize, pos as isize, st.la_end); (re, ${f(kindAt)}.1, rl) } else { ${f('pos')} }` : f('pos')}; st.la_end = rl;${cutStep}`; };
  const lookRs = `st.la_end.max(${shared.elementFn('blanks')}(src, fe + ${tlen(el.tagOpen + el.closeMarker)} + (t.end - t.off) as isize) + 1)`, cutAtFe = `${shared.elementFn('cutAt')}(src, t.off as isize, t.end as isize, fe)`;
  const cutLook = (kind: string): string => (cut ? `if !total { st.la_end = rl; } else if ${kind} != 0 { st.la_end = ${lookRs}; }` : 'st.la_end = rl;');
  const cutPush = (test: string): string => (cut && root ? `${test} && (!total || ${cutAtFe})` : test);
  const cutStep = !cut ? '' : `
            if total && ${shared.elementFn('cutAt')}(src, t.off as isize, t.end as isize, re) {
                st.err = Some(LexErr { kind: 4, off: pos as isize, end: re });${root?.raw ? `
                let (rw, _, _${ir_ ? ', rb' : ''}) = ${shared.elementFn('root')}(src, st.template_stack[0] as isize, 2, t.kid as isize, t.off as isize, t.end as isize, 0, 0, re, st.la_end${ir_ ? ', st.inert_root' : ''});
                st.template_stack[0] = rw as i64;${ir_ ? ' st.inert_root = rb;' : ''}` : root?.inert ? `
                if st.template_stack[0] >= ${EL_INERT} {
                    let (rw, rb) = ${shared.elementFn('inertEnd')}(st.template_stack[0] as isize, 2, t.kid as isize, 0, st.inert_root);
                    st.template_stack[0] = rw as i64; st.inert_root = rb;
                }` : ''}
            }`;
  if (operand && !rx) throw new Error('portable: an operand element entry needs the regex context (prevIsValue)');
  const L = tlen(el.tagOpen);
  // (a root region has no holes and is never entered from code)
  const consts = `const _LID_EL_OPEN: u16 = ${lidOf(ids, el.tagOpen)};
const _LID_EL_CLOSE: u16 = ${lidOf(ids, el.tagClose)};
${root ? `const _LID_EL_MARK: u16 = ${lidOf(ids, el.closeMarker)};` : `const _LID_HOLE_OPEN: u16 = ${lidOf(ids, el.holeOpen)};
const _LID_HOLE_CLOSE: u16 = ${lidOf(ids, el.holeClose)};`}${elementReadsEq(el) ? `\nconst _LID_EQ: u16 = ${lidOf(ids, '=')};` : ''}
`;
  const rxFields = rx ? 'base: usize, prev0: (bool, u16, u16), bp0: (bool, u16), paren_head: Vec<bool>, last_close: bool, last_bang: bool, ' : '';
  const inl = `    ${RS_INLINE}\n`;
  const methods = `${rx ? `${inl}    fn prev(&self) -> (bool, u16, u16) {
        let n = self.acc.len();
        if n > self.base { (true, self.acc[n - 1].kid, self.acc[n - 1].lid) } else { self.prev0 }
    }
${inl}    fn prev2(&self) -> (bool, u16) {
        let n = self.acc.len();
        if n > self.base + 1 { (true, self.acc[n - 2].lid) } else if n > self.base { (self.prev0.0, self.prev0.2) } else { self.bp0 }
    }
${inl}    fn prev_is_value(&self) -> bool {
        // in a tag nothing is a regex; the token that ended an element is a value
        if self.acc.len() as isize <= self.value_to { return true; }
        let (has_prev, prev_kid, prev_lid) = self.prev();
        if !has_prev { return false; }
        ${valueRs(shared, 'prev_kid', 'prev_lid', `{ let (has_prev2, bp_lid) = self.prev2(); has_prev2 && ${rsFlag('_MEM', 'bp_lid')} }`, 'self.last_close', 'self.last_bang')}
    }
${operand ? `    /// Where an operand may start (an operand element entry): not after a value, nor after a member
    /// accessor (regexContext.memberAccessTexts: a name follows it, so \`a?.<T>(x)\` opens no element).
    fn operand_starts(&self) -> bool { if self.prev_is_value() { return false; } let (has_prev, _, prev_lid) = self.prev(); !(has_prev && ${rsFlag('_MEM', 'prev_lid')}) }
` : ''}` : ''}${inl}${rsPush('self.acc', 'self.total')}${inl}    fn emit(&mut self, off: usize, end: usize, ${root?.voids ? 'mut ' : ''}kid: u16, lid: u16) {
${root ? `        // a root region: the token at a tag's name position (the root frame's EL_NAME_AT bit) ends
        // it, unless it is a closeMarker; in an open tag a void name is of the void kind
        let rf = self.template_stack[0];
        if ${root.raw || root.inert ? `rf & ${EL_NAME_AT} != 0` : `rf >= ${EL_NAME_AT}`} && (kid != 0 || lid != _LID_EL_MARK) {
            self.template_stack[0] = rf - ${EL_NAME_AT};
${root.voids ? `            if kid == ${kidOf(ids, root.tagName)} && (rf >> 2) & 3 == 1 && ${shared.elementFn('void')}(self.src, off as isize, end as isize) { kid = ${kidOf(ids, root.voids.token)}; }
` : ''}        }
` : ''}${rx ? `        if lid == _LID_LPAREN { let (has_prev2, bp_lid) = self.prev2(); let (_, prev_kid, prev_lid) = self.prev(); let is_member = has_prev2 && ${rsFlag('_MEM', 'bp_lid')}; self.paren_head.push(!is_member && prev_kid == _KID_IDENT && ${rsFlag('_PHK', 'prev_lid')}); }
        else if lid == _LID_RPAREN { self.last_close = self.paren_head.pop().unwrap_or(false); }
        if ${p.pavHot} { self.last_bang = self.prev_is_value(); }
` : ''}        self.push(off, end, kid, lid);
    }
    /// The frame stack's top changed: whether the loop head has work (an element or raw frame on
    /// top), and to which token count the previous token is a
    /// value (in a tag: every; else the token that ended an element, if it is the last).
${inl}    fn refresh(&mut self) {
        let top = self.template_stack.last().copied().unwrap_or(0);
        self.hot = top & 2 != 0;
${rx ? `        self.value_to = if top & 3 == 2 && top & 12 != 0${dirs ? ' && top & 12 != 12' : ''} { isize::MAX } else { self.el_end_at };\n` : ''}    }
`;
  const struct = `struct ElScan<'a> { ${root?.voids ? "src: &'a str, " : ''}acc: &'a mut Vec<Tok>, total: usize, pending_nl: bool, err: Option<LexErr>, ${rxFields}template_stack: Vec<i64>, hot: bool, el_end_at: isize, ${rx ? 'value_to: isize, ' : ''}tag_angle: isize, la_end: isize, ${raw ? 'tag_at: Vec<i64>, ' : ''}${ia ? 'inert_at: isize, ' : ''}${ir_ ? 'inert_root: isize, ' : ''}}
impl<'a> ElScan<'a> {
${methods}}
`;
  const enter = `            st.template_stack.push(6); st.refresh(); bound = 0; st.emit(pos, pos + ${L}, 0, _LID_EL_OPEN);${raw ? ' st.tag_at.push(st.acc.len() as i64 - 1);' : ''} st.tag_angle = 0; pos += ${L}; continue;\n`;
  const at = (lit: string) => startByteEq('pos', lit);
  // a tagOpen that opens no tag (tagStart) is the ordinary scan's
  // (in a directive head, code inside an element frame, a tagOpen opens no element; nor in a tag
  // where the grammar puts none: the ordinary scan lexes it there, grammar-analysis.ts tagOpenInTag)
  const opensTag = `${at(el.tagOpen)}${el.tagStart ? ` && ${shared.elementFn('tagStart')}(src, (pos + ${L}) as isize)` : ''}${dirs || !el.tagOpenInTag ? ' && st.template_stack.last().map_or(true, |&t| t & 3 != 2)' : ''}`;
  const entry = !operand ? `        if ${opensTag} {\n${enter}        }\n`
    : !el.head ? `        if ${opensTag} && st.operand_starts() {\n${enter}        }\n`
    : `        if ${opensTag} && st.operand_starts() {
            let (op, re) = ${shared.elementFn('opens')}(src, pos as isize);
            if re > st.la_end { st.la_end = re; }
            if op == 1${sig ? ' && st.tag_angle == 0 && rx_lc(tr.as_deref_mut(), pos, true)' : ''} {
${enter}            }
        }
`;
  const holeClose = `        if st.template_stack.last() == Some(&1) && ${at(el.holeClose)} {
            st.emit(pos, pos + ${tlen(el.holeClose)}, 0, _LID_HOLE_CLOSE); st.template_stack.pop(); st.refresh(); if st.hot { bound = 0; } pos += ${tlen(el.holeClose)}; continue;
        }
`;
  const inName = elementInnerName(el, ids, 'st.acc.len()', (i, f) => `st.acc[st.acc.len() - ${i}].${f}`);
  const inner = `        if st.template_stack.last().map_or(false, |&t| t & 3 == 2 && t & 12 != 0) && st.tag_angle == 0 && ${inName} {
            let (ie, ik, il) = ${shared.elementFn('inner')}(src, pos as isize, st.la_end); st.la_end = il;
            if ie >= 0 { st.emit(pos, ie as usize, ik as u16, 0); pos = ie as usize; continue; }
        }
`;
  const heads = new Map<number, string>();
  let pre = '';
  const place = (lit: string, code: string) => { const u = Buffer.from(lit, 'utf8')[0]!; if (u >= 128 || [9, 10, 11, 12, 13, 32].includes(u)) pre += code; else heads.set(u, (heads.get(u) ?? '') + code); };
  if (!root) { place(el.tagOpen, entry); place(el.holeClose, holeClose); }
  for (const u of shared.elementInner(ir)) place(String.fromCharCode(u), inner);
  if (tpl) { if (p.closeByte !== null) place(tpl.interpClose, p.tplCloseTest); else pre += p.tplCloseTest; pre += p.tplOpenPreCheck; }
  const cascade = renderLexByteDispatchRust(p.lexCodes, p.lexFirsts, '        ', p.specialArms, p.takenBytes, p.nonAscii, null, heads);
  // The text step: the frame of `<Name>` goes where its text is code, since its three tokens are the same in both readings;
  // a text a parameter list can begin in is recorded with the slash tokens (the parser may read it as code).
  // (a unit the frame has nothing for is the ordinary scan's at once)
  const plain = shared.elementPlain(ir);
  const frameStep = `        if let Some(&fr) = st.template_stack.last() { if fr & 3 == 2${plain ? ` && !${plain}(fr as isize, b[pos] as isize)` : ''} {
${elementReadsEq(el) ? `            let after_eq = st.acc.last().map_or(false, |t| t.lid == _LID_EQ);
` : ''}${inName !== null && !innerInArm(el) ? `            let in_name = ${inName};
` : ''}            let (fe, fk, fl, ft, fp, fa, fla${ia ? ', fia' : ''}) = ${shared.elementFn('frame')}(src, pos as isize, fr as isize, st.tag_angle, ${elementReadsEq(el) ? 'after_eq, ' : ''}${inName !== null && !innerInArm(el) ? 'in_name, ' : ''}st.la_end${ia ? ', st.inert_at' : ''}${dirs ? ', st.paren_head.len() as isize' : ''});
            st.la_end = fla;${ia ? ' st.inert_at = fia;' : ''}
            if fe >= 0 {
${dirs ? `                // a directive opener: its frame (or a code block's hole) is pushed before its token
                if fe as usize == pos { st.template_stack.push(fp as i64);${raw ? ' if fp & 3 == 2 { st.tag_at.push(-1); }' : ''} st.refresh(); continue; }
` : ''}${elementSkipsText(ir) || el.tagBlank ? `                // a skipped text token (a comment in text)${el.tagBlank ? ' or a tag\'s whitespace' : ''}: no token
                if fk < 0 { if _lx_has_line_term(&b[pos..fe as usize]) { st.pending_nl = true; }${root ? ' *st.template_stack.last_mut().unwrap() = ft as i64;' : ''} pos = fe as usize; continue; }
` : ''}${sig ? `                // text after \`<Name>\`: code where the guess or the parser's demand says so (REGIONS.md, typeParameters)
                if fk == ${kidOf(ids, el.text!)} && st.acc.len() > 2 && st.acc[st.acc.len() - 1].lid == _LID_EL_CLOSE {
                    let (gv, gr) = ${shared.elementFn('guess')}(src, pos as isize);
                    let (n3, below) = (st.acc.len() - 3, st.template_stack.len().wrapping_sub(2));
                    if st.acc[n3 + 1].kid == _KID_IDENT && st.acc[n3].lid == _LID_EL_OPEN && st.template_stack.get(below).map_or(true, |&t| t & 3 != 2) {
                        // (only here do the tokens depend on the read: an edit's relex may not see three tokens elsewhere)
                        if gr > st.la_end { st.la_end = gr; }
                        if !rx_lc(tr.as_deref_mut(), st.acc[n3].off as usize, gv < 2) { st.template_stack.pop();${raw ? ' st.tag_at.pop();' : ''} st.refresh(); continue; }
                    }
${hasSlashSkips(ir) ? '                    if gv > 0 { if let Some(x) = tr.as_mut() { x.sl.push(st.acc.len() as u32); } }\n' : ''}                }
` : ''}                st.emit(pos, fe as usize, fk as u16, fl as u16);
${raw ? `                // each element frame's current tag: the index of its tagOpen token (the name is the next)
                if fl as u16 == _LID_EL_OPEN { let at = st.acc.len() as i64 - 1; if fp == 6 { st.tag_at.push(at); } else if (fr >> 2) & 3 == 0 { *st.tag_at.last_mut().unwrap() = at; } }
${dirs ? '                if fp == 10 { st.tag_at.push(-1); }\n' : ''}` : ''}                if ft < 0 { st.template_stack.pop();${raw ? ' st.tag_at.pop();' : ''}${dirs ? ' if ft == -1 { st.el_end_at = st.acc.len() as isize; }' : ' st.el_end_at = st.acc.len() as isize;'} } else { *st.template_stack.last_mut().unwrap() = ft as i64; }
                if fp != 0 { st.template_stack.push(fp as i64); }
${root?.inert && !root.raw ? `                // a tag of an inert element ended (the root word holds inert state): the open elements of the inert
                // subtree, from the tag's name token and the token before its tagClose (lexElInertEnd)
                if fl as u16 == _LID_EL_CLOSE && fr >= ${EL_INERT} && (fr >> 2) & 3 != 0 {
                    let sb = (fr >> 2) & 3; let i = (st.tag_at[0] + sb) as usize; let last = st.acc.len() - 1;
                    let k = if i < last { st.acc[i].kid as isize } else { 0 };
                    let (rw, rb) = ${shared.elementFn('inertEnd')}(st.template_stack[0] as isize, sb as isize, k, st.acc[last - 1].lid as isize, st.inert_root);
                    st.template_stack[0] = rw as i64; st.inert_root = rb;
                }
` : ''}${root?.raw ? `                // a root tag ended: the root's element count and the raw body it opens (lexElRoot); the
                // attribute condition walks the tag's tokens (lexElAttr)
                if fl as u16 == _LID_EL_CLOSE && (fr >> 2) & 3 != 0 {
                    let sb = (fr >> 2) & 3; let i = (st.tag_at[0] + sb) as usize; let last = st.acc.len() - 1;
                    let (k, na, nb) = if i < last { let t = st.acc[i]; (t.kid as isize, t.off as isize, t.end as isize) } else { (0, 0, 0) };
${root.raw.some((r) => r.unless) ? `                    let mut cs = 0isize;
                    if i < last && sb == 1 && ${root.inert ? `fr & ${EL_INERT - 1}` : 'fr'} < ${EL_ROOT_STEP} { for j in i + 1..=last { let t = st.acc[j]; cs = ${shared.elementFn('attr')}(src, cs, t.off as isize, t.end as isize, st.acc[j - 1].end as isize, t.lid as isize); } }
` : '                    let cs = 0isize;\n'}                    let (rw, rp, rl${ir_ ? ', rb' : ''}) = ${shared.elementFn('root')}(src, st.template_stack[0] as isize, sb as isize, k, na, nb, st.acc[last - 1].lid as isize, cs, ${feAt}, st.la_end${ir_ ? ', st.inert_root' : ''});
                    st.template_stack[0] = rw as i64; ${cut ? 'let t = st.acc[i]; ' : ''}${cutLook('rp')}${ir_ ? ' st.inert_root = rb;' : ''} if ${cutPush('rp != 0')} { st.template_stack.push(rp as i64); }
                }
` : el.rawText.length ? `                // an open tag ended: a raw-text name gives its body to a raw frame (kind 3), lexed next
                if fl as u16 == _LID_EL_CLOSE && (fr >> 2) & 3 == 1 && st.tag_angle == 0 {
                    let i = (*st.tag_at.last().unwrap() + 1) as usize;
                    if i + 1 < st.acc.len() { let t = st.acc[i]; ${cut ? `if total { ${rawOpen(root ? 'src.len() as isize - 1' : 'fe', '_')} if rk != 0 { st.la_end = ${lookRs}; if re > fe${root ? ` && ${cutAtFe}` : ''} { st.template_stack.push(3); } } } else { ` : ''}${rawOpen('fe')} st.la_end = rl; if rk != 0 && re > fe { st.template_stack.push(3); }${cut ? ' }' : ''} }
                }
` : ''}                st.refresh(); st.tag_angle = fa; pos = fe as usize; continue;
            }
${root?.noSelf.length ? `            // in a raw-text open tag that ignores a self-close, the closeMarker before its tagClose is no token
            if (fr >> 2) & 3 == 1 {
                let i = (*st.tag_at.last().unwrap() + 1) as usize;
                if i < st.acc.len() { let t = st.acc[i]; let ne = ${shared.elementFn('noSelf')}(src, t.off as isize, t.end as isize, pos as isize); if ne >= 0 { st.pending_nl = false; pos = ne as usize; continue; } }
            }
` : ''}        } }
${el.rawText.length ? `        if st.template_stack.last() == Some(&3) {
            let t = st.acc[(*st.tag_at.last().unwrap() + 1) as usize];
            ${rawBody('raw')}
            ${cut && !root ? 'if re as usize > pos { ' : ''}st.emit(pos, re as usize, rk as u16, 0);${cut && !root ? ' }' : ''} st.template_stack.pop(); st.refresh(); pos = re as usize; continue;
        }
` : ''}${root?.raw ? `        if st.template_stack.last() == Some(&${EL_ROOT_RAW}) {
            let t = st.acc[(st.tag_at[0] + 1) as usize];
            ${rawBody('rootRaw')}
            ${cut && !root ? 'if re as usize > pos { ' : ''}st.emit(pos, re as usize, rk as u16, 0);${cut && !root ? ' }' : ''} st.template_stack.pop(); st.refresh(); pos = re as usize; continue;
        }
` : ''}`;
  // The plain rounds (code outside element frames) are the inner loop, whose only bound is
  // \`bound\`: the input's end while no element work is pending, so its condition is the plain
  // lexer's; one round (pos + 1) after the frame step lexed nothing; 0 once a round makes work (an
  // element entered or back on top). The work (\`hot\`, kept by every change of the
  // frame stack's top) is the outer loop's, so no plain round tests it.
  const more = `pos < n && (limit == 0 || st.acc.len() - base < limit)`;
  const loop = `    loop {
        if !(${more}) {
            break;
        }
        let mut bound = n;
        if st.hot {
${frameStep}        bound = pos + 1;
        }
    while pos < bound && (limit == 0 || st.acc.len() - base < limit) {
        let c = b[pos] as u32;
${pre}${cascade}
${p.uniIdentOrPanic}
    }
    }`;
  const rxParams = rx ? 'prev_lid: u16, prev_kid: u16, bp_lid: u16, has_prev: bool, has_prev2: bool, paren_head: Vec<bool>, last_close: bool, last_bang: bool, ' : '';
  const rxTy = rx ? 'u16, u16, u16, bool, bool, Vec<bool>, bool, bool, ' : '';
  const rxInit = rx ? 'base, prev0: (has_prev, prev_kid, prev_lid), bp0: (has_prev2, bp_lid), paren_head, last_close, last_bang, ' : '';
  const rxOut = rx ? 'let ((has_prev, prev_kid, prev_lid), (has_prev2, bp_lid)) = (st.prev(), st.prev2());\n    ' : '';
  const rxRet = rx ? 'prev_lid, prev_kid, bp_lid, has_prev, has_prev2, st.paren_head, st.last_close, st.last_bang, ' : '';
  return `${p.head}${consts}${p.lexStacks}${p.scans}${p.tplFn}${struct}${LEX_FROM_ATTR}fn lex_from<'a>(src: &'a str, mut pos: usize, pending_nl: bool, ${rxParams}template_stack: Vec<i64>, el_ended: bool, tag_angle: isize, la_end: isize, ${raw ? 'tag_at: Vec<i64>, ' : ''}${ia ? 'inert_at: isize, ' : ''}${ir_ ? 'inert_root: isize, ' : ''}acc: &mut Vec<Tok>, limit: usize) -> (usize, bool, ${rxTy}Vec<i64>, bool, isize, isize${raw ? ', Vec<i64>' : ''}${ia ? ', isize' : ''}${ir_ ? ', isize' : ''}, Option<LexErr>) {
    let b = src.as_bytes();
    let n = b.len();
    let base = acc.len();
    // el_end_at: the token count after the token that ended an element (-1: none)
    let mut st = ElScan { ${root?.voids ? 'src, ' : ''}acc, total: if pos == 0 { n } else { 0 }, pending_nl, err: None, ${rxInit}template_stack, hot: false, el_end_at: if el_ended { base as isize } else { -1 }, ${rx ? 'value_to: -1, ' : ''}tag_angle, la_end, ${raw ? 'tag_at, ' : ''}${ia ? 'inert_at, ' : ''}${ir_ ? 'inert_root, ' : ''}};
${root ? `    // the root frame, at the bottom of the stack: the file is its children
    if st.template_stack.is_empty() { st.template_stack.push(${EL_ROOT_FRAME});${raw ? ' st.tag_at.push(-1);' : ''} }
` : ''}    st.refresh();
${loop}
${p.tplEof}    ${rxOut}(pos, st.pending_nl, ${rxRet}st.template_stack, st.acc.len() as isize == st.el_end_at, st.tag_angle, st.la_end${raw ? ', st.tag_at' : ''}${ia ? ', st.inert_at' : ''}${ir_ ? ', st.inert_root' : ''}, st.err)
}
${RS_LEX_FN}/// Lexes src into toks, replacing what it held and keeping its capacity (a reused builder's buffer);
/// the lexer error, if any.
fn lex_into<'a>(src: &'a str, toks: &mut Vec<Tok>, stk: &mut LexStacks) -> Option<LexErr> {
    toks.clear();
    let r = lex_from(src, 0, false, ${rx ? `0, 0, 0, false, false, ${p.takeStk('paren_head')}, false, false, ` : ''}${p.takeStk('template_stack')}, false, 0, 0, ${raw ? (root ? `${p.takeStk('tag_at')}, ` : 'Vec::new(), ') : ''}${ia ? '-1, ' : ''}${ir_ ? '-1, ' : ''}toks, 0);
    ${rx ? 'stk.paren_head = r.7; ' : ''}stk.template_stack = r.${rx ? 10 : 2};${root && raw ? ` stk.tag_at = r.${rx ? 14 : 6};` : ''}
    r.${(rx ? 14 : 6) + (raw ? 1 : 0) + (ia ? 1 : 0) + (ir_ ? 1 : 0)}
}`;
}

// Newline mode: every line break outside flow delimiters is a NEWLINE token spanning the break.
function newlinePartsRs(nl: NewlineCfg, ids: LexIdPlan): { consts: string; fields: string; init: string; ws: string; hooks: string; wsFrom: string; hooksFrom: string } {
  // Byte-oriented: ASCII ws by lead byte; non-ASCII via UTF-8 decode (JS \\s set).
  // LS/PS excluded: they fall to the unexpected-character panic, matching the interpreter.
  const ws = (push: string) => `        if c == 32 || c == 9 || c == 11 || c == 12 { pos += 1; while pos < n && matches!(b[pos], 9 | 11 | 12 | 32) { pos += 1; } continue; }
        if c == 10 || c == 13 {
            let s = pos;
            pos += 1; if c == 13 && pos < n && b[pos] == 10 { pos += 1; }
            if st.flow_depth == 0 { st.${push}(s, pos, _KID_NLTOK, 0); }
            st.pending_nl = true;
            continue;
        }
        if c >= 0xC2 { if let Some((ch, w)) = _char_at(src, pos) { if _is_js_ws(ch) && ch != '\\u{2028}' && ch != '\\u{2029}' { pos += w; continue; } } }
`;
  return {
    consts: `const _KID_NLTOK: u16 = ${kidOf(ids, nl.token)};
static _FLOW_D: [i8; ${ids.lids.length}] = [${lidDeltaTable(ids, nl.flowOpen, nl.flowClose).join(', ')}];
`,
    fields: 'flow_depth: i64',
    init: 'flow_depth: 0',
    ws: ws('emit'),
    wsFrom: ws('push_tok'),
    hooks: `        if kid == 0 { let d = ${rsFlag('_FLOW_D', 'lid')}; if d != 0 { self.flow_depth = (self.flow_depth + d as i64).max(0); } }
`,
    hooksFrom: `        if kid == 0 { let d = ${rsFlag('_FLOW_D', 'lid')}; if d != 0 { flow_depth = (flow_depth + d as i64).max(0); } }
`,
  };
}

/** uni-ident.ts's identifier classes, its lookup, and the code point at a char boundary.
 *  Rust's std has `is_alphanumeric` but no ID_Start / ID_Continue query, hence the table. */
function rsUniIdentTables(ir: ParserIR): string {
  const p = uniIdentPlan(ir.identClasses);
  // In range by construction: every index the plan's lookup forms is inside its string.
  const l = uniLookup(p, (k) => `(unsafe { *_UNI_T.get_unchecked(${k} as usize) } as u32)`);
  return `static _UNI_T: &[u8; ${p.data.length}] = b"${p.data.replace(/\\/g, '\\\\')}";
// uni-ident.ts's class of cp: 0 neither, 1 IdentifierPart only, 2 IdentifierStart too.
${RS_INLINE} fn _uni_class(cp: u32) -> u32 {
    if cp < ${p.flatLen} { return ${l.flat}; }
    if ${l.top} >= ${p.topLen} { return 0; }
    let mut i: u32;
${l.steps.map((e) => `    i = ${e};\n    if i < ${l.uniform} { return i; }\n`).join('')}    ${l.result}
}
// The code point starting at byte e of valid UTF-8, and its width; a byte inside a
// character (e is no boundary) is no code point (0x110000, in neither class).
${RS_INLINE} fn _lx_cp(b: &[u8], e: usize) -> (u32, usize) {
    let c = b[e] as u32;
    if c < 0xC0 { return (if c < 0x80 { c } else { 0x110000 }, 1); }
    if c < 0xE0 { return ((c & 0x1F) << 6 | (b[e + 1] & 0x3F) as u32, 2); }
    if c < 0xF0 { return ((c & 0x0F) << 12 | ((b[e + 1] & 0x3F) as u32) << 6 | (b[e + 2] & 0x3F) as u32, 3); }
    ((c & 0x07) << 18 | ((b[e + 1] & 0x3F) as u32) << 12 | ((b[e + 2] & 0x3F) as u32) << 6 | (b[e + 3] & 0x3F) as u32, 4)
}
`;
}

/** Exact-size lid/kid flag tables as `static` (single .rodata copy; avoid const duplication). */
function rsBoolArr(name: string, flags: boolean[]): string {
  return `static ${name}: [bool; ${flags.length}] = [${flags.map((b) => (b ? 'true' : 'false')).join(', ')}];`;
}
/** Bounds-check-free flag load (table len == plan lids/kids len; ids always in range). */
const rsFlag = (table: string, idExpr: string) =>
  `(unsafe { *${table}.get_unchecked(${idExpr} as usize) })`;
const valueRs = (shared: SharedAlgorithms, kid: string, lid: string, member: string, lc: string, lb: string): string => shared.valueRule({ postfix: rsFlag('_PAV', lid), lb, ident: `${kid} == _KID_IDENT`, word: rsFlag('_RXT', lid), member, close: `${lid} == _LID_RPAREN`, lc, kind: rsFlag('_DIVK', kid), text: rsFlag('_DIVT', lid) });
/** Small lid-set membership as integer OR-chain (avoids every-token table load for tiny sets). */
function rsLidAny(ids: LexIdPlan, texts: readonly string[], idExpr: string): string {
  const ls = [...new Set(texts.map((t) => lidOf(ids, t)).filter((i) => i > 0))];
  if (ls.length === 0) return 'false';
  return ls.map((l) => `${idExpr} == ${l}`).join(' || ');
}

// A markup container's tests (parser-ir.ts MkOp) over the cursor, printed by need: the register
// self.mk is the index of the element's name token; the name tests are the shared family's
// (lex-family.ts containerFns).
function markupRuntimeRs(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms): string {
  const m = ir.container;
  if (!m) return '';
  const tagOpen = ir.elements!.tagOpen;
  const fn = (which: 'same' | 'optional' | 'trigger'): string => shared.markupFn(which);
  const isName = m.nameKinds.map((k) => `u.kid == ${kidOf(ids, k)}`).join(' || ') || 'false';
  const f = (op: string, body: string): string => (rsNeed(`mk_${op}`) ? `    ${RS_INLINE}\n    fn mk_${op}(&mut self) -> bool {\n        ${body}\n    }\n` : '');
  return f('open', 'self.mk = self.pos - 1; true') + f('more', `let t = self.peek();
        if t.lid != ${lidOf(ids, tagOpen)} { return true; }
        self.saw(self.pos + 2);
        if self.pos + 1 >= self.toks.len() { return true; }
        let (u, o) = (self.toks[self.pos + 1], self.toks[self.mk]);
        !((${isName}) && ${fn('trigger')}(self.src, o.off as isize, o.end as isize, u.off as isize, u.end as isize))`)
    + (m.back && rsNeed('mk_same') ? `    ${RS_INLINE}\n    fn mk_text(&self, i: usize, j: usize) -> bool { let (o, t, s) = (self.toks[i], self.toks[j], self.src.as_bytes()); s[o.off as usize..o.end as usize] == s[t.off as usize..t.end as usize] }\n${rsCursorFns((c) => c === 'mkNames', true)}` : '')
    + f('same', m.back ? `self.${rsLib('mk_names')}(self.mk, ${lidOf(ids, m.back.open)}, ${kidOf(ids, m.back.close)})` : `let (o, t) = (self.toks[self.mk], self.toks[self.pos - 1]); ${fn('same')}(self.src, o.off as isize, o.end as isize, t.off as isize, t.end as isize)`)
    + f('optional', `let o = self.toks[self.mk]; ${fn('optional')}(self.src, o.off as isize, o.end as isize)`);
}
// Indent mode: the lexer is the shared family's (src/ir/indent-family.ts); here its ints become
// tokens, a token's flags beyond nl its own field (Tok.fl), read by the flag steps (rsSteps sameLine).
// recovery: lex_into reads `total` (rsTotalParam; lex_into_t is its copy with it true).
function indentLexerRust(head: string, recovery: boolean, window: boolean): string {
  // the window's lexer of a document (relex-family.ts indFromExtern)
  const from = (total: boolean): string => `fn ${snake(IND_FROM)}${total ? '_total' : ''}(src: &str, at: &[isize], lim: isize) -> (Vec<Tok>, Vec<isize>, Option<LexErr>) {
    let r = ${snake(INDENT_LEX_FN)}(src, at, lim${recovery ? `, ${total}` : ''});
    let mut toks: Vec<Tok> = Vec::new();
    let err = ind_toks(&r, &mut toks, if at.is_empty() { 0 } else { 1 });
    let mut tail = r.len() - ${IND_TAIL.sp};
    if lim >= 0 { tail -= r[r.len() - ${IND_TAIL.sp}] as usize; }
    (toks, r[tail..].to_vec(), err)
}
`;
  return `${head}${RS_LEX_FN}/// Lexes src into toks, replacing what it held and keeping its capacity (a reused builder's buffer);
/// the lexer error, if any.
fn lex_into<'a>(src: &'a str, toks: &mut Vec<Tok>, _stk: &mut LexStacks) -> Option<LexErr> {
    toks.clear();
    ind_toks(&${snake(INDENT_LEX_FN)}(src, &[], -1${recovery ? ', total' : ''}), toks, 0)
}
/// Appends the lexer's list r to toks as tokens (from its first token, or after the resumed one); its error.
fn ind_toks(r: &[isize], toks: &mut Vec<Tok>, from: usize) -> Option<LexErr> {
    let n = r.len();
    if toks.is_empty() { toks.reserve_exact((r[n - 1] as usize).saturating_sub(from)); }
    for i in from..r[n - 1] as usize {
        let kf = r[4 * i + 2];
        toks.push(Tok { off: r[4 * i] as u32, end: r[4 * i + 1] as u32, kid: (kf >> 3) as u16, lid: r[4 * i + 3] as u16, nl: kf & 1 != 0, fl: (kf & ${TOK_COMMENT | TOK_FLOW}) as u8 });
    }
    if r[n - 4] >= 0 { Some(LexErr { kind: r[n - 4] as isize, off: r[n - 3] as isize, end: r[n - 2] as isize }) } else { None }
}
${window ? from(false) + (recovery ? from(true) : '') : ''}`;
}
// The lexer error messages, indent mode's (indent-family.ts INDENT_ERRORS) before the token-stream lexer's.
const rsLexErr = (ir: ParserIR): string => (ir.indent ? RS_LEX_ERR.replace('        0 => format!', `${INDENT_ERRORS.map((x) => `        ${x.kind} => format!("${x.head}${x.quote ? " '{}'" : ''} at offset {}", ${x.quote ? '&src[off..e.end as usize], ' : ''}off),\n`).join('')}        0 => format!`) : RS_LEX_ERR);
function lexer(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, recovery: boolean): string {
  const scanFns = shared.lexScan(ir, recovery);
  const scans = scanFns ? scanFns + '\n' : '';
  const rx = ir.regexCtx;
  const tpl = ir.tpl;
  const nl = ir.newlineCfg;
  const nlRs = nl ? newlinePartsRs(nl, ids) : null;
  const rxOnly = !!(rx && !tpl && !nl);
  const tplOnly = !!(tpl && !rx && !nl);
  const rxTpl = !!(rx && tpl && !nl);
  const rxOrTpl = !!(rx || tpl) && !rxOnly && !tplOnly && !rxTpl;
  const el = ir.elements;
  const stateful = !!(rx || tpl || el);
  const newlineOnly = !!(nl && !rx && !tpl);
  const nlVar = stateful ? 'st.pending_nl' : 'pending_nl';
  const errAt = el ? 'st.err' : 'err';
  // Byte-class dispatch folds whitespace/newline/template-open into the match's jump table so
  // the hot loop does one load + one match, instead of a chain of pre-checks per byte. Newline-mode
  // grammars keep the flow-aware whitespace arms (flow_depth) and do NOT use the folded arms.
  const identKid0 = ir.identToken ? kidOf(ids, ir.identToken) : 0;
  const identTok0 = ir.tokens.find((t) => t.name === ir.identToken);
  const identLid0 = identTok0 ? tokLidRs(shared, ir, identTok0, ids, '&b[pos..e]') : 'lid_of(&b[pos..e])';
  const nonAsciiColdCall = `        let (e, k) = _lex_non_ascii(src, pos);
        if k == 2 { ${stateful ? `${pushAtRs(shared, ir, identTok0 ? shared.tokenLiterals(ir, identTok0, ids.lids.slice(1)) : [])}(pos, e, ${identKid0}, ${identLid0});` : `put(toks, mk_tok(pos, e, pending_nl, ${identKid0}, ${identLid0}), pos, n, 2); pending_nl = false;`} } else if k == 1 { ${nlVar} = true; } else if k == 3 { ${recovery ? `if total { let e = pos + src[pos..].chars().next().map_or(1, |ch| ch.len_utf8()); ${errAt} = Some(LexErr { kind: 0, off: pos as isize, end: pos as isize }); ${stateful ? 'st.emit(pos, e, 0, 0);' : 'put(toks, mk_tok(pos, e, pending_nl, 0, 0), pos, n, 2); pending_nl = false;'} pos = e; continue; } ` : ''}${rsFail(errAt, '0', 'pos as isize', 'pos as isize')} }
        pos = e; continue;
`;
  const nonAsciiWsCheck = nlRs ? '' : `        if c >= 0xC2 { if let Some((ch, w)) = _char_at(src, pos) { if _is_js_ws(ch) { if ch == '\\u{2028}' || ch == '\\u{2029}' { ${nlVar} = true; } pos += w; continue; } } }
`;
  // A whitespace run is consumed in one dispatch round: per byte only "is it still whitespace"
  // is asked; the round's own checks (the loop bound, the template `}` test, the byte match) run
  // once per run. A run after a line break also takes further breaks: the flag is already set; it
  // is mostly indentation, so its spaces are read eight at a time (ws_run).
  const wsNlBytes = nlRs ? [] : [9, 10, 11, 12, 13, 32];
  const wsNlArms = nlRs ? '' : `        9 | 11 | 12 | 32 => { pos += 1; while pos < n && matches!(b[pos], 9 | 11 | 12 | 32) { pos += 1; } continue; }
        10 | 13 => { ${nlVar} = true; pos = ws_run(b, pos + 1); continue; }
`;
  const tplOpenByte = tpl && tlen(tpl.open) === 1 ? firstUnit(tpl.open, UNITS) : null;
  // The element lexer keeps whether the frame stack's top has work (ElScan::refresh).
  const elRefresh = el ? ' st.refresh();' : '';
  // a closer can bring an element frame back on top: the round ends the plain rounds (bound)
  const elRefreshClose = el ? ' st.refresh(); if st.hot { bound = 0; }' : '';
  const tplLits = shared.templateLiterals(ir, ids.lids.slice(1));
  // A total lex delivers a piece the input ends inside (the whole template, or the tail after a
  // hole) as its kind, to the end of input (its diagnostic: lexDiags).
  const tplUnterm = (piece: string, refresh: string): string => (recovery ? `if e == -1 && total { st.emit(pos, n, ${kidOf(ids, piece)}, ${lidCall(piece === '$templateTail' ? tplLits.tail : tplLits.whole, '&b[pos..n]')}); ${errAt} = Some(LexErr { kind: 4, off: pos as isize, end: n as isize });${refresh} pos = n; continue; } ` : '');
  // A total lex closes each template hole still open at the end of input with a zero-width tail
  // there (its diagnostic: lexDiags), innermost first; an element frame stops it.
  const tplEof = recovery && tpl ? `    if total && pos >= n { while let Some(&f) = st.template_stack.last() { ${el ? 'if (f & 3) != 0 { break; } ' : '_ = f; '}st.template_stack.pop(); st.emit(n, n, ${kidOf(ids, '$templateTail')}, ${lidCall(tplLits.tail, '&b[n..n]')}); ${errAt} = Some(LexErr { kind: 4, off: n as isize, end: n as isize }); } }\n` : '';
  const tplOpenArm = tplOpenByte !== null ? `        ${tplOpenByte} => {
            let (interp, e) = _scan_tpl_span(src, pos + ${tlen(tpl!.open)}); ${tplUnterm(tpl!.token, elRefresh)}if e < 0 { ${errAt} = Some(LexErr { kind: 2, off: n as isize, end: 0 }); pos = n; continue; } let e = e as usize;
            if interp { st.emit(pos, e, ${kidOf(ids, "$templateHead")}, ${lidCall(tplLits.head, '&b[pos..e]')}); st.template_stack.push(0);${elRefresh} } else { st.emit(pos, e, ${kidOf(ids, tpl!.token)}, ${lidCall(tplLits.whole, '&b[pos..e]')}); }
            pos = e; continue;
        }
` : '';
  const tplOpenPreCheck = tpl && tplOpenByte === null ? `        if ${startByteEq('pos', tpl.open)} {
            let (interp, e) = _scan_tpl_span(src, pos + ${tlen(tpl.open)}); ${tplUnterm(tpl.token, elRefresh)}if e < 0 { ${errAt} = Some(LexErr { kind: 2, off: n as isize, end: 0 }); pos = n; continue; } let e = e as usize;
            if interp { st.emit(pos, e, ${kidOf(ids, "$templateHead")}, ${lidCall(tplLits.head, '&b[pos..e]')}); st.template_stack.push(0);${elRefresh} } else { st.emit(pos, e, ${kidOf(ids, tpl.token)}, ${lidCall(tplLits.whole, '&b[pos..e]')}); }
            pos = e; continue;
        }
` : '';
  // The template `}` test can pass only at the closer's first byte: when that byte is ASCII it is
  // made in that byte's dispatch arm, before the arm's own candidates, not in every round.
  const closeFirst = tpl ? firstUnit(tpl.interpClose, UNITS) : -1;
  const specialBytes = [...(nlRs ? [] : [9, 10, 11, 12, 13, 32]), ...(tplOpenByte !== null ? [tplOpenByte] : [])];
  const closeByte = tpl && closeFirst < 128 && !specialBytes.includes(closeFirst) ? closeFirst : null;
  const tplCloseTest = tpl ? `        if !st.template_stack.is_empty() && ${startByteEq('pos', tpl.interpClose)} && *st.template_stack.last().unwrap() == 0 {
            st.template_stack.pop();
            let (interp, e) = _scan_tpl_span(src, pos + ${tlen(tpl.interpClose)}); ${tplUnterm('$templateTail', elRefresh)}if e < 0 { ${errAt} = Some(LexErr { kind: 2, off: n as isize, end: 0 }); pos = n; continue; } let e = e as usize;
            if interp { st.emit(pos, e, ${kidOf(ids, "$templateMiddle")}, ${lidCall(tplLits.middle, '&b[pos..e]')}); st.template_stack.push(0); } else { st.emit(pos, e, ${kidOf(ids, "$templateTail")}, ${lidCall(tplLits.tail, '&b[pos..e]')}); }${elRefreshClose}
            pos = e; continue;
        }
` : '';
  const tplDispatch = tpl ? `${closeByte === null ? tplCloseTest : ''}${tplOpenPreCheck}` : '';
  // An element grammar's hole braces count where they are lexed as punctuation (elementBraceSteps).
  const braceSteps = el ? elementBraceSteps(ir) : new Map<string, { delta: number; kinds: number[] }>();
  const braceStep = (p: string): string => {
    const b = braceSteps.get(p);
    return b ? `if let Some(f) = st.template_stack.last_mut() { if ${b.kinds.length === 2 ? '*f & 2 == 0' : `*f & 3 == ${b.kinds[0]}`} { *f ${b.delta > 0 ? '+=' : '-='} ${Math.abs(b.delta)}; } } ` : '';
  };
  const notBefore = (p: string): string => { const c = shared.punctNotBefore(ir, p, 'src', `(pos + ${tlen(p)}) as isize`); return c ? ` && !${c}` : ''; };
  const punctLine = (p: string) =>
    `        if ${startByteEq('pos', p)}${notBefore(p)} { ${braceStep(p)}${slashRecRs(ir, p, true)}${sigRecRs(ir, ids, p)}${stateful ? `${pushAtRs(shared, ir, [p])}(pos, pos + ${tlen(p)}, 0, ${lidOf(ids, p)});` : `put(toks, mk_tok(pos, pos + ${tlen(p)}, pending_nl, 0, ${lidOf(ids, p)}), pos, n, 2); pending_nl = false;`} pos += ${tlen(p)}; continue; }`;
  const { codes: lexCodes, firsts: lexFirsts } = buildLexCandidates(ir, shared, stateful, ids, rx?.regexToken, punctLine, errAt, recovery);
  // Where no candidate can begin at a non-ASCII byte, the byte is whitespace, an identifier or an
  // error: one cold call decides, so the dispatch loop holds no Unicode code (register layout).
  const nonAsciiCold = !nlRs && !!ir.identToken && buildLexDispatchPlan(lexFirsts).fallbackIndices.length === 0;
  const cascade = renderLexByteDispatchRust(lexCodes, lexFirsts, '        ', `${wsNlArms}${tplOpenArm}`, wsNlBytes, nonAsciiCold ? nonAsciiColdCall : nonAsciiWsCheck,
    closeByte !== null ? { byte: closeByte, code: tplCloseTest } : null);
  // Struct fields / emit hooks / init are assembled per-feature so a grammar can have regex,
  // templates, or both share one LexState. Rx bookkeeping is fully integerized (lid/kid bit tables).
  const rxBitTables = rx ? `${rsBoolArr('_DIVT', shared.valueTables(ir, ids).divT)}
${rsBoolArr('_DIVK', shared.valueTables(ir, ids).divK)}
${rsBoolArr('_RXT', shared.valueTables(ir, ids).rxT)}
${rsBoolArr('_PHK', lidFlagTable(ids, rx.parenHeadKw))}
${rsBoolArr('_MEM', lidFlagTable(ids, rx.memberAccess))}
${rsBoolArr('_PAV', lidFlagTable(ids, rx.postfixAfterValue))}
const _KID_IDENT: u16 = ${kidOf(ids, rx.identToken)};
const _LID_LPAREN: u16 = ${lidOf(ids, '(')};
const _LID_RPAREN: u16 = ${lidOf(ids, ')')};
${shared.relexAsksValue(ir, recovery) ? `// Whether a token is a value, after which a slash divides (kid, lid; bp: the literal id of the token before it, 0: none; lc, lb: what the lexer knew after it).
fn ${rustLowering.ident(VALUE_FN)}(kid: isize, lid: isize, bp: isize, lc: bool, lb: bool) -> bool {
    let (kid, lid) = (kid as u16, lid as u16);
    ${valueRs(shared, 'kid', 'lid', rsFlag('_MEM', 'bp'), 'lc', 'lb')}
}
` : ''}` : '';
  const tplLidConsts = tpl ? `const _LID_BRACE_OPEN: u16 = ${lidOf(ids, tpl.braceOpen)};
const _LID_INTERP_CLOSE: u16 = ${lidOf(ids, tpl.interpClose)};
` : '';
  const identName = ir.identToken;
  const identKid = identName ? kidOf(ids, identName) : 0;
  const uniClassRs = shared.uniClass(ir);
  const identTok = ir.tokens.find((t) => t.name === identName);
  const identLid = identTok ? tokLidRs(shared, ir, identTok, ids, '&b[pos..e]') : 'lid_of(&b[pos..e])';
  // Unicode ID_Start fallback (mirrors lexer uniIdentReY) before unmatched-byte panic.
  const uniIdentEmit = stateful
    ? `${pushAtRs(shared, ir, identTok ? shared.tokenLiterals(ir, identTok, ids.lids.slice(1)) : [])}(pos, e, ${identKid}, ${identLid});`
    : `put(toks, mk_tok(pos, e, pending_nl, ${identKid}, ${identLid}), pos, n, 2); pending_nl = false;`;
  const uniIdentOrPanic = identName && !nonAsciiCold
    ? `        if c >= 0x80 { if let Some(e) = _scan_uni_ident(b, pos) { ${uniIdentEmit} pos = e; continue; } }
${rsUnexpected(errAt, recovery, stateful)}`
    : rsUnexpected(errAt, recovery, stateful);
  // The source is a &str, so the character at a position is std's own decode of it: one boundary
  // check and the character's bytes, none past it. None where pos is no character boundary.
  const lexUtf8Helpers = `${shared.readsSkippedLineTerms(ir) ? RS_HAS_LINE_TERM : ''}${RS_INLINE} fn _char_at(s: &str, pos: usize) -> Option<(char, usize)> {
    let ch = s.get(pos..)?.chars().next()?;
    Some((ch, ch.len_utf8()))
}
${RS_INLINE} fn _is_js_ws(ch: char) -> bool {
    matches!(ch, '\\u{00A0}' | '\\u{1680}' | '\\u{2028}' | '\\u{2029}' | '\\u{202F}' | '\\u{205F}' | '\\u{3000}' | '\\u{FEFF}')
        || { let u = ch as u32; (0x2000..=0x200A).contains(&u) }
}
${identName || ir.identLike.length ? `${rsUniIdentTables(ir)}// Both out of line: inlined into the dispatch loop they cost every ASCII token (register layout).
#[inline(never)] fn _scan_uni_ident(b: &[u8], pos: usize) -> Option<usize> {
    let (cp, w) = _lx_cp(b, pos);
    if _uni_class(cp) != 2 { return None; }
    Some(_lx_ext(b, pos + w))
}
// Extend an identifier token that the ASCII pattern cut short at a non-ASCII
// ID_Continue char (caf|é → café), mirroring lexer's uniIdentContReY extension.
// A non-ASCII byte no candidate begins with: (end, 0) whitespace, (end, 1) a line-terminating
// whitespace, (end, 2) an identifier; (pos, 3) the unexpected-character error.
#[cold] #[inline(never)] fn _lex_non_ascii(src: &str, pos: usize) -> (usize, u8) {
    if let Some((ch, w)) = _char_at(src, pos) { if _is_js_ws(ch) { return (pos + w, (ch == '\\u{2028}' || ch == '\\u{2029}') as u8); } }
    if let Some(e) = _scan_uni_ident(src.as_bytes(), pos) { return (e, 2); }
    (pos, 3)
}
${ir.noteEscapes ? `thread_local! {
    /// Whether a name this parse read has an escape (the scanner's note; parse_with clears it: a parse stays on its thread).
    static _ESC: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
fn ${rustLowering.ident(ESC_NOTE)}() { _ESC.with(|c| c.set(true)); }
` : ''}${uniClassRs ? `${RS_INLINE} fn ${uniClassRs}(cp: isize) -> isize { _uni_class(cp as u32) as isize }
` : ''}${shared.uniIdent(ir) ? `#[inline(never)] fn ${shared.uniIdent(ir)}(s: &str, p: isize) -> isize {
    let (b, p) = (s.as_bytes(), p as usize);
    if p >= b.len() { return -1; }
    match _scan_uni_ident(b, p) { Some(e) => e as isize, None => -1 }
}
` : ''}${shared.uniExt(ir) ? `${RS_INLINE} fn ${shared.uniExt(ir)}(s: &str, e: isize) -> isize {
    let (b, e) = (s.as_bytes(), e as usize);
    (if e < b.len() && b[e] >= 0x80 { _lx_ext(b, e) } else { e }) as isize
}
` : ''}#[inline(never)] fn _lx_ext(b: &[u8], mut e: usize) -> usize {
    while e < b.len() {
        let (cp, w) = _lx_cp(b, e);
        if _uni_class(cp) == 0 { break; }
        e += w;
    }
    e
}
` : ''}`;
  const rxConsts = `${RS_LEX_ERR}${nlRs ? '' : RS_WS_RUN}${lexUtf8Helpers}${rxBitTables}${tplLidConsts}${nlRs ? nlRs.consts : ''}`;
  const pavHot = rx ? rsLidAny(ids, rx.postfixAfterValue, 'lid') : 'false';
  // The span itself is the shared family's scanner; this reads which delimiter ended it.
  // (interp, end), or (false, -1) where the source ends first. The lexer scans every piece
  // leniently: an escape's validity is the parser's (a `cooked` reference).
  const tplFn = tpl ? `fn _scan_tpl_span(s: &str, p: usize) -> (bool, isize) {
    let q = ${shared.tplSpan(tpl).call('s', 'p as isize', 'false')};
    if q < 0 { return (false, q); }
    if s.as_bytes()[q as usize..].starts_with(${J(tpl.interpOpen)}.as_bytes()) { return (true, q + ${tlen(tpl.interpOpen)}); }
    (false, q + ${tlen(tpl.open)})
}
${tplCookedUsed(ir) ? `/// The offset of the first backslash in a template piece's text from at that begins no escape, or
/// -1 (the span scanner, strict): a \`cooked\` reference's check, read by the parsers.
fn _tpl_esc(s: &str, at: isize) -> isize {
    let q = ${shared.tplSpan(tpl).call('s', 'at', 'true')};
    if q < -1 { -2 - q } else { -1 }
}
` : ''}` : '';
  const fields = ['toks: Vec<Tok>', 'n: usize', 'pending_nl: bool',
    rx ? 'base: usize, prev0: (bool, u16, u16), bp0: (bool, u16), paren_head: Vec<bool>, last_close: bool, last_bang: bool' : '',
    tpl ? 'template_stack: Vec<i64>' : '',
    nlRs ? nlRs.fields : ''].filter(Boolean).join(', ');
  // Force-inline bookkeeping into the lex cascade. Under rustc -O (no LTO), leaving
  // emit/prev_is_value as outlined calls flips full-parse I-cache layout so lex gains
  // reverse into a parse regress; LTO / codegen-units=1 hide it — #[inline(always)] fixes -O.
  const inlAlways = `    ${RS_INLINE}\n`;
  const prevIsValue = rx ? `${inlAlways}    /// The previous token: (present, kid, lid). The tokens are their own record: the last one this
    /// lex recorded, else the one before it began (prev0).
    fn prev(&self) -> (bool, u16, u16) {
        let n = self.toks.len();
        if n > self.base { (true, self.toks[n - 1].kid, self.toks[n - 1].lid) } else { self.prev0 }
    }
${inlAlways}    /// The token before the previous one: (present, lid).
    fn prev2(&self) -> (bool, u16) {
        let n = self.toks.len();
        if n > self.base + 1 { (true, self.toks[n - 2].lid) } else if n > self.base { (self.prev0.0, self.prev0.2) } else { self.bp0 }
    }
${inlAlways}    fn prev_is_value(&self) -> bool {
        let (has_prev, prev_kid, prev_lid) = self.prev();
        if !has_prev { return false; }
        ${valueRs(shared, 'prev_kid', 'prev_lid', `{ let (has_prev2, bp_lid) = self.prev2(); has_prev2 && ${rsFlag('_MEM', 'bp_lid')} }`, 'self.last_close', 'self.last_bang')}
    }
` : '';
  const emitHooks = [
    rx ? `        if lid == _LID_LPAREN { let (has_prev2, bp_lid) = self.prev2(); let (_, prev_kid, prev_lid) = self.prev(); let is_member = has_prev2 && ${rsFlag('_MEM', 'bp_lid')}; self.paren_head.push(!is_member && prev_kid == _KID_IDENT && ${rsFlag('_PHK', 'prev_lid')}); }
        else if lid == _LID_RPAREN { self.last_close = self.paren_head.pop().unwrap_or(false); }
        if ${pavHot} { self.last_bang = self.prev_is_value(); }` : '',
    tpl ? `        if !self.template_stack.is_empty() { if lid == _LID_BRACE_OPEN { *self.template_stack.last_mut().unwrap() += 1; } else if lid == _LID_INTERP_CLOSE { *self.template_stack.last_mut().unwrap() -= 1; } }` : '',
    nlRs ? nlRs.hooks : '',
  ].filter(Boolean).join('\n');
  const stateImpl = stateful ? `struct LexState { ${fields} }
impl LexState {
${prevIsValue}${inlAlways}${rsPush('&mut self.toks', 'self.n')}${inlAlways}    fn emit(&mut self, off: usize, end: usize, kid: u16, lid: u16) {
${emitHooks}
        self.push(off, end, kid, lid);
    }
}
` : '';
  // (emits: a literal the lexer records changes its state, lex-family.ts stateLiterals)
  const rxScanImpl = (emits: boolean): string => `struct RxScan<'a> { acc: &'a mut Vec<Tok>, total: usize, pending_nl: bool, base: usize, prev0: (bool, u16, u16), bp0: (bool, u16), paren_head: Vec<bool>, last_close: bool, last_bang: bool }
impl<'a> RxScan<'a> {
${inlAlways}    /// The previous token: (present, kid, lid). The tokens are their own record: the last one this
    /// lex recorded, else the one before it began (prev0).
    fn prev(&self) -> (bool, u16, u16) {
        let n = self.acc.len();
        if n > self.base { (true, self.acc[n - 1].kid, self.acc[n - 1].lid) } else { self.prev0 }
    }
${inlAlways}    /// The token before the previous one: (present, lid).
    fn prev2(&self) -> (bool, u16) {
        let n = self.acc.len();
        if n > self.base + 1 { (true, self.acc[n - 2].lid) } else if n > self.base { (self.prev0.0, self.prev0.2) } else { self.bp0 }
    }
${inlAlways}    fn prev_is_value(&self) -> bool {
        let (has_prev, prev_kid, prev_lid) = self.prev();
        if !has_prev { return false; }
        ${valueRs(shared, 'prev_kid', 'prev_lid', `{ let (has_prev2, bp_lid) = self.prev2(); has_prev2 && ${rsFlag('_MEM', 'bp_lid')} }`, 'self.last_close', 'self.last_bang')}
    }
${inlAlways}${rsPush('self.acc', 'self.total')}${emits ? `${inlAlways}    fn emit(&mut self, off: usize, end: usize, kid: u16, lid: u16) {
        if lid == _LID_LPAREN { let (has_prev2, bp_lid) = self.prev2(); let (_, prev_kid, prev_lid) = self.prev(); let is_member = has_prev2 && ${rsFlag('_MEM', 'bp_lid')}; self.paren_head.push(!is_member && prev_kid == _KID_IDENT && ${rsFlag('_PHK', 'prev_lid')}); }
        else if lid == _LID_RPAREN { self.last_close = self.paren_head.pop().unwrap_or(false); }
        if ${pavHot} { self.last_bang = self.prev_is_value(); }
        self.push(off, end, kid, lid);
    }
` : ''}}
`;
  const tplScanImpl = tplOnly ? `struct TplScan<'a> { acc: &'a mut Vec<Tok>, total: usize, pending_nl: bool, template_stack: Vec<i64> }
impl<'a> TplScan<'a> {
${inlAlways}${rsPush('self.acc', 'self.total')}${inlAlways}    fn emit(&mut self, off: usize, end: usize, kid: u16, lid: u16) {
        if !self.template_stack.is_empty() { if lid == _LID_BRACE_OPEN { *self.template_stack.last_mut().unwrap() += 1; } else if lid == _LID_INTERP_CLOSE { *self.template_stack.last_mut().unwrap() -= 1; } }
        self.push(off, end, kid, lid);
    }
}
` : '';
  const rxTplScanImpl = rxTpl ? `struct RxTplScan<'a> { acc: &'a mut Vec<Tok>, total: usize, pending_nl: bool, base: usize, prev0: (bool, u16, u16), bp0: (bool, u16), paren_head: Vec<bool>, last_close: bool, last_bang: bool, template_stack: Vec<i64> }
impl<'a> RxTplScan<'a> {
${inlAlways}    /// The previous token: (present, kid, lid). The tokens are their own record: the last one this
    /// lex recorded, else the one before it began (prev0).
    fn prev(&self) -> (bool, u16, u16) {
        let n = self.acc.len();
        if n > self.base { (true, self.acc[n - 1].kid, self.acc[n - 1].lid) } else { self.prev0 }
    }
${inlAlways}    /// The token before the previous one: (present, lid).
    fn prev2(&self) -> (bool, u16) {
        let n = self.acc.len();
        if n > self.base + 1 { (true, self.acc[n - 2].lid) } else if n > self.base { (self.prev0.0, self.prev0.2) } else { self.bp0 }
    }
${inlAlways}    fn prev_is_value(&self) -> bool {
        let (has_prev, prev_kid, prev_lid) = self.prev();
        if !has_prev { return false; }
        ${valueRs(shared, 'prev_kid', 'prev_lid', `{ let (has_prev2, bp_lid) = self.prev2(); has_prev2 && ${rsFlag('_MEM', 'bp_lid')} }`, 'self.last_close', 'self.last_bang')}
    }
${inlAlways}${rsPush('self.acc', 'self.total')}${inlAlways}    fn emit(&mut self, off: usize, end: usize, kid: u16, lid: u16) {
        if lid == _LID_LPAREN { let (has_prev2, bp_lid) = self.prev2(); let (_, prev_kid, prev_lid) = self.prev(); let is_member = has_prev2 && ${rsFlag('_MEM', 'bp_lid')}; self.paren_head.push(!is_member && prev_kid == _KID_IDENT && ${rsFlag('_PHK', 'prev_lid')}); }
        else if lid == _LID_RPAREN { self.last_close = self.paren_head.pop().unwrap_or(false); }
        if ${pavHot} { self.last_bang = self.prev_is_value(); }
        if !self.template_stack.is_empty() { if lid == _LID_BRACE_OPEN { *self.template_stack.last_mut().unwrap() += 1; } else if lid == _LID_INTERP_CLOSE { *self.template_stack.last_mut().unwrap() -= 1; } }
        self.push(off, end, kid, lid);
    }
}
` : '';
  // The lexer's bracket-head and template-depth stacks, bounded by nesting depth. lex_into takes
  // them from a LexStacks the caller keeps (a reused builder's Workspace), so a later lex reuses
  // their capacity instead of allocating them again; each lex starts them empty. They travel
  // through lex_from by value: kept in the scan's own struct, the hot emit path keeps them in
  // registers, which a by-reference field costs about 14 instructions per token (Callgrind, CI:
  // checker.ts lex 79.9M by value vs 84.7M by reference). A lexer error is returned, so they come
  // back after one too.
  const stkFields = [rx ? 'paren_head: Vec<bool>' : '', (tpl && !ir.indent) || el ? 'template_stack: Vec<i64>' : '', el?.root && elementTagAt(el) ? 'tag_at: Vec<i64>' : '', ir.slash ? 'tr: Trail' : '', lexReadsGoal(ir) ? 'gw: u8' : ''].filter(Boolean);
  const lexStacks = `/// The lexer's transient stacks (bracket heads, template depths), kept across lexes by a reused builder.
#[derive(Default)]
struct LexStacks {${stkFields.length ? ` ${stkFields.join(', ')} ` : ''}}
${roomRs()}`;
  const stkParam = stkFields.length ? 'stk' : '_stk';
  const takeStk = (f: string) => `{ let mut v = std::mem::take(&mut stk.${f}); v.clear(); v }`;
  const initFields = ['toks: Vec::new()', 'n', 'pending_nl: false',
    rx ? `base: 0, prev0: (false, 0, 0), bp0: (false, 0), paren_head: ${takeStk('paren_head')}, last_close: false, last_bang: false` : '',
    tpl ? `template_stack: ${takeStk('template_stack')}` : '',
    nlRs ? nlRs.init : ''].filter(Boolean).join(', ');
  const open = stateful ? `    let mut st = LexState { ${initFields} };` : `    let mut toks: Vec<Tok> = Vec::new();\n    let mut pending_nl = false;`;
  const nlWs = nlRs ? nlRs.ws : '';
  const loopBody = `        let c = b[pos] as u32;
${nlWs}${tplDispatch}${cascade}
${uniIdentOrPanic}`;
  if (ir.indent) return indentLexerRust(`${renderIdTablesRust(ids, true)}${lexStacks}${scans}${rsLexErr(ir)}${lexUtf8Helpers}`, recovery, shared.relexTakes(ir));
  if (el) {
    return elementLexerRust(ir, ids, shared, {
      recovery, head: `${renderIdTablesRust(ids)}${rxConsts}`, scans, tplFn, lexCodes, lexFirsts, specialArms: `${wsNlArms}${tplOpenArm}`, takenBytes: wsNlBytes,
      nonAscii: nonAsciiCold ? nonAsciiColdCall : nonAsciiWsCheck, tplCloseTest, tplOpenPreCheck, closeByte, uniIdentOrPanic, pavHot, lexStacks, takeStk, tplEof,
    });
  }
  if (rxOnly) {
    const rxLoopBody = `        let c = b[pos] as u32;
${nlWs}${cascade}
${uniIdentOrPanic}`;
    return `${renderIdTablesRust(ids)}${lexStacks}${scans}${rxConsts}${tplFn}${rxScanImpl(rxLoopBody.includes('st.emit('))}${LEX_FROM_ATTR}fn lex_from<'a>(src: &'a str, mut pos: usize, pending_nl: bool, prev_lid: u16, prev_kid: u16, bp_lid: u16, has_prev: bool, has_prev2: bool, paren_head: Vec<bool>, last_close: bool, last_bang: bool, acc: &mut Vec<Tok>, limit: usize) -> (usize, bool, u16, u16, u16, bool, bool, Vec<bool>, bool, bool, Option<LexErr>) {
    let b = src.as_bytes();
    let n = b.len();
    let base = acc.len();
    let mut err: Option<LexErr> = None;
    let mut st = RxScan { acc, total: if pos == 0 { n } else { 0 }, pending_nl, base, prev0: (has_prev, prev_kid, prev_lid), bp0: (has_prev2, bp_lid), paren_head, last_close, last_bang };
    while pos < n && (limit == 0 || st.acc.len() - base < limit) {
${rxLoopBody}
    }
    let ((has_prev, prev_kid, prev_lid), (has_prev2, bp_lid)) = (st.prev(), st.prev2());
    (pos, st.pending_nl, prev_lid, prev_kid, bp_lid, has_prev, has_prev2, st.paren_head, st.last_close, st.last_bang, err)
}
${RS_LEX_FN}/// Lexes src into toks, replacing what it held and keeping its capacity (a reused builder's buffer);
/// the lexer error, if any.
fn lex_into<'a>(src: &'a str, toks: &mut Vec<Tok>, ${stkParam}: &mut LexStacks) -> Option<LexErr> {
    toks.clear();
    let r = lex_from(src, 0, false, 0, 0, 0, false, false, ${takeStk('paren_head')}, false, false, toks, 0);
    stk.paren_head = r.7;
    r.10
}`;
  }
  if (tplOnly) {
    return `${renderIdTablesRust(ids)}${lexStacks}${scans}${rxConsts}${tplFn}${tplScanImpl}${LEX_FROM_ATTR}fn lex_from<'a>(src: &'a str, mut pos: usize, pending_nl: bool, template_stack: Vec<i64>, acc: &mut Vec<Tok>, limit: usize) -> (usize, bool, Vec<i64>, Option<LexErr>) {
    let b = src.as_bytes();
    let n = b.len();
    let base = acc.len();
    let mut err: Option<LexErr> = None;
    let mut st = TplScan { acc, total: if pos == 0 { n } else { 0 }, pending_nl, template_stack };
    while pos < n && (limit == 0 || st.acc.len() - base < limit) {
${loopBody}
    }
${tplEof}    (pos, st.pending_nl, st.template_stack, err)
}
${RS_LEX_FN}/// Lexes src into toks, replacing what it held and keeping its capacity (a reused builder's buffer);
/// the lexer error, if any.
fn lex_into<'a>(src: &'a str, toks: &mut Vec<Tok>, ${stkParam}: &mut LexStacks) -> Option<LexErr> {
    toks.clear();
    let r = lex_from(src, 0, false, ${takeStk('template_stack')}, toks, 0);
    stk.template_stack = r.2;
    r.3
}`;
  }
  if (rxTpl) {
    return `${renderIdTablesRust(ids)}${lexStacks}${scans}${rxConsts}${tplFn}${rxTplScanImpl}${LEX_FROM_ATTR}fn lex_from<'a>(src: &'a str, mut pos: usize, pending_nl: bool, prev_lid: u16, prev_kid: u16, bp_lid: u16, has_prev: bool, has_prev2: bool, paren_head: Vec<bool>, last_close: bool, last_bang: bool, template_stack: Vec<i64>, acc: &mut Vec<Tok>, limit: usize) -> (usize, bool, u16, u16, u16, bool, bool, Vec<bool>, bool, bool, Vec<i64>, Option<LexErr>) {
    let b = src.as_bytes();
    let n = b.len();
    let base = acc.len();
    let mut err: Option<LexErr> = None;
    let mut st = RxTplScan { acc, total: if pos == 0 { n } else { 0 }, pending_nl, base, prev0: (has_prev, prev_kid, prev_lid), bp0: (has_prev2, bp_lid), paren_head, last_close, last_bang, template_stack };
    while pos < n && (limit == 0 || st.acc.len() - base < limit) {
${loopBody}
    }
${tplEof}    let ((has_prev, prev_kid, prev_lid), (has_prev2, bp_lid)) = (st.prev(), st.prev2());
    (pos, st.pending_nl, prev_lid, prev_kid, bp_lid, has_prev, has_prev2, st.paren_head, st.last_close, st.last_bang, st.template_stack, err)
}
${RS_LEX_FN}/// Lexes src into toks, replacing what it held and keeping its capacity (a reused builder's buffer);
/// the lexer error, if any.
fn lex_into<'a>(src: &'a str, toks: &mut Vec<Tok>, ${stkParam}: &mut LexStacks) -> Option<LexErr> {
    toks.clear();
    let r = lex_from(src, 0, false, 0, 0, 0, false, false, ${takeStk('paren_head')}, false, false, ${takeStk('template_stack')}, toks, 0);
    stk.paren_head = r.7; stk.template_stack = r.10;
    r.11
}`;
  }
  if (rxOrTpl) {
    return `${renderIdTablesRust(ids)}${lexStacks}${scans}${rxConsts}${tplFn}${stateImpl}${RS_LEX_FN}/// Lexes src into out, replacing what it held and keeping its capacity (a reused builder's buffer);
/// the lexer error, if any.
fn lex_into<'a>(src: &'a str, out: &mut Vec<Tok>, ${stkParam}: &mut LexStacks) -> Option<LexErr> {
    out.clear();
    let b = src.as_bytes();
    let n = b.len();
${open.replace('toks: Vec::new()', 'toks: std::mem::take(out)')}
    let mut pos = 0usize;
    let mut err: Option<LexErr> = None;
    while pos < n {
${loopBody}
    }
${tplEof}    *out = st.toks;${rx ? '\n    stk.paren_head = st.paren_head;' : ''}${tpl ? '\n    stk.template_stack = st.template_stack;' : ''}
    err
}`;
  }
  if (newlineOnly) {
    // (each push on its own: a total lex's identifier branch puts a second push on the line)
    const rustNlScan = (s: string) => s
      .replace(/put\(toks, mk_tok\(pos, ([^,]+), pending_nl, ([^,]+), (.+?)\), pos, n, 2\); ?/g, 'st.push_tok(pos, $1, $2, $3); ')
      .replace(/pending_nl/g, 'st.pending_nl');
    const nlUniIdentOrPanic = identName
      ? rustNlScan(uniIdentOrPanic)
      : rustNlScan(rsUnexpected('err', recovery, stateful));
    const nlLoopBody = `        let c = b[pos] as u32;
${nlRs!.wsFrom}${rustNlScan(cascade)}
${nlUniIdentOrPanic}`;
    return `${renderIdTablesRust(ids)}${lexStacks}${scans}${rxConsts}${tplFn}struct NlScan<'a> { acc: &'a mut Vec<Tok>, total: usize, pending_nl: bool, flow_depth: i64 }
impl<'a> NlScan<'a> {
    fn push_tok(&mut self, off: usize, end: usize, kid: u16, lid: u16) {
${nlRs!.hooksFrom.replace(/flow_depth/g, 'self.flow_depth')}
        put(self.acc, mk_tok(off, end, self.pending_nl, kid, lid), off, self.total, 2); self.pending_nl = false;
    }
}
${LEX_FROM_ATTR}fn lex_from<'a>(src: &'a str, mut pos: usize, pending_nl: bool, flow_depth: i64, acc: &mut Vec<Tok>, limit: usize) -> (usize, bool, i64, Option<LexErr>) {
    let b = src.as_bytes();
    let n = b.len();
    let base = acc.len();
    let mut err: Option<LexErr> = None;
    let mut st = NlScan { acc, total: if pos == 0 { n } else { 0 }, pending_nl, flow_depth };
    while pos < n && (limit == 0 || st.acc.len() - base < limit) {
${nlLoopBody}
    }
    (pos, st.pending_nl, st.flow_depth, err)
}
${RS_LEX_FN}/// Lexes src into toks, replacing what it held and keeping its capacity (a reused builder's buffer);
/// the lexer error, if any.
fn lex_into<'a>(src: &'a str, toks: &mut Vec<Tok>, ${stkParam}: &mut LexStacks) -> Option<LexErr> {
    toks.clear();
    lex_from(src, 0, false, 0, toks, 0).3
}`;
  }
  return `${renderIdTablesRust(ids)}${lexStacks}${scans}${rxConsts}${tplFn}${LEX_FROM_ATTR}fn lex_from<'a>(src: &'a str, mut pos: usize, mut pending_nl: bool, acc: &mut Vec<Tok>, limit: usize) -> (usize, bool, Option<LexErr>) {
    let b = src.as_bytes();
    let n = b.len();
    let base = acc.len();
    let mut err: Option<LexErr> = None;
    while pos < n && (limit == 0 || acc.len() - base < limit) {
${loopBody.replace(/pending_nl/g, 'pending_nl').replace(/put\(toks/g, 'put(acc')}
    }
    (pos, pending_nl, err)
}
${RS_LEX_FN}/// Lexes src into toks, replacing what it held and keeping its capacity (a reused builder's buffer);
/// the lexer error, if any.
fn lex_into<'a>(src: &'a str, toks: &mut Vec<Tok>, ${stkParam}: &mut LexStacks) -> Option<LexErr> {
    toks.clear();
    lex_from(src, 0, false, toks, 0).2
}`;
}

// The shape being emitted (emit option `shape`, src/targets/rust-shape.ts), for the length of one
// emitParser call; null: the CST builder, and every printed byte as without the option. With a
// shape, an accept site finishes ENGINE ARM `key` of the rule (its construct plan) in place of the
// rule's node: the builder's \`node\` receives the arm id where the CST builder receives the rule id.
let SHAPE_RS: RsShape | null = null;
const aid = (rule: string, key: string, rid: number): number => (SHAPE_RS ? SHAPE_RS.plan.armId(rule, key) : rid);
// An accept site's finish of node `id`. With a shape the arm is known here, so the site names it as
// a const argument: the builder's finish_arm::<id> calls that arm's construct plan directly (no
// dispatch on the arm at run time; rust-shape.ts).
const finRs = (id: number | string, rest: string, p = 'self'): string => (SHAPE_RS ? `${p}.fin::<{ ${slotArmRs(id)} }>(${rest})` : `${p}.finish(${id}, ${rest})`);
// An arm some site finishes from its slots (its construct plan is printed: rust-shape.ts rsPlanFns).
/** The typed build's argument of match_template: the arm that builds the template with holes (0xFFFF: none reads it). */
const tplArgRs = (tpl: number | undefined): string => (SHAPE_RS ? `, ${tpl === undefined ? 0xFFFF : slotArmRs(tpl)}` : '');
const slotArmRs = (id: number | string): number | string => { SHAPE_RS!.slotArms.add(Number(id)); return id; };
// How a rule function hands over its node. The typed build (SHAPE_RS): the function pushes its own
// finished node onto the scratch stack, where its reader's construct plan reads it, and returns only
// whether it matched (`bool`, in a register); one that fails leaves the stack as it found it. The CST
// build: the function returns the node (Option<Spanned>, read for its span by the recovery engine and
// the reuse entry) and the caller pushes it (call_rule).
// The nesting limit's start (parser-ir.ts DepthPlan.limit; set by rustTarget before printing).
let DEPTH_INIT_RS = 0;
// A counted call site (parser-ir.ts DepthPlan; target-ts.ts depthRuntimeTs) as one level, a block
// expression around the call (no closure: a debug build's frame per level stays the rule function's):
// the level entered (past the limit: the call is not made, the result its type's default, false or
// None), the call, the level left.
const levelRs = (recv: string, call: string): string => `(${recv}.enter() && { let r_ = ${call}; ${recv}.bud += 1; r_ })`;
// (k: the key of a kept call, which finds the budget spent)
const lvRs = (on: true | undefined, call: string, k: string | null = null): string => (on ? k !== null ? `(if self.enter_kept() { let r_ = ${call}; self.bud += 1; r_ } else { self.call_n(${k}) })` : `(if self.enter() { let r_ = ${call}; self.bud += 1; r_ } else { Default::default() })` : call);
// A Pratt rule's own operand calls (the prefix operator's operand, a binary operator's right side
// where its row's lv bit is set: binRhsCounted) count through one out-of-line method, X_bp_lv
// (lvBpFnRs), not lvRs's inline block. Why Rust only: LLVM's register allocation of the Pratt
// loop (thousands of instructions) gives up a callee-saved register for `self` once an inline level
// is in it, and reloads `self` from the stack at almost every field access of every expression (a
// codegen fact of the compiler: measured +1.77% of a parse, +0.72% with the calls out of line).
const lvBpRs = (on: true | undefined, name: string, bp: string): string => (on ? `self.${name}_lv(${bp})` : `self.${name}(${bp})`);
const lvBinRs = (on: true | undefined, name: string): string => (on ? `(if row & ${OP_ROW.lv} == 0 { self.${name}(rbp) } else { self.${name}_lv(rbp) })` : `self.${name}(rbp)`);
const lvBpFnRs = (r: PrattRule, bpFn = `${r.name}_bp`, rec = false): string => (r.lv?.prefix || r.lv?.binary ? `
    #[inline(never)]
    fn ${bpFn}_lv(&mut self, min_bp: i64) -> ${rsRuleTy()} { ${((k) => (k === null ? `if self.enter() { let r_ = self.${bpFn}(min_bp); self.bud += 1; r_ } else { Default::default() }` : `if self.enter_kept() { let r_ = self.${bpFn}(min_bp); self.bud += 1; r_ } else { self.call_n(${k} + min_bp as isize) }`))(rec ? null : keyOfRs(true, 'power', r.name))} }` : '');
const rsRuleTy = (): string => (SHAPE_RS ? 'bool' : 'Option<Spanned<B::H>>');
const rsNo = (): string => (SHAPE_RS ? 'false' : 'None');
const rsPeekOrFail = (p = 'self'): string => `let t = ${p}.peek();`;
// An accept site: `set`, then node `id` finished and handed over (returned, or pushed).
const rsAcceptRs = (id: number | string, rest: string, set = ''): string =>
  (SHAPE_RS ? `${set}self.fin_push::<{ ${slotArmRs(id)} }>(${rest}); return true;` : `${set}return Some(${finRs(id, rest)});`);
// A longest-match frame's close: its best node handed over (the typed build pushes it).
const rsBestRs = (): string => (SHAPE_RS ? 'self.push_best(best)' : 'best');
// A building call run only to recognize (its node dropped): the CST build drops the returned node;
// the typed build's callee pushed it, so `built` pops it again (rec_built); `call` is over `p`.
const rsDropRs = (recv: string, call: string, direct: string): string => (SHAPE_RS ? `${recv}.${rsLib('rec_built')}(|p| ${call})` : `${direct}.is_some()`);
// The method a root read calls: the entry rule (its node returned), or parse_root (popped).
const placeInitRs = (ir: ParserIR): string => (PLACE ? ` far: 0,${keepsReach(ir) ? ' fs: Vec::new(), cfm_reach: 0, looking: 0,' : ''}${hasFollowSteps(ir) ? ' placing: 0,' : ''}${ir.entries ? ' began: Entry::default(),' : ''}` : '');
const rsRootCall = (ir: ParserIR): string => (SHAPE_RS ? 'parse_root' : `parse_${ir.entry}`);
// The failure-memo site of a template by its hole's rule id (the recovery engine's native calls).
const tplSitesRs = (ir: ParserIR, cases: [number, string][], ck: boolean): string => cases.length === 1 ? `${tplSite(ir, cases[0]![1], ck)}` : `match hole { ${cases.slice(1).map(([k, h]) => `${k} => ${tplSite(ir, h, ck)}, `).join('')}_ => ${tplSite(ir, cases[0]![1], ck)} }`;
// The step walk's Rust spelling (parser-ir.ts, StepLowering), over the receiver `recv`: `self`
// at a rule's top level (children accumulate on `self.scratch`), `p` inside a closure or a method
// that took `let p = self`; `r`: in recognize form (ParserIR.forms), advancing and building
// nothing. Rust: a body is a non-capturing closure `|p| …` (a `fn(&mut Parser<B>) -> bool`, so no
// environment is allocated), whose receiver is its own `p` (inner); a choice's statements are a
// closure called in place; a ctx body is a block expression.
// `rec`: the building form's recording form (SITES_RS above): the building form but for the calls of
// rules and shared steps that have a recording form, the site calls, and the table's length in the
// frames that undo.
function rsSteps(ids: LexIdPlan, recv: 'self' | 'p', r: boolean, guards = true, rec = false): StepLowering {
  const R = r ? '_r' : '';
  // A full-mark body in recording form: the combinator undoes the builder to its mark when the body
  // fails; the body itself puts the table's length back (the combinators are the plain form's), also for an
  // operator rule that refused an operand and left its rows (parser-ir.ts cleanRules).
  const formRs = (mk: MarkForm): string => (mk === 'none' ? '_c' : mk === 'leaves' ? '_l' : R);
  const bodyM = (body: string, C: string) => (rec && C === '' ? `{ let tm = p.st.tn; if ${body} { true } else { p.st.tn = tm; false } }` : body);
  const L: StepLowering = {
    inner: () => (recv === 'p' ? L : rsSteps(ids, 'p', r, guards, rec)),
    ids, form: { own: 'self.form', high: '(self.form & !3)', acc: 'self.acc_f' }, builds: !r, ...(rec ? { records: SITE_FORMS_RS } : {}), ...(guards ? {} : { noGuards: true as const }),
    shared: (id, s) => `${recv}.${rsLib(`sub_${id}${s ? '_s' : R}`)}()`,
    lit: (lid) => `${recv}.${rsLib(`match_lit${R}`)}(${lid})`,
    comp: (lid) => `${recv}.${rsLib('match_comp')}(${lid})`,
    tok: (kid) => `${recv}.${rsLib(`match_tok${R}`)}(${kid})`,
    // Recognized, an interpolated template runs its building matcher and its node is dropped.
    template: (hole, site, tpl) => (r ? rsDropRs(recv, `p.match_template(${site}, Parser::parse_${hole}${tplArgRs(tpl)})`, `${recv}.match_template(${site}, Parser::parse_${hole}${tplArgRs(tpl)})`) : `${recv}.${rsLib('call_rule')}(|p| p.match_template(${site}, Parser::parse_${hole}${tplArgRs(tpl)}))`),
    ...(r || (rec && !REC_MEMO_RS) ? {} : { fmemo: (id: number, cond: string) => memoCondRs(id, cond, recv) }),
    level: (call, to) => { const k = rec ? null : keyRs(to); return k === null ? levelRs(recv, call) : `(if ${recv}.enter_kept() { let r_ = ${call}; ${recv}.bud += 1; r_ } else { ${recv}.call_b(${k + Number(to.bp)}) })`; },
    ...(KEPT_RS && !rec ? { went: KEPT_RS.counted.list } : {}),
    rule: (name, s) => (r ? `${recv}.rec_${name}()` : s && SITE_PRATT_RS.has(name) ? onEditRs(recv, `${recv}.${rsLib('call_rule')}(Parser::parse_${name})`, `${recv}.${rsLib('call_rule')}(Parser::sparse_${name})`) : `${recv}.${rsLib('call_rule')}(Parser::${s ? 's' : ''}parse_${name})`),
    // A reuse site (the recording form): the rule's site function (siteFnsRs).
    ...(rec ? { site: (name: string, rid: number, run?: boolean) => `${recv}.site(|p| p.${rsLib('call_rule')}(Parser::sparse_${name}), ${rid}, ${run === true})` } : {}),
    // Recognized, a Pratt rule runs its building form and its node is dropped (ParserIR.forms).
    ruleBp: (name, bp) => (r ? rsDropRs(recv, `p.${name}_bp(${bp})`, `${recv}.${name}_bp(${bp})`) : rec && SITE_FORMS_RS.rules.has(name) ? onEditRs(recv, `${recv}.${rsLib('call_rule')}(|p| p.${name}_bp(${bp}))`, `${recv}.${rsLib('call_rule')}(|p| p.${name}_sbp(${bp}))`) : `${recv}.${rsLib('call_rule')}(|p| p.${name}_bp(${bp}))`),
    // Declared target contexts (assign-targets.ts). A container arm's steps run in a fresh accumulator,
    // the enclosing one kept in a local of the frame (no stack: nothing allocated per parse).
    acc: (call, mask) => `(${call} && ${recv}.acc_k(${mask}))`,
    accSep: () => `${recv}.${rsLib('acc_s')}()`,
    // A demand twin's Pratt child (DemandIR): the position before the call, then the call.
    dfix: (call) => `{ let _m = ${recv}.pos as isize; let _ok = ${call}; ${recv}.dfix(_m, _ok) }`,
    // (what a match of no token left: a shape's markers of a `sep`'s empty items)
    moved: (cond) => (SHAPE_RS && !r ? `{ let q = ${recv}.pos; let c = ${recv}.scratch.len(); (${cond}) && (${recv}.pos > q || { ${recv}.scratch.truncate(c); false }) }` : `{ let q = ${recv}.pos; (${cond}) && ${recv}.pos > q }`),
    some: (cond, more) => `{ let q = ${recv}.pos;${SHAPE_RS && !r ? ` let c = ${recv}.scratch.len();` : ''} (${cond}) && (if ${recv}.pos > q { ${more} } else { ${SHAPE_RS && !r ? `${recv}.scratch.truncate(c); ` : ''}true }) }`,
    assignTarget: (mask, since) => (PLACE ? `((${recv}.form & ${mask}) != 0 || ${recv}.${rsLib('untake')}(${since}))` : `(${recv}.form & ${mask}) != 0`),
    accRun: (cond, af) => `{ let _a = ${recv}.acc; ${recv}.acc = ${af.init}; let _r = (${cond}); if _r { ${recv}.acc_out(${af.low}, ${af.last}); } ${recv}.acc = _a; _r }`,
    // A body guard (parser-ir.ts annotateSteps): star tests it before each attempt inside an
    // out-of-line loop (`star_in`); opt / sep test it here and make their attempt out of line
    // (`opt_out` / `sep_by_out`). Both are `#[inline(never)]` and generic over the body, so each site
    // is one small function with its body inlined, and the function holding the step grows by a set
    // test and a call only. A measured codegen fact decides that spelling: with the attempt inline
    // (PR #169), or the guard inside a helper, LLVM allocated the registers of the large rule
    // functions differently (same executed branches, other spills: one identifier NUD 246 -> 256
    // instructions) and Rust parse instructions rose (dense-semi +4.96%; helpers: +0.3% to +4.5%).
    // Not inside Pratt arms (`guards` false, prattRule): Expr_nud, about 13k instructions, moved by
    // +9 to +13 per call wherever guarded code joined it (dense-plus +1.30% to +1.87%); without them
    // dense-plus is +0.43%. PR #184 has the variants and their profile runs. The guard only skips
    // attempts that cannot match, so leaving it out is sound.
    // A clean body (Step.clean) is attempted without a mark: the `_c` forms (no state to undo, so
    // star / opt have one form for building and recognizing). A body that fails with leaves only
    // (MarkForm 'leaves') takes the `_l` forms: the position and the scratch list, no builder checkpoint.
    star: (body, g, mk) => { const C = formRs(mk); return `${recv}.${rsLib(`star${g === null ? '' : '_in'}${C}`)}(${g === null ? '' : `${g}, `}|p| ${bodyM(body, C)})`; },
    opt: (body, mk, guarded) => { const C = formRs(mk); return `${recv}.${rsLib(`opt${guarded ? '_out' : ''}${C}`)}(|p| ${bodyM(body, C)})`; },
    sep: (elem, delim, mk, guarded) => { const C = mk === 'none' ? `_c${R}` : formRs(mk); return `${recv}.${rsLib(`sep_by${guarded ? '_out' : ''}${C}`)}(|p| ${bodyM(elem, C)}, ${delim})`; },
    altlit: (lids) => `${recv}.${rsLib(`alt_lit${R}`)}(&[${lids.join(', ')}])`,
    look: (id) => `${recv}.look_${id}()`,
    ahead: (set, is) => `${recv}.${rsLib('ahead')}(${set}, ${is})`,
    second: (set) => `${recv}.${rsLib('second_in')}(${set})`,
    ctxWord: () => `${recv}.${rsLib('ctx_word')}()`,
    sameLine: (flag) => (flag === undefined ? `!${recv}.peek().nl` : `${recv}.peek().fl & ${flag} == 0`),
    adjacent: () => `${recv}.${rsLib('adjacent')}()`,
    follow: (open, close, set) => `${recv}.${rsLib('follow')}(${open}, ${close}, ${set})`,
    retag: (sig, open) => `${recv}.retag(${sig}, ${open})`,
    recode: (text, open, close) => `${recv}.recode(${text}, ${open}, ${close})`,
    // (the lookahead's value first: the call borrows the parser too)
    passed: () => `${recv}.cfm_passed()`,
    cutAt: (x) => `{ let c = ${x}; ${recv}.${rsLib('cut_at')}(c) }`,
    when: (mask, val) => `(${recv}.${rsLib('ctx')} & ${mask} == ${val})`,
    goalWhen: (mask, val) => `(${recv}.${rsLib('gw')} & ${mask} == ${val})`,
    inPlace: (kind, stmts) => (kind === 'alt' ? `(|p: &mut Self| -> bool { ${stmts} })(${recv})` : stmts),
    ret: (cond) => cond,
    // The body is a boolean expression (no `?`, no return), so the context is put back on either outcome.
    ctx: (keep, set, cond) => `{ let _c = ${recv}.${rsLib('ctx')}; ${recv}.ctx = ${ctxWord(keep, set, '_c')}; let _r = (${cond}); ${recv}.ctx = _c; _r }`,
    // A markup container (parser-ir.ts MkOp): the element-name register, saved and put back as ctx is.
    mk: (cond) => `{ let _m = ${recv}.mk; let _r = (${cond}); ${recv}.mk = _m; _r }`,
    mkTest: (op) => `${recv}.${rsLib(`mk_${op}`)}()`,
    branch: (cond, clean, went) => branchRs(cond, r, clean, rec, went),
    // A shared prefix's suffixes (parser-ir.ts AltShare), in the choice's closure over `p`: the
    // best's children stay at c; a branch that beats it is moved down over them (the best's
    // drained), one that does not is reset to its mark.
    longest: (branches, went) => {
      const win = 'won = true; e = p.pos;';
      // Recording: the winner's rows move down over the rows of the suffix it beat, as its children
      // do (by rows, not by slots: the test is the table's own lengths).
      const rows = rec ? `p.st.${rsLib('rows_down')}(ct, tm); ` : '';
      const tries = branches.map((b, i) => (r
        ? `if ${b} && (!won || p.pos > e) { ${win}${PLACE ? ` ${wentRs(went[i]!, 'p', 'p0')}p.${rsLib('unread')}(p0); } else { ${wentRs(went[i]!, 'p', 'p0')}p.back(p0); }` : ` } ${wentRs(went[i]!, 'p', 'p0')}p.back(p0);`}`
        : `{ let m = p.${rsLib('mark')}();${rec ? ' let tm = p.st.tn;' : ''} if ${b} && (!won || p.pos > e) { if m.sb != c { p.scratch.drain(c..m.sb); } ${rows}${win} ${wentRs(went[i]!, 'p', 'p0')}${wonBackRs('p', 'p0')} } else { ${wentRs(went[i]!, 'p', 'p0')}p.reset(m);${rec ? ' p.st.tn = tm;' : ''}${lostBackRs('p', 'p0')} }`));
      return `let p0 = p.pos;${r ? '' : ` let c = p.scratch.len();${rec ? ' let ct = p.st.tn;' : ''}`} let mut won = false; let mut e = p0; ${tries.join(' ')} if won { p.pos = e; } won`;
    },
    tokenIs: (by, id) => `t.${by} == ${id}`,
    peekChoice: `let t = ${recv}.peek(); `,
    guarded: (test, branch) => `if ${test} ${branch}`,
    choice: (tries, total) => `${tries.join(' ')}${total ? '' : ' false'}`,
    // FIRST dispatch; restore pos/scratch/builder on arm half-failure (like a choice).
    predictive: (arms) => `let t = ${recv}.peek();\n${arms.map((a, i) => `        ${i === 0 ? 'if' : 'else if'} ${a.test} ${a.branch}`).join('\n')}\n        false`,
    // A shape's step (building form): its slot tagged; a marked body's slots preceded by the
    // iteration marker (inserted when the body matched). Inherited context is refused before here.
    ...(SHAPE_RS && !r ? { shaped: (s: Step, body: string) => {
      if (s.inh?.length || s.threadInit) throw new Error('rustTarget: inherited context attributes are not printed yet');
      const tagged = s.tag !== undefined ? `(${body} && ${recv}.sh_tag(${s.tag}))` : body;
      const rec = (x: string) => (s.rec !== undefined ? `(${x} && { q${s.rec} = ${recv}.scratch.len(); true })` : x);
      const won = (x: string) => (s.won !== undefined ? `(${x} && { ${recv}.won_arm = ${s.won}; true })` : x);
      if (s.mark === undefined) return won(rec(tagged));
      return won(rec(`{ let c = ${recv}.scratch.len(); if ${tagged} { ${s.none ? `let o = ${recv}.off_at(${recv}.pos) as u32; ${recv}.b.mark_at(&mut ${recv}.scratch, c, ${s.mark}, o)` : `${recv}.b.mark(&mut ${recv}.scratch, c, ${s.mark})`}; true } else { false } }`));
    },
    // Rust: a record is a local of the condition's own block (a body is a non-capturing closure,
    // so the block is the one frame both the step and the end of the condition are in); the
    // builder gets them when the condition holds, right before the accept site's finish.
    recs: (ks: number[], cond: string) => `{ ${ks.map((k) => `let mut q${k} = 0usize; `).join('')}(${cond}) && { ${ks.map((k) => `${recv}.b.rec(${k}, q${k}); `).join('')}true } }` } : {}),
  };
  return L;
}
// The low bits of a form (FORM_LOW), in a grammar with target contexts; the form itself otherwise.
const lowRs = (ir: { assignTargets?: AssignTargetsIR }, f: string): string => (ir.assignTargets ? `(${f} & 3)` : f);
// Declared target contexts' state on the parser (as target-ts.ts targetRuntimeTs): the open
// container's accumulator (an enclosing one's is a local of its arm: accRun), acc_f the form of the container arm that just matched.
// With a demand context also the re-parse in progress (its start; -1 none), the re-parses and those above the bound (src/ir/reparse-family.ts).
const targetFieldsRs = (ir: ParserIR): string => (ir.assignTargets ? `\n    acc: u8,\n    acc_f: u8,${ir.assignTargets.demand ? '\n    rp_at: isize,\n    rp_n: usize,\n    rp_over: usize,' : ''}` : '');
const targetInitRs = (ir: ParserIR): string => (ir.assignTargets ? ` acc: 0, acc_f: 0,${ir.assignTargets.demand ? ' rp_at: -1, rp_n: 0, rp_over: 0,' : ''}` : '');
function targetRuntimeRs(ir: ParserIR): string {
  const t = ir.assignTargets;
  if (!t) return '';
  return `
    fn acc_out(&mut self, low: u8, last: u8) { let q = self.acc & ${t.passes}; self.acc_f = q | low | ((q << 1) & last); }
    fn acc_k(&mut self, m: u8) -> bool { self.acc = (self.acc & !((self.acc >> 1) & ${t.passes}) & (self.form | !m) & ${t.passes}) | (self.form & (m << 1)); true }
${rsNeed('acc_s') ? `
    fn acc_s(&mut self) -> bool { self.acc &= !((self.acc >> 1) & ${t.passes}); true }` : ''}`;
}
// Over `p`: a step inside a closure or a method that took `let p = self`. `r`: in recognize form.
const stepCondP = (s: Step, ids: LexIdPlan, _ar: ArenaIdPlan, r = false): string => walkExpr(s, rsSteps(ids, 'p', r));
// The step over `p` as the body of a function returning whether it matched.
const stepStmtsP = (s: Step, ids: LexIdPlan, _ar: ArenaIdPlan, r = false): string => walkStmts(s, rsSteps(ids, 'p', r));
// ParserIR.lookaheads, one method each, in recognize form (ParserIR.forms): whether the body
// matches here. It undoes the position, and the scratch list and the builder too when its body
// runs a Pratt rule's building form (Forms.lookBuilds).
function lookFns(ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan): string {
  return ir.lookaheads.map((body, id) => {
    const builds = ir.forms.lookBuilds[id]!;
    // (with the place, as the TS target's: a lookahead's tokens nobody took, but where it says what is wanted and refuses)
    const flat = !PLACE || looksFlat(body), held = !flat && keepsReach(ir), wants = PLACE && looksWanted(ir, id) && !looksOne(body), undo = `${wentRs(KEPT_RS?.counted.list(body) ?? false, 'p', builds ? 'm.pos' : 'sp')}${builds ? undoRs('p') : PLACE ? `p.${rsLib('unread')}(sp);` : 'p.back(sp);'}`;
    return `    fn look_${id}(&mut self) -> bool { let p = self; ${builds ? ckptRs('p') : 'let sp = p.pos;'}${flat ? '' : ' let f = p.far;'}${held ? ' p.looking += 1;' : ''} let r = ${allOf(body.map((x) => stepCondP(x, ids, ar, true)))}; ${held ? 'p.looking -= 1; ' : ''}${wants ? `if !r { ${builds ? undoRs('p') : 'p.back(sp);'} return r; } ` : ''}${undo}${flat ? '' : ' p.far = f;'} r }\n`;
  }).join('');
}
// ParserIR.shared, one method per form it is printed in (ParserIR.forms): the step, run against
// the parser's scratch list and builder (recognized: neither). It undoes nothing: a failed step
// leaves what it advanced and appended for the construct around its site to undo, as the inlined
// step did. `#[inline]` is a hint only: a step printed at one site was a closure with one caller,
// which LLVM always inlines; a shared step has several callers, and the hint lets LLVM inline the
// small ones there (fewer instructions per parse than no hint, measured; `#[inline(always)]` is no
// better and inlines the large ones too).
// Printed by need: a shared body a rule calls (its call recorded by the `shared` lowering), and
// those the bodies printed call in turn, until none is added; a form whose every occurrence the
// printer spelled in place is not printed. The recovery engine dispatches to every building one.
function sharedFns(ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan): string {
  // (the third: the recording form, Forms.siteShared)
  const fns = ir.shared.map(() => ['', '', '']);
  for (let added = true; added;) {
    added = false;
    ir.shared.forEach((s, id) => {
      if (ir.forms.buildShared[id] && !fns[id]![0] && rsNeed(`sub_${id}`)) { fns[id]![0] = `    #[inline]\n    fn sub_${id}(&mut self) -> bool { let p = self; ${stepStmtsP(s, ids, ar)} }\n`; added = true; }
      if (ir.forms.siteShared[id] && !fns[id]![2] && rsNeed(`sub_${id}_s`)) { fns[id]![2] = `    #[inline]\n    fn sub_${id}_s(&mut self) -> bool { let p = self; ${walkStmts(s, rsSteps(ids, 'p', false, true, true))} }\n`; added = true; }
      if (ir.forms.recognizeShared[id] && !fns[id]![1] && rsNeed(`sub_${id}_r`)) { fns[id]![1] = `    #[inline]\n    fn sub_${id}_r(&mut self) -> bool { let p = self; ${stepStmtsP(s, ids, ar, true)} }\n`; added = true; }
    });
  }
  return fns.map(([b, r, s]) => b! + r! + s!).join('');
}

// The Rust spelling of an rd rule's shell (parser-ir.ts, ruleShell), common to its two forms;
// a guard reads the buffered token t (past the last one the end token).
const rsRuleBase = (recv: string) => ({
  ind: '        ',
  noTokens: 'self.toks.is_empty()',
  ifThen: (test: string, then: string) => `if ${test} ${then}`,
  armJoin: '\n',
  peekOpt: `        let t = ${recv}.peek();`,
  guard: (g: Guard, keyed: boolean, stmt: string) => {
    const c = guardCond(g, 't', keyed, recv);
    return ifRs(c, stmt);
  },
  dispatch: dispatchRsL,
  // The commit switch runs before the frame, over `self` (the recognize form's frame takes `p`).
  commitPeek: '        let t = self.peek();',
  guardConds: (g: Guard) => guardCond(g, 't', false, 'self'),
  commitSw: commitSwRs,
});

// A rule in recognize form (ParserIR.forms): whether it matches here, advancing past it. An rd
// rule has rdRule's control flow building nothing: its longest match compares end positions only
// (a tie only chooses which node, and none is built). A Pratt rule runs its building form and
// drops the node (the lookahead around it undoes the builder: Forms.lookBuilds).
function ruleR(r: RuleIR, ids: LexIdPlan, ir: ParserIR): string {
  if (r.kind === 'pratt') return `    fn rec_${r.name}(&mut self) -> bool { ${rsDropRs('self', `p.parse_${r.name}()`, `self.parse_${r.name}()`)} }`;
  const k = ir.memo?.findIndex((x) => x === r.name) ?? -1;
  // A kept rule (ParserIR.memo): its recognizer reads and keeps its end through the memo (memo_at).
  const kept = k < 0 ? '' : `    fn rec_${r.name}(&mut self) -> bool {
        let at = self.memo_at(${k});
        if at < 0 { return self.rec_${r.name}_run(); }
        let h = self.pick_hit(at);
        if h >= 0 { return h > 0; }
        let (ml, b) = (self.look_max(), self.pick_lend());
        self.set_max_look(0);
        let ok = self.rec_${r.name}_run();
        self.pick_keep(at, ok, ml, b);
        ok
    }
`;
  return kept + ruleShell(r, ir, ids, {
    ...rsRuleBase('p'),
    steps: rsSteps(ids, 'p', true),
    pick: null,
    fn: (lines) => `    fn rec_${r.name}${k < 0 ? '' : '_run'}(&mut self) -> bool {\n${lines.join('\n')}\n    }`,
    accept: () => '{ return true; }',
    open: () => '        let p = self; let save = p.pos;',
    peekOrFail: '        let t = p.peek();',
    fail: (_clean, went) => `        ${wentRs(went, 'p', 'save')}p.back(save);\n        false`,
    openBest: () => '        let p = self; let save = p.pos; let mut best_pos = save;',
    cand: ({ cond, went }) => `{ if ${cond} && p.pos > best_pos { best_pos = p.pos;${PLACE ? ` ${wentRs(went, 'p', 'save')}p.${rsLib('unread')}(save); } else { ${wentRs(went, 'p', 'save')}p.back(save); }` : ` } ${wentRs(went, 'p', 'save')}p.back(save);`} }`,
    closeBest: () => '        p.pos = best_pos;\n        best_pos > save',
    commitSteps: rsSteps(ids, 'self', true),
    committed: (conds, body) => commitRs(conds, body, 'return false;'),
    commit: ({ cond, undo, nullable, went }) => `{ ${undo ? 'let save = self.pos; ' : ''}if ${cond}${nullable ? ' && self.pos > save' : ''} { return true; }${undo ? ` ${wentRs(went, 'self', 'save')}self.back(save);` : ''} }`,
    commitFail: '{ return false; }',
  });
}

// Longest match: the best node so far stays built: `ck` moves past it, so a later alternative
// that does not beat it is restored away and one that does leaves it unreferenced.
// A rule of the target closure (RdRule.altForm) leaves its winning arm's form in self.form: an arm
// that is not a unit arm sets it (a unit arm's call left it); a longest match keeps the best's in bfm.
const setFormRs = (form: string | null) => (form === null ? '' : `self.form = ${form}; `);
// Recognize, then build (parser-ir.ts markPicks): the cells of the kept ends of the rules in ParserIR.memo
// (pick.algo.ts), the token list they were found over, the epoch and the live frames' depth (pick_in).
function memoMethodsRs(ir: ParserIR): string {
  const n = ir.memo?.length ?? 0;
  if (n === 0) return '';
  const w = pickCells(ir);
  return `    fn mm_same(&self) -> bool { self.mm_toks == (self.toks.as_ptr() as usize, self.toks.len()) }
    /// A live frame begins; the outermost one (or one over another token list) begins an epoch.
    fn pick_in(&mut self) {
        if self.pk_depth == 0 || !self.mm_same() {
            self.mm_toks = (self.toks.as_ptr() as usize, self.toks.len());
            if self.pk_epoch == ${pickEpochEnd(ir)} { self.mm.fill(0); self.pk_epoch = 0; }
            self.pk_epoch += 1;
        }
        self.pk_depth += 1;
    }
    /// The cell of kept rule k at the position, or -1 where nothing is kept.
    fn memo_at(&mut self, k: usize) -> isize {
        if self.pk_depth == 0 || !self.mm_same() { return -1; }
        let at = (self.pos * ${n} + k) * ${w};
        if at >= self.mm.len() { self.mm.resize((self.toks.len() + 1) * ${n * w}, 0); }
        at as isize
    }
    fn mm_get(&self, at: isize) -> isize { self.mm[at as usize] as isize }
    fn mm_put(&mut self, at: isize, v: isize) { self.mm[at as usize] = v as i32; }${inKey(ir, 'picks', 'word') ? '\n    fn mm_ctx(&self) -> isize { self.ctx as isize }' : ''}
${emitPickFamily(rustLowering, ir).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
`;
}
// The frame around a rule's pick function (parser-ir.ts PickLowering).
const pickRs = (r: RdRule): PickLowering => ({
  frame: (cases, walk) => `        let pi = self.pick_${r.name}();\n        if pi != -2 {\n        match pi {\n${cases.map((c) => `            ${c.i} => ${c.stmt}`).join('\n')}\n            _ => {}\n        }\n        self.pk_depth -= 1;\n        } else {\n${walk}\n        }`,
});
// The place of an error (place.algo.ts): the marks, the runs (with the parse's own builder, emptied: it may hold what the caller gave it), and what a refused parse's error
// is made of: its place, where the parse passed the nesting limit, and whether the tokens before the place are a whole text.
function placeRuntimeRs(ir: ParserIR, ids: LexIdPlan): string {
  // (place_mark needs twice the kinds, and one literal past the last, in 16 bits each: no grammar comes near)
  const mark = ids.lids.length, kinds = ids.kids.length;
  return `${keepsReach(ir) ? `    // How far each attempt that may be kept came: the furthest position before it put aside, and given back.
    fn reach_in(&mut self) { self.fs.push(self.far); self.far = 0; }
    fn reach_out(&mut self) -> isize { let v = self.far.max(self.pos); self.far = self.far.max(self.fs.pop().unwrap_or(0)); v as isize }
` : ''}    fn placed(&mut self, ok: bool) -> (usize, isize, bool) {
        let (end, deep) = (self.pos, self.deep_at);
        if deep >= 0 { return (end, deep, false); }
        let at = self.place();
        (at, deep, ok && at == end)
    }
    fn place_mark(&mut self, i: usize, on: bool) {
        self.toks.edit(|v| {
            if i >= v.len() { let e = v.last().map_or(0, |t| t.end); v.push(Tok { off: e, end: e, lid: ${mark}, nl: true, ..END_TOKEN }); return; }
            let t = &mut v[i];
            if t.lid == ${mark} { if t.kid == 0 { v.pop(); } else { t.lid = 0; } } else if t.lid == 0 { t.lid = ${mark}; } else if on { t.kid += ${kinds}; } else { t.kid -= ${kinds}; }
        });
    }
    fn place_parse(&mut self) {
        self.pos = 0; (self.max_look, self.peek_end) = (0, 0);
        (self.bud, self.room, self.deep_at) = (${DEPTH_INIT_RS}, 0, -1);${rsNeed('cfm') ? ' self.cfm_open();' : ''}${ir.calls ? ' self.cfm_may(); self.ko_ck = (0, 0);' : ''}${rsNeed('pratt_state') ? '\n        (self.capped, self.form, self.tail) = (false, 0, false);' : ''}${rsNeed('ctx') ? `\n        self.ctx = ${ir.goals ? `self.gw & ${ir.goalCtx}` : '0'};` : ''}
        self.b.restore((0, 0)); self.scratch.clear();
        let _ = self.${ir.entries ? 'parse_entry(self.began)' : `${rsRootCall(ir)}()`};
    }
${indentRs(emitPlaceFamily(rustLowering, ir, false, 'runs'))}
`;
}

// (what follow asks, and the cells)
function placeCellsRs(ir: ParserIR, ids: LexIdPlan): string {
  if (!hasFollowSteps(ir)) return '';
  return `
    fn place_clear(&mut self) { for &j in &self.bm_log { self.bm[j as usize] = 0; } self.bm_log.clear(); self.bm_none = usize::MAX; }
    fn place_hide(&mut self, at: usize) { ${placePairs(ir, ids).map(([o, c]) => `self.hide(${o}, ${c}, at);`).join(' ')} }
    fn place_stop(&mut self) { if self.deep_at < 0 { self.deep_at = self.pos as isize; self.bud -= ${DEPTH_STICKY}; } }
${indentRs(emitPlaceFamily(rustLowering, ir, false, 'cells'))}`;
}
const indentRs = (t: string): string => t.split('\n').map((l) => (l ? `    ${l}` : l)).join('\n');

// A rule's pick function (parser-ir.ts pickShell), over its recognize form: -2 no pair live, else
// the winner of its candidates (-1: none), the live frame entered (the caller leaves it: pk_depth).
function pickFnRs(r: RdRule, ids: LexIdPlan): string {
  return pickShell(r, ids, { ...rsRuleBase('self'), steps: rsSteps(ids, 'self', true) }, {
    fn: (lines) => `    fn pick_${r.name}(&mut self) -> i32 {\n${lines.join('\n')}\n    }`,
    open: '        let save = self.pos;\n        let mut best_pos = save; let mut pi: i32 = -1;\n        let t = self.peek();',
    live: (alts) => `        let live = ${alts.map((c) => (c.length ? `(${c.join(' && ')})` : 'true')).join(' || ')};\n        if !live { return -2; }\n        self.pick_in();`,
    cand: (i, cond, went) => `{ if ${cond} && (self.pos > best_pos || self.pos == best_pos && ${i} < pi) { best_pos = self.pos; pi = ${i};${PLACE ? ` ${wentRs(went, 'self', 'save')}self.${rsLib('unread')}(save); } else { ${wentRs(went, 'self', 'save')}self.back(save); }` : ` } ${wentRs(went, 'self', 'save')}self.back(save);`} }`,
    // (none won exactly when the best end is still save: the form that reads best_pos after its last assignment)
    close: '        if best_pos > save { pi } else { -1 }',
  });
}
// rec: the rule's recording form (SITES_RS above; Forms.siteRules). entry: the entry rule's recording
// form of an entry group: the plain form, its own repetition's body a site (site_iter, inside the
// repetition's closure: receiver `p`); nothing below it records.
const entryStepsRs = (P: StepLowering): StepLowering => ({ ...P, iter: (body, gid, alone) => {
  if (FLAT_RS) return `p.site_iter(|p| ${body}, ${gid})`;
  ENTRY_ITER_RS = alone === body ? body : `{ let lm = p.lg_len(); ${alone} }`;
  return `p.site(|p| ${body}, ${gid}, true)`;
}, ...(HOLD_RS && !FLAT_RS ? { undone: (name: string, call: string) => (SLASH_RULES_RS.has(name) ? `(${call} || p.${rsLib('lg_back')}(lm))` : call) } : {}) });
function rdRule(r: RdRule, ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, rec = false, entry = false): string {
  const rid = ruleIdOf(ar, r.twinOf ?? r.name);
  const sig = `    fn ${rec ? 's' : ''}parse_${r.name}(&mut self) -> ${rsRuleTy()} {`;
  if (!rec && !entry && valuedRs(r, ids)) return valuedRuleRs(r, ir, ids);
  return ruleShell(r, ir, ids, {
    ...rsRuleBase('self'),
    steps: entry ? entryStepsRs(rsSteps(ids, 'self', false, true, !FLAT_RS)) : rsSteps(ids, 'self', false, true, rec),
    fn: (lines) => `${sig}\n${lines.join('\n')}\n    }`,
    accept: (i, form) => `{ ${rsAcceptRs(aid(r.name, `alt${i}`, rid), 'sb, self.off_at(save), save', setFormRs(form))} }`,
    open: (clean) => `        let save = self.pos; let sb = self.scratch.len();${clean ? '' : ` let ck = self.b.checkpoint();${rec ? ' let tn = self.st.tn;' : ''}`}`,
    peekOrFail: '        let t = self.peek();',
    fail: (clean, went) => (clean ? `        ${rsNo()}` : `        ${wentRs(went && !rec, 'self', 'save')}self.back(save); self.scratch.truncate(sb); ${restoreRs('self', 'ck')};${rec ? ' self.st.tn = tn;' : ''}\n        ${rsNo()}`),
    // Recording: t0 is the table's length at the frame's open; a winner's rows move down over the
    // rows of the best it beat (whose nodes stay in the builder, dropped from the child stack).
    openBest: (l) => `        let save = self.pos; let sb = self.scratch.len(); let ${mutRs(l)}ck = self.b.checkpoint();${rec ? ` let ${mutRs(l)}tn = self.st.tn; let t0 = tn;` : ''}\n        let mut best: Option<Spanned<B::H>> = None; let mut best_pos = save;${biRs(l)}${l.forms ? ' let mut bfm: u8 = 0;' : ''}`,
    memo: !rec || REC_MEMO_RS,
    cand: (c, form) => { const more = `${bestMark(c)}${form === null ? '' : ` bfm = ${form};`}`; return c.won ? candWonRs(c, (i) => aid(r.name, `alt${i}`, rid), more) : candRs(c, aid(r.name, `alt${c.i}`, rid), more, rec); },
    closeBest: (forms) => `        self.pos = best_pos;${forms ? '\n        self.form = bfm;' : ''}\n        ${rsBestRs()}`,
    committed: (conds, body) => commitRs(conds, body, `return ${rsNo()};`),
    commit: (c, form) => c.won ? commitWonRs(c, (i) => aid(r.name, `alt${i}`, rid), setFormRs(form), false) : commitBodyRs(aid(r.name, `alt${c.i}`, rid), { ...c, cond: memoCondRs(c.site, c.cond) }, form === null ? undefined : `{ ${setFormRs(form)}}`, rec),
    commitFail: `{ return ${rsNo()}; }`,
    pick: pickRs(r),
  });
}
// A typed build's rd rule as a function that returns its value (typedPrattRs: the word and its flags), and the rule itself
// for the callers whose plans read slots: the value in one.
function valuedRuleRs(r: RdRule, ir: ParserIR, ids: LexIdPlan): string {
  const id = (i: number): number => SHAPE_RS!.plan.armId(r.name, `alt${i}`), steps = rsSteps(ids, 'self', false, true, false);
  const direct = (i: number, o: Pick<DirectSiteRs, 'skip' | 'first'>, form: string | null, undo: boolean, group = false): string | null => {
    const d = directRs(id(i), ids, group);
    return d && directArmRs(d, id(i), { ir, ids, steps, held: new Map(), ...o }, setFormRs(form), undo);
  };
  const L: RuleLowering = {
    ...rsRuleBase('self'), steps,
    fn: (lines) => `    fn parse_${r.name}(&mut self) -> bool { let at = self.pos; let (w, f) = self.${r.name}_v(); if f == 0 { return false; } let to = self.pos; self.${rsLib('put_v')}(w, f, at, to); true }
    fn ${r.name}_v(&mut self) -> (u64, u64) {\n${lines.join('\n')}\n    }`,
    arm: (i, form) => direct(i, { skip: 0, first: r.predictive ? 't' : null }, form, !r.clean),
    accept: (i, form) => `{ let v = self.fin_v::<{ ${slotArmRs(id(i))} }>(sb, save); ${setFormRs(form)}return v; }`,
    open: (clean) => `        let save = self.pos; let sb = self.scratch.len();${clean ? '' : ' let ck = self.b.checkpoint();'}`,
    peekOrFail: '        let t = self.peek();',
    fail: (clean) => (clean ? '        (0, 0)' : '        self.back(save); self.scratch.truncate(sb); self.b.restore(ck);\n        (0, 0)'),
    openBest: (l) => `        let save = self.pos; let sb = self.scratch.len(); let ${mutRs(l)}ck = self.b.checkpoint();\n        let mut best: Option<Spanned<B::H>> = None; let mut best_pos = save;${biRs(l)}${l.forms ? ' let mut bfm: u8 = 0;' : ''}`,
    memo: true,
    cand: (c, form) => { const more = `${bestMark(c)}${form === null ? '' : ` bfm = ${form};`}`; return c.won ? candWonRs(c, id, more) : candRs(c, id(c.i), more); },
    closeBest: (forms) => `        self.pos = best_pos;${forms ? '\n        self.form = bfm;' : ''}\n        match best { Some(n) => self.b.value_of(n.h), None => (0, 0) }`,
    committed: (conds, body) => commitRs(conds, body, 'return (0, 0);'),
    commit: (c, form) => (c.site === null && !c.nullable ? direct(c.i, { skip: r.altGuard[c.i]?.skip ?? 0, first: 't' }, form, c.undo, c.won !== undefined) : null)
      ?? (c.won ? commitWonRs(c, id, setFormRs(form), true) : commitBodyRs(id(c.i), { ...c, cond: memoCondRs(c.site, c.cond) }, form === null ? undefined : `{ ${setFormRs(form)}}`, false, false, true)),
    commitFail: '{ return (0, 0); }',
    pick: pickRs(r),
  };
  return ruleShell(r, ir, ids, L);
}
// A NUD that matched nothing: the state its frame leaves when no arm won (prattRule's nudClose).
const nudFailRs = (): string => `return self.${rsLib('nud_none')}();`;
// The mixfix operand re-bind (rebind-family.ts, the one `rb_led`): each led that has one is a site,
// its four steps (connector, operand, L2, the rest) the cases of `rb_step`. The engine's part: a mark
// is mark() as four ints; the cap is the tail split off for the operand's call, then appended back
// (linear in the tail, on the failure path only); rb_led's memo cell (token, site) is 5 i32 of rbm,
// grown when a cell is first written (on the failure path only), zeros where nothing is kept.
const RB_SITES = new WeakMap<LexIdPlan, Map<string, number>>();
function rbSite(ids: LexIdPlan, steps: string[]): number {
  let m = RB_SITES.get(ids);
  if (m === undefined) RB_SITES.set(ids, (m = new Map()));
  const key = JSON.stringify(steps);
  let i = m.get(key);
  if (i === undefined) m.set(key, (i = m.size));
  return i;
}
// The demand form of a target context (parser-ir.ts DemandIR), as target-ts.ts demandFnsTs:
// the twins, dfix, twin_form, reparse_from (src/ir/reparse-family.ts) and its externs, and per rule
// the cold demand_<rule>.
function demandFnsRs(ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, shared: SharedAlgorithms): string {
  const D = ir.assignTargets?.demand;
  if (!D) return '';
  const S = rsSteps(ids, 'self', false);
  const twinOf = (f: string) => `((${f} >> ${DEFER_SHIFT}) & 7) as isize - 1`;
  return `
    fn rp_mark(&mut self) -> (isize, isize, isize, isize) { let m = self.${rsLib('mark')}(); (m.pos as isize, m.sb as isize, m.ck.0 as isize, m.ck.1 as isize) }
    fn rp_reset(&mut self, p: isize, s: isize, c: isize, e: isize) { self.reset(Mark { pos: p as usize, sb: s as usize, ck: (c as usize, e as usize) }); }
    fn rp_pos(&mut self) -> isize { self.pos as isize }
    fn rp_at(&mut self) -> isize { self.rp_at }
    fn rp_set_at(&mut self, p: isize) { self.rp_at = p; }
    fn rp_count(&mut self, over: bool) { self.rp_n += 1; if over { self.rp_over += 1; } }
    fn rp_twin(&mut self, k: isize) -> bool {
        match k {
${D.twins.map((t) => `            ${t.k} => self.twin${t.k}(),`).join('\n')}
            _ => false,
        }
    }
${D.twins.map((t) => `    // twin of arm ${t.arm} of ${t.rule}\n    fn twin${t.k}(&mut self) -> bool { ${demandTwinCond(t, S)} }`).join('\n')}
${D.rd.map((r) => rdRule(r, ir, ids, ar)).join('\n')}
${shared.reparseFamily(KEPT_RS !== null).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
    fn twin_form(&mut self, k: isize, p0: isize, stop: isize) -> u8 { if self.reparse_from(p0, stop, k) { self.acc_f } else { 0 } }
    fn dfix(&mut self, q: isize, ok: bool) -> bool {
        if !ok { return false; }
        let f = self.form;
        self.form = if f & ${D.assigned} != 0 { ${D.pass} } else if f & ${D.defer} != 0 { let s = self.pos as isize; self.twin_form(${twinOf('f')}, q, s) } else if self.capped || f & 3 != 0 { 0 } else { ${D.pass} };
        true
    }
${ir.rules.filter((r): r is PrattRule => r.kind === 'pratt' && demandLids(r, ids, D).length > 0).map((r) => `    #[cold]
    #[inline(never)]
    fn demand_${r.name}(&mut self, op: isize, form: isize, p0: isize, stop: isize) -> bool {
        if ${demandLids(r, ids, D).map((l) => `op != ${l}`).join(' && ')} { return true; }
        (self.twin_form(${twinOf('form')}, p0, stop) & ${D.pass}) != 0
    }`).join('\n')}`;
}
// The failure memo (candmemo-family.ts) on the parser: the buckets (a power of two of i32: the
// newest record in each, -1 none) and the records (cfmCells i32 each), both grown with the records up to the
// store's maximum, never with the text. The store (CfmStore) travels with a document or the builder's workspace
// from parse to parse, as the bracket matches' cells do; each parse drops what the last one kept (cfm_open).
function candMemoRuntimeRs(ir: ParserIR, recovery: boolean): string {
  if (!hasFailMemo(ir)) return '';
  return `
    fn cfm_b_get(&self, s: isize) -> isize { self.cfm.cfb[(s as usize) & (self.cfm.cfb.len() - 1)] as isize }
    fn cfm_b_put(&mut self, s: isize, r: isize) { let m = self.cfm.cfb.len() - 1; self.cfm.cfb[(s as usize) & m] = r as i32; }
    fn cfm_b_len(&self) -> isize { self.cfm.cfb.len() as isize }
    fn cfm_b_grow(&mut self) { let n = (2 * self.cfm.cfb.len()).max(4); self.cfm.cfb = vec![-1; n]; }
    fn cfm_r_get(&self, r: isize, f: isize) -> isize { self.cfm.cfr[(${cfmCells(ir)} * r + f) as usize] as isize }
    fn cfm_r_put(&mut self, r: isize, f: isize, v: isize) {
        let at = (${cfmCells(ir)} * r + f) as usize;
        if at >= self.cfm.cfr.len() { let n = (at + 1).max(2 * self.cfm.cfr.len()).max(${cfmCells(ir)} * 2); self.cfm.cfr.resize(n, 0); }
        self.cfm.cfr[at] = v as i32;
    }
${hitTells(ir) ? `    fn cfm_ctx(&self) -> isize { ${inKey(ir, 'failmemo', 'word') ? `self.${rsLib('ctx')} as isize` : '0'} }
` : ''}${KEPT_RS ? '' : '    fn cfm_bud(&self) -> isize { self.bud }\n'}    fn cfm_left(&self) -> isize { self.bud + self.room }
${KEPT_RS && !callsAskOff(ir) ? '' : '    fn cfm_take(&mut self, b: isize) { if b > self.bud { self.room -= b - self.bud; self.bud = b; } }'}${inKey(ir, 'failmemo', 'name') ? '\n    fn cfm_mk(&self) -> isize { self.mk as isize }' : ''}
${emitCandMemoFamily(rustLowering, ir, [], recovery).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}`;
}
// The trail's externs (trail.algo.ts; its state: rsSlashParam) and the end of a parse.
// relex_win: in a document's parse (Trail::win) a demand relexes a window, by the document's own step; in any other, or where the window meets a lex error, the WHOLE text
// with the log (the stream is a pure function of the two, so the two are equal): into a new list, cut again at the cap in force; it returns the lists' common prefix (and no suffix: mapIdx finds an index past it by its
// offset). toks_new: every cache by token
// index starts again. lex_end: the demands at or past where the parse ended read no token it took and are undone, as
// a candidate's are; false: the text has a lex error in the forms the parse demanded.
// cap_open / cap_close (rebindRuntimeRs): a cap at token i, and its end (c: the cap around it, found by its offset: a
// demand under the inner one relexed the list).
// Every cache by token index starts again.
// (a re-bind's memo starts its next epoch by itself; only a re-lex in the middle of one, with slash forms, must: rbmNew)
const rsToksNew = (ir: ParserIR, p: string): string => `${hasRebind(ir) && ir.slash ? ` ${p}.rbm_new();` : ''}${rsNeed('memo') ? ` ${p}.mm_toks = (0, 0);` : ''}${rsNeed('bm_at') ? ` ${p}.bm = bm_open(&mut ${p}.bm, &mut ${p}.bm_log); ${p}.bm_none = usize::MAX;` : ''}`;
function trailRuntimeRs(ir: ParserIR, recovery: boolean, guessFn: string): string {
  const rb = hasRebind(ir), sk = hasSlashSkips(ir), tf = tplCookedUsed(ir), mend = recovery && hasMend(ir);
  return `${mend ? `    fn lex_tot(&self, t: &mut Vec<Tok>, stk: &mut LexStacks) { if stk.tr.md { stk.tr.so.clear();${sk ? ' stk.tr.sl_ok = false;' : ''} let went = std::mem::take(&mut stk.tr.went); *t = mend_toks(self.src${gwRs(ir, 'self.gw')}, Some(&mut stk.tr), false, &went).0; stk.tr.went = went; } else { lex_into_t_all(self.src, t, stk); } }
` : ''}${recovery ? `    fn en_gen(&self) -> isize { if self.tr.lg.is_empty() { 0 } else { self.tr.lgi[self.tr.lg.len() - 1] } }
    fn en_off(&self, i: isize) -> isize { if i < 0 { return -1; } match self.toks.get(i as usize)${rb ? '.or_else(|| self.tr.cf.get(i as usize - self.toks.len()))' : ''} { Some(t) => t.off as isize, None => 2147483647 } }
    fn en_at(&self, o: isize) -> isize { self.toks.partition_point(|t| (t.off as isize) < o) as isize }
    fn lg_gen(&self, m: isize) -> isize { if m == 0 { 0 } else { self.tr.lgi[m as usize - 1] } }
    fn kp_gen(&self, e: isize) -> isize { self.tr.kp[e as usize].3 }
    fn kp_old(&mut self, m: isize, _: isize, _: isize) {
        let (lg, mut t, mut stk) = (self.tr.lg[..m as usize].to_vec(), Vec::new(), LexStacks::default());
        stk.tr.lg = lg.clone(); stk.tr.tot = self.tr.tot;${lexReadsGoal(ir) ? ' stk.gw = self.gw;' : ''}${mend ? ' stk.tr.md = self.tr.md; stk.tr.went = self.tr.went.clone();' : ''}
        if self.tr.tot { ${mend ? 'self.lex_tot(&mut t, &mut stk)' : 'lex_into_t_all(self.src, &mut t, &mut stk)'}; } else { let _ = lex_into_all(self.src, &mut t, &mut stk); }
        self.tr.kp.push((0, lg, t, self.lg_gen(m)));
    }
    fn kp_toks(&self, e: isize) -> isize { self.tr.kp[e as usize].2.len() as isize }
    fn kp_tok(&self, e: isize, i: isize) -> isize { self.tr.kp[e as usize].2[i as usize].off as isize }
` : ''}    ${RS_INLINE}
    fn lg_len(&self) -> isize { self.tr.lg.len() as isize }${recovery ? `\n    ${RS_INLINE}\n    fn lg_now(&self) -> isize { self.tr.lg.len() as isize }` : ''}
    fn lg_at(&self, k: isize) -> isize { self.tr.lg[k as usize] }
    fn lg_set(&mut self, k: isize, v: isize) { self.tr.lg[k as usize] = v;${recovery ? ' self.tr.gid += 1; self.tr.lgi[k as usize] = self.tr.gid;' : ''} }
${relexCuts(ir) ? `    fn cut_end(&self) -> bool { cut_off(&self.tr.lx_e) }` : '    fn cut_end(&self) -> bool { false }'}
    fn lg_push(&mut self, v: isize) { ${relexCuts(ir) ? 'if self.cut_end() { self.tr.cut_ask = true; return self.tr.lg.push(v); } ' : ''}self.tr.any = true;${sitesRs() ? ' self.st.adopt = false;' : ''}${recovery ? ' self.tr.gid += 1; self.tr.lgi.truncate(self.tr.lg.len()); self.tr.lgi.push(self.tr.gid);' : ''} self.tr.lg.push(v); }
    fn lg_cut(&mut self, n: isize) { self.tr.lg.truncate(n as usize); }
${ir.elements?.signature ? `    fn lg_sig(&mut self, o: isize) -> isize { let (v, re) = ${guessFn}(self.src, o); let k = self.pos + self.toks[self.pos..].iter().take_while(|t| (t.off as isize) < re).count(); self.saw(k + 1);${STAY_RS ? ' self.tr.sig = true;' : ''} v }\n` : ''}    #[cold] #[inline(never)]
    fn relex_win(&mut self, o: isize) -> (usize, usize) {
${relexCuts(ir) ? '        if self.cut_end() { return (self.toks.len(), 0); }\n' : ''}${recovery ? `        let (dpo${tf ? ', tfo' : ''}) = (self.en_off(self.deep_at)${tf ? ', self.en_off(self.tf)' : ''}); // (token indices: mapped by offset)
` : ''}${rb ? `        let c = self.tr.cc;
        self.cap_close(None);
` : ''}        let q = ${recovery ? 'if self.tr.tot { self.relex_kept() } else { self.win_lex(o) }' : 'self.win_lex(o)'};
${ir.noteEscapes ? '        self.b.lexed();\n' : ''}${recovery ? `        if self.deep_at >= 0 { self.deep_at = self.en_at(dpo); }${tf ? ' if self.tf >= 0 { self.tf = self.en_at(tfo); }' : ''}
` : ''}        self.toks_new();
${rb ? '        self.cap_close(c);\n' : ''}        (q, 0)
    }
    fn win_lex(&mut self, o: isize) -> usize {
        let Some(step) = self.tr.win.as_ref().and_then(|w| w.step) else { return self.kp_lex() };
        let mut w = self.tr.win.take().unwrap();
        if w.mt.is_empty() { w.mt = w.gm.clone(); w.ml = w.gl.clone(); }
${TRAIL_VERIFY ? `        if w.mt.len() != self.toks.to_vec().len() { panic!("the lexer states are not one per token"); }\n` : ''}        self.tr.so.clear();
        let (t, q, e) = step(self.src, &mut w, self.toks.to_vec(), o, &mut self.tr${lexReadsGoal(ir) ? ', self.gw' : ''});${sk ? '\n        self.tr.sl_ok = false;' : ''}
        if e.is_some() { w.step = None; }
        self.tr.win = Some(w);
        if e.is_some() { return self.kp_lex(); }
        self.tr.lx_e = None;
        self.kp_put(t);
        q
    }
    // (toks lexed again in the log's forms; the count of leading tokens that stay)
    fn kp_lex(&mut self) -> usize {
        let mut stk = LexStacks { tr: std::mem::take(&mut self.tr),${gwStk(ir, 'self.gw')} ..LexStacks::default() };
        let mut t = Vec::new();
        let e = ${recovery ? `if stk.tr.tot { ${mend ? 'self.lex_tot(&mut t, &mut stk)' : 'lex_into_t_all(self.src, &mut t, &mut stk)'}; None } else { lex_into_all(self.src, &mut t, &mut stk) }` : 'lex_into_all(self.src, &mut t, &mut stk)'};
        self.tr = stk.tr;
        self.tr.lx_e = e;
        let q = self.toks.iter().zip(&t).take_while(|(a, b)| a == b).count();
        self.kp_put(t);
        q
    }
    fn kp_put(&mut self, t: Vec<Tok>) {
        let u = self.toks.set(t);
        ${recovery ? `// (HELD EXTENTS: a strict parse leaves whole lists. The first, at offset -1, is gs once it is no longer kept)
        let first = self.tr.gs.is_none() && self.tr.kp.first().map_or(true, |x| x.0 == 0);
        if X && !self.tr.tot { self.tr.kp.push((if first { -1 } else { 0 }, Vec::new(), u, self.tr.kg)); self.kp_trim(); } else if self.tr.gs.is_none() { self.tr.gs = Some(u); }
        self.tr.kg = self.en_gen();` : 'if self.tr.gs.is_none() { self.tr.gs = Some(u); }'}
    }
${recovery ? `    // The kept lists of a total parse (trail.algo.ts relexKept); kl: the log the live list was lexed in.
    fn rx_none(&self, o: isize) -> bool { self.tr.tot && ${rustTarget.shared.scanner(ir.slash!.regex)}(self.src, o) < 0 }
    fn kp_count(&self) -> isize { self.tr.kp.len() as isize }
    fn kp_off(&self, e: isize) -> isize { self.tr.kp[e as usize].0 }
    fn kp_sum(&self) -> isize { self.tr.kp.iter().map(|x| x.2.len() as isize).sum() }
    fn kp_len(&self, e: isize) -> isize { if e < 0 { self.tr.kl.len() as isize } else { self.tr.kp[e as usize].1.len() as isize } }
    fn kp_at(&self, e: isize, k: isize) -> isize { if e < 0 { self.tr.kl[k as usize] } else { self.tr.kp[e as usize].1[k as usize] } }
    fn kp_keep(&mut self, o: isize, i: usize) { self.tr.kp.push((o, std::mem::take(&mut self.tr.kl), self.toks[i..].to_vec(), self.tr.kg)); }
    fn kp_take(&mut self, e: isize, c: usize) { let (_, _, t, _) = self.tr.kp.remove(e as usize); self.toks.edit(|v| { v.truncate(c); v.extend(t); });${sk ? ' self.tr.sl_ok = false;' : ''} }
    fn kp_same(&self, i: usize) -> usize { i + self.tr.kp[self.tr.kp.len() - 1].2.iter().zip(&self.toks[i..]).take_while(|(a, b)| a == b).count() }
    fn kp_now(&mut self) { self.tr.kl = self.tr.lg.clone(); self.tr.kg = self.en_gen(); }
    fn kp_cut(&mut self) { let x = self.tr.kp.remove(0); if x.0 < 0 { self.tr.gs = Some(x.2); } }
    fn kp_end(&mut self) { if self.tr.kp.first().map_or(false, |x| x.0 < 0) { self.kp_cut(); } self.tr.kp = Vec::new(); self.tr.kl.clear(); self.tr.kg = 0; }
${TRAIL_VERIFY ? `    fn kp_check(&mut self) {
        let mut stk = LexStacks { tr: std::mem::take(&mut self.tr),${gwStk(ir, 'self.gw')} ..LexStacks::default() };
        let mut t = Vec::new();
        ${mend ? 'self.lex_tot(&mut t, &mut stk)' : 'lex_into_t_all(self.src, &mut t, &mut stk)'};
        self.tr = stk.tr;${sk ? ' self.tr.sl_ok = false;' : ''}
        if t[..] != self.toks[..] { panic!("a kept token list is not what the text lexes to"); }
    }
` : ''}` : ''}    fn toks_new(&mut self) {${rsToksNew(ir, 'self')}${sk ? ' self.tr.sl_lo = 0; self.tr.sl_hi = 0; self.tr.sl_ran = 0;' : ''} }
    fn lg_conflict(&mut self, o: isize) {
        if self.deep_at < 0 { self.deep_at = ${rb ? 'self.rb_at(o)' : 'self.toks.partition_point(|t| (t.off as isize) < o) as isize'}; self.bud -= ${DEPTH_STICKY}; self.tr.conf = 1; }
    }
${rsNeed('sl_end') ? `    // (sl!'s one test: won or ended)
    #[cold] #[inline(never)]
    fn sl_end(&mut self, c: bool, b: bool, best: usize, t: isize) -> bool { if c { return self.won_of(b, best, t); } self.undo(t); false }
` : ''}${TRAIL_VERIFY ? `    // A lexer error the run ends with is the text's in the log's forms (none: a run over the first tokens of a text may know better, strict_of_doc).${relexCuts(ir) ? ` Where the lexing was cut there is none to compare: the
    // tokens are the text's first, in the lexer's own reading (a demand made over them re-lexed nothing).` : ''}
    fn lx_check(&mut self) {
${relexCuts(ir) ? '        let cut = self.cut_end();\n        if cut { self.tr.lg.clear(); }\n' : ''}        let mut stk = LexStacks { tr: std::mem::take(&mut self.tr),${gwStk(ir, 'self.gw')} ..LexStacks::default() };
        let mut t = Vec::new();
        let e = lex_into_all(self.src, &mut t, &mut stk);
        self.tr = stk.tr;${sk ? ' self.tr.sl_ok = false;' : ''}
${relexCuts(ir) ? '        if cut { if !t.starts_with(&self.toks) { panic!("a kept lexer error: the tokens of a text cut there are not the first of the text"); } return; }\n' : ''}        let of = |e: &Option<LexErr>| e.as_ref().map(|e| (e.kind, e.off, e.end));
        if of(&e) != of(&self.tr.lx_e) { panic!("a kept lexer error is not the one its text gives"); }
    }
` : ''}    fn lex_end(&mut self) -> bool {
        self.settle(0, 0);
${relexCuts(ir) ? '        if self.cut_end() { self.tr.cut_open = self.tr.cut_ask || self.pos.max(self.look_end()) >= self.toks.len(); }\n' : ''}${recovery ? '        self.kp_end();\n' : ''}${TRAIL_VERIFY ? '        if !self.tr.tot && self.tr.lx_e.is_some() { self.lx_check(); }\n' : ''}        self.tr.lg.clear();
        // (a demand's lex may have more tokens than the text's first: the parse went on, with leaves that name others)
        let full = too_many(&self.toks);
        if full.is_some() { self.tr.lx_e = full; }
        self.tr.lx_e.is_none()
    }
${TRAIL_VERIFY ? '    fn lg_moved(&mut self, o: isize) { panic!("a re-lexed slash changed a token before it, at offset {}", o); }\n' : ''}${emitTrailFamily(rustLowering, hasFailMemo(ir), (f) => !LEXER_TRAIL(f) && (f === 'lgBack' ? rsNeed(snake(f)) : recovery || !['wonOf', 'won', 'ended'].includes(f) || rsNeed(snake(f))), true, TRAIL_VERIFY, recovery, ir.elements?.signature != null).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
`;
}
// A mark as its four cells, and the parse put back to them (rebind.algo.ts; the recovery interpreter's marks).
const markCellsRs = (): string => `    fn rb_mark(&mut self) -> (isize, isize, isize, isize) { let m = self.${rsLib('mark')}(); (m.pos as isize, m.sb as isize, m.ck.0 as isize, m.ck.1 as isize) }
    fn rb_reset(&mut self, p: isize, s: isize, c: isize, e: isize) { self.reset(Mark { pos: p as usize, sb: s as usize, ck: (c as usize, e as usize) }); }
`;
function rebindRuntimeRs(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, recovery: boolean): string {
  if (!hasRebind(ir)) return '';
  const sites = [...(RB_SITES.get(ids) ?? new Map<string, number>()).keys()].map((k) => JSON.parse(k) as string[]);
  const n = sites.length;
  return `
${markCellsRs()}    fn rb_pos(&mut self) -> isize { self.pos as isize }
    fn rb_tok_lid(&mut self, i: isize) -> isize { self.toks[i as usize].lid as isize }${ir.slash ? `
${ir.slash ? '    fn rb_off(&mut self, i: isize) -> isize { self.tk_off(i as usize) }' : '    fn rb_off(&mut self, i: isize) -> isize { if (i as usize) < self.toks.len() { self.toks[i as usize].off as isize } else { 2147483647 } }'}
    fn rb_at(&mut self, o: isize) -> isize { self.toks.partition_point(|t| (t.off as isize) < o) as isize }` : ''}
${ir.slash ? `    fn rb_capped(&mut self, led: isize, i: isize, d: isize) -> bool { let c = self.cap_open(i); let ok = self.rb_step(led, 1, d); self.cap_close(c); ok }
    fn cap_open(&mut self, i: isize) -> Option<isize> { let o = self.rb_off(i); let mut t = self.toks.edit(|v| v.split_off(i as usize)); t.append(&mut self.tr.cf); self.tr.cf = t; self.tr.cc.replace(o) }
    fn cap_close(&mut self, c: Option<isize>) { self.tr.cc = c; let cf = &mut self.tr.cf; self.toks.edit(|v| v.append(cf)); if let Some(c) = c { let k = self.rb_at(c) as usize; self.tr.cf = self.toks.edit(|v| v.split_off(k)); } }` : `    fn rb_capped(&mut self, led: isize, i: isize, d: isize) -> bool { let mut tail = self.toks.edit(|v| v.split_off(i as usize)); let ok = self.rb_step(led, 1, d); self.toks.edit(|v| v.append(&mut tail)); ok }`}
    fn rbm_get(&mut self, led: isize, i: isize, f: isize) -> isize { let at = ((i * ${n} + led) * 5 + f) as usize; if at < self.rbm.len() { self.rbm[at] as isize } else { 0 } }
    fn rbm_put(&mut self, led: isize, i: isize, f: isize, v: isize) {
        let at = ((i * ${n} + led) * 5 + f) as usize;
        if at >= self.rbm.len() { self.rbm.resize((at + 1).max(self.rbm.len() * 2).max(${n * 5 * 64}), 0); }
        self.rbm[at] = v as i32;
    }
    fn rbm_clear(&mut self) { self.rbm.fill(0); }
    fn rb_ctx(&mut self) -> isize { ${inKey(ir, 'rebind', 'word') ? `self.${rsLib('ctx')} as isize` : '0'} }
    fn rb_step(&mut self, led: isize, k: isize, _d: isize) -> bool {
        match led * 4 + k {
${sites.flatMap((st, i) => st.map((c, k) => `            ${i * 4 + k} => ${c},`)).join('\n')}
            _ => false,
        }
    }
${shared.rebindFamily(ir, 'methods', undefined, recovery).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}`;
}
// ── The typed build's Pratt rules ──
// A Pratt rule's NUD and loop hand over a VALUE, in two registers: (its word, its flags). Flags: bit 0, it matched; bit
// 1 + k, its synthesized attribute k (a bool: beginRsShape); from bit 16, the arm that built it. The loop holds its left
// operand the same way (lw, lf), started at token lpos. An arm with a direct plan (src/shape/direct-plan.ts) is built from
// locals; any other finds its left in a slot, put there for its run (put_v), and its own value comes back from its finish
// (fin_v). X_bp is X_v for the callers whose plans read slots: it leaves the value in one.
const synBitRs = (k: number): number => 2 << k;
/** The direct plan arm id (group: and those that begin alike) is built from, or null: it keeps its slots (also where a step's literal is a composite the parser joins). */
function directRs(id: number, ids: LexIdPlan, group = false): DirectPlan | null {
  const d = SHAPE_RS!.plan.direct.get(id);
  const joined = (cs: Capture[]): boolean => cs.some((c) => (c.c === 'one' ? c.items.some((x) => x.step.t === 'lit' && gtCompLit(ids, x.step)) : c.c === 'alt' ? c.branches.some((b) => joined(b.body)) : c.c !== 'test' && joined(c.body)));
  return d === undefined || (d.arms.length > 1) !== group || SHAPE_RS!.wide || joined(d.caps) ? null : d;
}
/** Whether rd rule r hands over a value (X_v) as a Pratt rule does: one of its arms is built from captures, and it never matches nothing (a value's span is its tokens'). */
const valuedRs = (r: RdRule, ids: LexIdPlan): boolean => SHAPE_RS !== null && r.twinOf === undefined && !SHAPE_RS.plan.emptyRules.has(r.name) && r.alts.some((_, i) => [false, true].some((group) => directRs(SHAPE_RS!.plan.armId(r.name, `alt${i}`), ids, group) !== null));
/** A capture's parts as Rust expressions. */
type HeldRs = { v?: string; f?: string; o?: string; e?: string; t?: string };
type DirectSiteRs = {
  ir: ParserIR; ids: LexIdPlan; steps: StepLowering;
  /** The captures the site holds already (a led's left operand). */
  held: Map<number, HeldRs>;
  /** The leading steps the site has tested; the first token when it is in `t` (known: and tested). */
  skip: number; first: 't' | 'known' | null;
  fail: string;
  /** What the site puts back when `fail` runs: everything, the position (then nothing built is left there), nothing. */
  undone: 'all' | 'pos' | 'none';
  /** What the site does with the value (its start, and its end unless it is the last token's) and its flags: control does not come back from it, unless the arm has no steps. */
  end: (value: (off: string, end?: string) => string, flags: string) => string;
};
const lsLenRs = (): string => `self.${rsLib('ls_len')}()`;
// Back to where an attempt began: the position, the builder (ck: its checkpoint), the list stack (ls: its length).
const undoRs3 = (pos: string, ck: string | null, ls: string | null): string => (ls !== null ? `self.${rsLib('undo_l')}((${pos}, ${ck ?? 'self.b.checkpoint()'}, ${ls}));` : ck !== null ? `self.${rsLib('undo_b')}((${pos}, ${ck}));` : `self.back(${pos});`);
/** Arm `id` built from its captures: the statements that run its steps (`fail` where one does not match), then the site's
 * `end` over its value and flags. `list`: it keeps words on the list stack: the site declares `ls`, the length before them, and cuts back to it
 * where the arm fails (the value cuts back itself). */
function directSiteRs(d: DirectPlan, id: number, o: DirectSiteRs): { list: boolean; code: string } {
  SHAPE_RS!.directArms.add(id);
  const held = new Map(o.held), key = (x: Source): string => `${x.f}${x.at}`;
  const lists = [...d.lists.values()], ends = [...d.ends.values()];
  const reads = new Set([...ends.flatMap((e) => [...e.from, ...e.syn.flatMap((a) => ('fn' in a ? a.from : 'at' in a ? [{ f: 'syn', at: a.at, k: a.k } as Source] : []))]), ...lists.flatMap((l) => [...(l.elem?.from ?? []), ...l.words])].map(key));
  // first: the token the next capture begins with is held in `tk` (t: the site's; u: a branch's guard bound it, so t stays the arm's first).
  let first = o.first, tk = 't', last = '', labels = 0;
  // What the attempt around puts back when it fails: a branch chosen by its first token that fails with something taken undoes it itself where that is less.
  let undone: 'all' | 'pos' | 'none' = o.undone;
  const within = <T>(f: { clean: boolean; leaves: boolean }, x: () => T): T => { const was = undone; undone = f.clean ? 'none' : f.leaves ? 'pos' : 'all'; const r = x(); undone = was; return r; };
  const pratt = (name: string): RuleIR | undefined => o.ir.rules.find((x) => x.name === name);
  // A rule's value and flags (0: it did not match).
  const call = (s: Item['step']): string => {
    if (s.t === 'tok') return `(if ${walkExpr({ ...s, tag: undefined, mark: undefined }, o.steps)} { self.${rsLib('take_v')}() } else { (0, 0) })`;
    if (s.t === 'lit') throw new Error('rust: a literal has no value');
    const r = pratt(s.name);
    if (r?.kind === 'pratt') return lvRs(s.lv, `self.${s.name}_v(${s.t === 'ruleBp' ? s.bp : prattTakesBp(r, o.ir) ? '0' : ''})`);
    if (r?.kind === 'rd' && valuedRs(r, o.ids)) return lvRs(s.lv, `self.${s.name}_v()`);
    return `(if ${s.lv ? levelRs('self', `self.parse_${s.name}()`) : `self.parse_${s.name}()`} { self.${rsLib('take_v')}() } else { (0, 0) })`;
  };
  const is = (t: string, s: Item['step']): string => (s.t === 'lit' ? `${t}.lid == ${lidOf(o.ids, s.value)}` : `${t}.kid == ${kidOf(o.ids, (s as { name: string }).name)}`);
  // The first of the rules that matches, as (value, flags, tag); none: `none`.
  const tried = (xs: Item[], none: string): string => xs.reduceRight((rest, x) => {
    const own = `{ let (w, f) = ${call(x.step)}; if f != 0 { (w, f, ${x.tag}isize) } else { ${rest} } }`;
    return x.ahead === null ? own : `if self.${rsLib('ahead')}(${x.ahead}, true) ${own} else { ${rest} }`;
  }, none);
  const part = (at: number, k: keyof HeldRs): string => held.get(at)?.[k] ?? (() => { throw new Error(`rust: arm ${id}: capture ${at} has no ${k}`); })();
  const arg = (x: Source): string => {
    switch (x.f) {
      case 'val': return part(x.at, 'v'); case 'off': return part(x.at, 'o'); case 'end': return part(x.at, 'e'); case 'tag': return part(x.at, 't');
      case 'syn': return `syn_word(${part(x.at, 'f')}, ${synBitRs(x.k)})`; case 'arm': return `(T_STRI | SH_ARM_NAME[(${part(x.at, 'f')} >> 16) as usize] as u64)`;
      case 'iend': return 'self.toks[self.pos - 1].end';
      default: return `${x.f}${x.at}`;   // (a list's: its locals)
    }
  };
  // A call of the shape builder's method (an argument that reads the parser is bound before the closure: edition 2015 captures `self` whole).
  const plan = (name: string, args: string[], after = ''): string => {
    const own = args.filter((x) => x.includes('self.'));
    const c = `a.${name}(${args.map((x) => (x.includes('self.') ? `x${own.indexOf(x)}` : x)).join(', ')})`;
    const w = `self.b.with(move |a| ${after === '' ? c : `{ let w = ${c}; ${after} w }`})`;
    return own.length ? `{ ${own.map((x, k) => `let x${k} = ${x}; `).join('')}${w} }` : w;
  };
  // Whether a branch's guard on the token it was taken on is all its first capture asks.
  const onlyFirst = (cs: Capture[], g: NonNullable<FirstSig>): boolean => { const x = cs[0]; return x?.c === 'one' && leafItems(x.items) && [...g.lits, ...g.toks].length > 0 && [...g.lits].every((l) => x.items.some((i) => i.step.t === 'lit' && i.step.value === l)) && [...g.toks].every((k) => x.items.some((i) => i.step.t === 'tok' && i.step.name === k)); };
  const leafFirst = (cs: Capture[]): boolean => cs[0]?.c === 'one' && leafItems(cs[0].items);
  // Steps that leave nothing a plan reads, as one condition: tests and at most one token (or a choice of such).
  const quiet = (cs: Capture[]): string | null => {
    if (cs.some((c) => (c.c === 'one' ? !leafItems(c.items) || c.items.length > 1 || (['off', 'end', 'tag'] as const).some((f) => reads.has(`${f}${c.n}`)) : c.c !== 'test')) || cs.filter((c) => c.c === 'one').length > 1) return null;
    return cs.map((c) => (c.c === 'one' ? eat(c.items[0]!.step) : test(c as Capture & { c: 'test' }))).join(' && ') || 'true';
  };
  const test = (c: Capture & { c: 'test' }): string => walkExpr({ ...c.step, rec: undefined, tag: undefined } as Step, o.steps);
  const eat = (s: Item['step']): string => (s.t === 'lit' ? `self.${rsLib('match_lit_r')}(${lidOf(o.ids, s.value)})` : `self.${rsLib('match_tok_r')}(${kidOf(o.ids, (s as { name: string }).name)})`);
  const take = (s: Item['step']): string => (s.t === 'lit' ? `self.${rsLib('take_lit')}(${lidOf(o.ids, s.value)})` : `self.${rsLib('take_tok')}(${kidOf(o.ids, (s as { name: string }).name)})`);
  // Whether a list leaves words on the list stack (one no plan reads leaves none).
  const kept = (c: Capture): boolean => c.c === 'list' && d.lists.has(c.n);
  // decl null: the captures are locals of the statements around; else they are declared there, absent, and set here.
  // `close`: what the steps around put back before the arm's end.
  const run = (cs: Capture[], fail: string, decl: string[] | null, close = ''): string => [...cs.map((c): string => {
    // What an attempt that fails puts back: nothing where it fails clean (own: its captures are locals of the attempt).
    const marks = (k: number, f: { clean: boolean; leaves: boolean }, body: Capture[], own = false): [string, string] => {
      if (f.clean) return ['', ''];
      const all = inside(body), ls = all.some(kept);
      const [at, undo] = ls ? ['at_l', 'undo_l'] : f.leaves ? [null, null] : ['at_b', 'undo_b'];
      return [`let m${k} = ${at === null ? 'self.pos' : `self.${rsLib(at)}()`}; `,
        `${undo === null ? `self.back(m${k});` : `self.${rsLib(undo)}(m${k});`}${own ? '' : all.map((x) => (x.c === 'one' && reads.has(`tag${x.n}`) ? ` t${x.n} = -1;` : x.c === 'list' ? `${reads.has(`hi${x.n}`) ? ` lo${x.n} = 0; hi${x.n} = 0;` : ''}${reads.has(`lend${x.n}`) ? ` lend${x.n} = 0;` : ''}` : '')).join('')} `];
    };
    const nested = decl ?? decls;
    switch (c.c) {
      case 'test': return `if !(${test(c)}) { ${fail} }`;
      case 'ctx': {
        const k = `cx${labels++}`;
        return `let ${k} = self.${rsLib('ctx')}; self.ctx = ${ctxWord(c.keep, c.set, k)}; ${run(c.body, `self.ctx = ${k}; ${fail}`, decl, `self.ctx = ${k}; ${close}`)}${over([c]) ? '' : ` self.ctx = ${k};`}`;
      }
      case 'mk': {
        const k = `mk${labels++}`;
        return `let ${k} = self.mk; ${run(c.body, `self.mk = ${k}; ${fail}`, decl, `self.mk = ${k}; ${close}`)}${over([c]) ? '' : ` self.mk = ${k};`}`;
      }
      case 'one': {
        const n = c.n, h: HeldRs = {}, wants = (f: Source['f']): boolean => reads.has(`${f}${n}`), was = first;
        const put = (f: string, x: string, ty: string, init: string): string => { if (decl === null) return ` let ${f}${n} = ${x};`; decl.push(`${f}${n} = ${init}${ty}`); return ` ${f}${n} = ${x};`; };
        held.set(n, h);
        first = null;
        if (leafItems(c.items)) {
          const isOne = (t: string): string => c.items.map((x) => is(t, x.step)).join(' || ');
          const tagOf = (t: string): string => (c.items.every((x) => x.tag === c.items[0]!.tag) ? `${c.items[0]!.tag}isize` : c.items.reduceRight((rest, x, i) => (i === c.items.length - 1 ? `${x.tag}isize` : `if ${is(t, x.step)} { ${x.tag} } else { ${rest} }`), ''));
          const only = c.items.length === 1 ? c.items[0]!.step : null, unread = !wants('off') && !wants('end') && !wants('tag');
          if (decl === null) {
            const c0 = `c${n}`, tag = wants('tag') ? ` let t${n} = ${tagOf(c0)};` : '';
            last = `${c0}.end`;
            Object.assign(h, { o: `${c0}.off`, e: `${c0}.end`, t: `t${n}` });
            if (was === 'known') return `let ${c0} = ${tk}; self.pos += 1;${tag}`;
            if (was === 't') return `let ${c0} = ${tk}; if !(${isOne(c0)}) { ${fail} } self.pos += 1;${tag}`;
            if (only !== null && unread) { last = ''; return `if !${eat(only)} { ${fail} }`; }
            if (only !== null) return `let ${c0} = match ${take(only)} { Some(t) => t, _ => { ${fail} } };${tag}`;
            return `let ${c0} = self.peek(); if !(${isOne(c0)}) { ${fail} } self.pos += 1;${tag}`;
          }
          last = '';
          Object.assign(h, { o: `o${n}`, e: `e${n}`, t: `t${n}` });
          const v = was !== null ? tk : 't', set = `${wants('off') ? put('o', `${v}.off`, 'u32', '0') : ''}${wants('end') ? put('e', `${v}.end`, 'u32', '0') : ''}${wants('tag') ? put('t', tagOf(v), 'isize', '-1') : ''}`;
          return was !== null ? `${was === 't' ? `if !(${isOne(v)}) { ${fail} }` : ''}${set} self.pos += 1;` : only !== null && unread ? `if !${eat(only)} { ${fail} }` : only !== null ? `match ${take(only)} { Some(t) => {${set} } _ => { ${fail} } }`
            : `{ let t = self.peek(); if !(${isOne('t')}) { ${fail} }${set} } self.pos += 1;`;
        }
        last = '';
        Object.assign(h, { v: `v${n}`, f: `f${n}`, t: `t${n}`, o: `o${n}`, e: `e${n}` });
        const one = c.items.length === 1 && c.items[0]!.ahead === null, flags = wants('syn') || wants('arm');
        const at = wants('off') ? `let q${n} = self.pos; ` : '', off = wants('off') ? put('o', `self.toks[q${n}].off`, 'u32', '0') : '', end = wants('end') ? put('e', 'self.toks[self.pos - 1].end', 'u32', '0') : '';
        if (decl === null) return `${at}${one ? `let (${wants('val') ? '' : '_'}v${n}, f${n}) = ${call(c.items[0]!.step)}; if f${n} == 0 { ${fail} }${wants('tag') ? ` let t${n} = ${c.items[0]!.tag}isize;` : ''}`
          : `let (${wants('val') ? '' : '_'}v${n}, ${flags ? '' : '_'}f${n}, ${wants('tag') ? '' : '_'}t${n}) = ${tried(c.items, fail)};`}${off}${end}`;
        const [res, g] = one ? [`let (w, f) = ${call(c.items[0]!.step)}; if f == 0 { ${fail} }`, `${c.items[0]!.tag}`] : [`let (w, ${flags ? '' : '_'}f, ${wants('tag') ? '' : '_'}g) = ${tried(c.items, fail)};`, 'g'];
        const set = `${wants('val') ? put('v', 'w', 'u64', '0') : ''}${flags ? put('f', 'f', 'u64', '0') : ''}${wants('tag') ? put('t', g, 'isize', '-1') : ''}`;
        return `${at}${set.includes('= w;') ? res : res.replace('let (w,', 'let (_w,')}${set}${off}${end}`;
      }
      case 'opt': {
        const k = labels++, [mark, undo] = marks(k, c, c.body);
        first = null;
        const body = within(c, () => run(c.body, c.clean && c.memo === null ? `break 'o${k};` : `break 'o${k} false;`, nested));
        first = null; last = '';
        const m = c.memo === null ? null : memoFrameRs(c.memo, k), ran = `'o${k}: { ${body} true }`;
        const tries = m !== null ? `${mark}${m.start}if ${m.known} || { let ok = ${ran}; ${m.end(true).replace('true', 'ok')} !ok } { ${undo}}` : c.clean ? `'o${k}: { ${body} }` : `${mark}if !${ran} { ${undo}}`;
        return c.guard === null || leafFirst(c.body) ? `{ ${tries} }` : `if self.${rsLib('ahead')}(${c.guard}, true) { ${tries} }`;
      }
      case 'alt': {
        const k = labels++, was = first, split = over([c]), seen = tk, firsts = c.branches.some((b) => b.first !== null), conds = c.predictive || c.total ? null : c.branches.map((b) => quiet(b.body));
        if (conds?.every((x) => x !== null) && c.branches.every((b) => b.clean)) { first = null; last = ''; return `if !(${conds.join(' || ')}) { ${fail} }`; }
        const tries = c.branches.map((b, i) => {
          // (a chosen branch that fails: the attempt around puts back what it took, or it does)
          const alone = b.memo !== null || !c.predictive || !(b.clean || undone === 'all'), out = alone ? `break 'b${k}_${i};` : fail, [mark, undo] = alone ? marks(labels++, b, b.body, split) : ['', ''];
          const m = b.memo === null ? null : memoFrameRs(b.memo, labels++), matched = m === null ? '' : `${m.end(true)} `;
          first = b.first === null ? null : onlyFirst(b.body, b.first) ? 'known' : 't';
          tk = `ft${k}`;
          const saved = decls, own: string[] = [];
          if (split) decls = own;
          const steps = alone ? within(b, () => run(b.body, out, split ? decl : nested, `${matched}${close}`)) : run(b.body, out, split ? decl : nested, close), body = split ? `${declared(own)}${steps}` : `${steps} ${matched}break 'a${k};`;
          decls = saved;
          const t = alone ? `${mark}${m === null ? '' : `${m.start}if !(${m.known}) { `}'b${k}_${i}: { ${body} } ${m === null ? '' : `${m.end(false)} } `}${undo}${c.predictive ? fail : ''}` : body;
          if (b.first !== null) return `if ${[...b.first.lits.map((l) => `ft${k}.lid == ${lidOf(o.ids, l)}`), ...b.first.toks.map((x) => `ft${k}.kid == ${kidOf(o.ids, x)}`)].join(' || ')} { ${t}}`;
          return b.set === null || leafFirst(b.body) ? (mark === '' ? t : `{ ${t}}`) : `if self.${rsLib('ahead')}(${b.set}, true) { ${t}}`;
        });
        first = null; last = '';
        const rest = !c.total ? fail : split ? `${close}${finish(d.ends.get(c.branches)!)}` : '';
        return `${split ? '' : `'a${k}: `}{ ${firsts ? `let ft${k} = ${was !== null ? seen : 'self.peek()'}; ` : ''}${tries.join(' ')} ${rest} }`;
      }
      case 'list': {
        const n = c.n, l = d.lists.get(n), own: string[] = [], inner = inside(c.body).some(kept), sep = c.delim !== null;
        const [mark, undo] = marks(labels++, c, c.body, true), i = labels++;
        const wants = (f: Source['f']): boolean => reads.has(`${f}${n}`);
        const put = (f: string, x: string): string => { if (decl === null) return `let ${f}${n} = ${x}; `; decl.push(`${f}${n} = 0usize`); return `${f}${n} = ${x}; `; };
        if (wants('lend')) nested.push(`lend${n} = 0u32`);
        if (wants('miss')) nested.push(`miss${n} = 0u64`);
        if (wants('loff') && decl !== null) decl.push(`loff${n} = 0u32`);
        first = null;
        const saved = decls;
        decls = own;
        const m = c.memo === null ? null : memoFrameRs(c.memo, i);
        const body = within(c, () => run(c.body, c.clean && m === null ? `break 'l${i};` : `break 'i${i} false;`, null));
        decls = saved;
        first = null; last = '';
        const word = (x: Source): string => (x.f === 'val' || x.f === 'syn' || x.f === 'arm' ? arg(x) : `${arg(x)} as u64`);
        const words = l === undefined ? [] : [...(l.elem ? ['w'] : []), ...l.words.map(word)];
        const elem = l?.elem ? ` let w = ${plan(l.elem.fn.name, l.elem.from.map(arg))};${wants('miss') ? ` if miss${n} == 0 && w & TAGM == T_MISS { miss${n} = w; }` : ''}` : '';
        const push = `${wants('lend') ? ` lend${n} = self.toks[self.pos - 1].end;` : ''}${elem}${inner ? ` self.b.with(move |a| a.ls.truncate(it${i}));` : ''}${l === undefined ? '' : words.length > 1 ? ` self.${rsLib('keep_n')}([${words.join(', ')}]);` : ` self.${rsLib('keep')}(${words[0] ?? '0'});`}`;
        const each = `${inner ? `let it${i} = ${lsLenRs()}; ` : ''}${declared(own)}`;
        const guard = c.guard === null || (leafFirst(c.body) && !sep) ? null : `self.${rsLib('ahead')}(${c.guard}, true)`;
        const ran = `'i${i}: { ${each}${body}${push} true }`;
        const once = m !== null ? `${mark}${m.start}if ${m.known} || { let ok = ${ran}; ${m.end(true).replace('true', 'ok')} !ok } { ${undo}break; }` : c.clean ? `${each}${body}${push}` : `${mark}if !${ran} { ${undo}break; }`;
        const loop = `'l${i}: loop { ${guard !== null && !sep ? `if !${guard} { break; } ` : ''}${once}${sep ? ` if !self.${rsLib('match_sep')}(${lidOf(o.ids, c.delim!)}) { break; }` : ''} }`;
        // (every iteration takes a token)
        const none = c.some ? ` if self.pos == at${i} { ${fail} }` : '';
        return `${c.some ? `let at${i} = self.pos; ` : ''}${wants('loff') ? `${decl === null ? 'let ' : ''}loff${n} = self.off_at(self.pos) as u32; ` : ''}${wants('lo') ? put('lo', lsLenRs()) : ''}${guard !== null && sep ? `if ${guard} { ${loop} }` : loop}${none}${wants('hi') ? ` ${put('hi', lsLenRs()).trimEnd()}` : ''}`;
      }
    }
  }), ...(d.ends.has(cs) ? [`${close}${finish(d.ends.get(cs)!)}`] : [])].join(' ');
  // Whether steps end in the arm's end (each branch of their last alternation in its own).
  const over = (cs: Capture[]): boolean => { const x = cs[cs.length - 1]; return d.ends.has(cs) || (x?.c === 'ctx' || x?.c === 'mk' ? over(x.body) : x?.c === 'alt' && x.branches.some((b) => over(b.body))); };
  // (the absent captures of the arm, declared before its steps)
  let decls: string[] = [];
  const declared = (ds: string[]): string => (ds.length === 0 ? '' : ds.length === 1 ? `let mut ${ds[0]!}; ` : `let (${ds.map((x) => `mut ${x.split(' = ')[0]!}`).join(', ')}) = (${ds.map((x) => x.split(' = ')[1]!).join(', ')}); `);
  const list = d.lists.size > 0;
  const finish = (e: DirectEnd): string => {
    const value = (off: string, end = last === '' ? 'self.toks[self.pos - 1].end' : last): string => plan(e.fn.name, [...e.from.map(arg), off, end], list ? 'a.ls.truncate(ls);' : '');
    const flags = [String(e.syn.reduce((n, a, k) => n | ('c' in a && a.c ? synBitRs(k) : 0), 1 | e.arm << 16)), ...e.syn.flatMap((a, k) => ('at' in a ? [`${part(a.at, 'f')} & ${synBitRs(a.k)}${a.k === k ? '' : ` >> ${a.k} << ${k}`}`]
      : 'fn' in a ? [`(${plan(a.fn.name, a.from.map(arg))} == W_TRUE) as u64 * ${synBitRs(k)}`] : []))];
    return o.end(value, flags.map((x) => (flags.length > 1 && /[&{]/.test(x) ? `(${x})` : x)).join(' | '));
  };
  const caps = o.skip === 0 ? d.caps : d.caps.slice(o.skip), root = d.ends.get(d.caps);
  if (caps !== d.caps && root) d.ends.set(caps, root);
  const top = decls, steps = run(caps, o.fail, null), run0 = `${declared(top)}${steps}`;
  if (caps !== d.caps) d.ends.delete(caps);
  // A token nothing reads is not bound.
  return { list, code: run0.replace(/let (c\w+) = [tu]; (?!if)/g, (m, c0) => (run0.includes(`${c0}.`) ? m : '')) };
}
/** A committed arm built from its captures, its value `return`ed from the rule's value function; failing, what it advanced
 * is undone (undo: and what it built). state: what the frame leaves for the caller. memo: its failure-memo site (memoCondRs), whose
 * frame is around the steps: they run unless the arm is known to fail here, and how they ended is told to the memo. */
function directArmRs(d: DirectPlan, id: number, o: Omit<DirectSiteRs, 'fail' | 'end' | 'undone'>, state: string, undo: boolean, slash = false, memo: number | null = null): string {
  const m = memo === null ? null : memoFrameRs(memo, 'a');
  const x = directSiteRs(d, id, { ...o, fail: "break 'd;", undone: undo ? 'all' : 'pos', end: (value, flags) => `${m === null ? '' : `${m.end(true)} `}${state} return (${value(o.first === null ? 'self.toks[save].off' : 't.off')}, ${flags});` }), fails = x.code.includes("break 'd;"), body = x.code;
  if (m !== null && !fails) throw new Error(`rust: arm ${id} is a memo site and cannot fail`);
  return `{ let save = self.pos;${undo ? ' let ck = self.b.checkpoint();' : ''}${slash ? ' let lm = self.lg_len();' : ''}${x.list ? ` let ls = ${lsLenRs()};` : ''} ${m === null ? '' : m.start}${fails ? `${m === null ? '' : `if !(${m.known}) { `}'d: { ${body} }${m === null ? '' : ` ${m.end(false)} }`}${slash ? ' self.ended(lm);' : ''} ${undoRs3('save', undo ? 'ck' : null, x.list ? 'ls' : null)}` : body} }`;
}
type PrattPartsRs = { F: ReturnType<typeof prattForms>; B: ReturnType<typeof binaryForms>; lf: (f: string) => string; rowAt: (lid: string) => string; won: (c: NudCand) => string; preGated: boolean; L: PrattLowering; fns: string[] };
/** What the typed build prints otherwise than the CST build (prattRule). */
function typedPrattRs(r: PrattRule, ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, { F, B, lf, rowAt, won, preGated, L, fns }: PrattPartsRs): Partial<PrattLowering> {
  const id = (key: string): number => SHAPE_RS!.plan.armId(r.name, key);
  const lv = r.lv?.prefix || r.lv?.binary;
  const operand = (counted: true | undefined, bp: string): string => (counted ? `self.${r.name}_v_lv(${bp})` : `self.${r.name}_v(${bp})`);
  const skipOf = (i: number): number => { const a = r.nudOrder[i]!; return (a.kind === 'seq' ? r.nudSeqGuard[a.index]?.skip : a.kind === 'capped' ? r.nudCappedGuard[a.index]?.skip : 0) ?? 0; };
  const put = (to: string): string => `self.${rsLib('put_v')}(lw, lf, lpos, ${to});`;
  const take = (key: string): string => `(lw, lf) = self.fin_v::<{ ${slotArmRs(id(key))} }>(lsb, lpos);`;
  const site = (o: Partial<DirectSiteRs>): DirectSiteRs => ({ ir, ids, steps: L.steps, held: new Map(), skip: 0, first: null, fail: '', undone: 'none', end: () => '', ...o });
  const left = (to: string): [number, HeldRs] => [0, { v: 'lw', f: 'lf', o: 'self.toks[lpos].off', e: `self.toks[${to} - 1].end` }];
  // The node over the left operand becomes the left (its attributes may read the left's value: before it is replaced).
  const over = (after = '', to?: string): DirectSiteRs['end'] => (value, flags) => `${flags.includes('lw') ? `let nf = ${flags}; lw = ${value('self.toks[lpos].off', to)}; lf = nf;` : `lw = ${value('self.toks[lpos].off', to)}; lf = ${flags};`}${after}`;
  // An operator form (its children held by the loop), or its slots: the left put, the operator's leaf and the right operand after it.
  const operator = (key: string, to: string, end: string, rest: Map<number, HeldRs>, slots: string): string => {
    const d = directRs(id(key), ids);
    if (d === null) return `let lsb = self.scratch.len(); ${put(to)} ${slots} ${take(key)}`;
    return directSiteRs(d, id(key), site({ held: new Map([left(to), ...rest]), end: over('', end) })).code;
  };
  const opLeaf = (end: string, at = 'self.pos'): string => `self.push_leaf(${ttIdOf(ar, '$operator')}, ${at} as u32, t.off, ${end});`;
  return {
    nudTpl: (c, hole, ck, w) => {
      const call = lvRs(r.lv?.nudTpl, `self.match_template${ck ? '_ck' : ''}(${c.site}, Self::parse_${hole}${tplArgRs(SHAPE_RS!.plan.nudTemplates.get(id(`nud${c.i}`)))})`);
      return `        if t.kid == ${kidOf(ids, '$templateHead')} {
            ${c.slash ? 'let lm = self.lg_len(); ' : ''}${w === null ? '' : `let _c = self.${rsLib('ctx')}; self.ctx = ${ctxWord(w.keep, w.set, '_c')}; let _m = ${call}; self.ctx = _c;
            `}if ${w === null ? call : '_m'} && ${beatsRs(c)} { best = Some(${finRs(id(`nud${c.i}`), 'sb, self.off_at(save), save')}); ${won(c)} } else { ${lostRs()} ${endSlRs(c.slash)}}
            self.back(save);
        }`;
    },
    nudCut: (c) => `{ ${c.slash ? 'let lm = self.lg_len(); ' : ''}let pc = self.cut_hit; self.cut_hit = false; let ok = ${c.site === null ? c.cond : `${rsMacro('cfm_cut')}!(self, cut ${c.site}, ${c.cond})`}; let h = self.cut_hit; self.cut_hit = pc;
            if h { if ok { ${c.slash ? `self.${rsLib('won')}(true, best_pos, lm); ` : ''}self.form = ${c.form}; self.tail = ${c.tail};${c.capKept ? '' : ` self.capped = ${c.capped};`} return self.fin_v::<{ ${slotArmRs(id(`nud${c.i}`))} }>(sb, save); } ${droppedRs()}${wentRs(c.went, 'self', 'save')}${endSlRs(c.slash)}self.back(save); ${lostRs()} ${nudFailRs()} }
            ${c.slash ? `let ok = ok && ${beatsRs(c)}; if !ok { self.${rsLib('ended')}(lm); }
            ` : ''}${candRs(c, id(`nud${c.i}`), `${bestMark(c)} bf = ${c.form}; bt = ${c.tail}; bc = ${c.capped};`, false, 'ok', false)} }`,
    prefix: (c, commit) => {
      const key = `nud${c.i}`, d = commit ? directRs(id(key), ids) : null, set = `self.form = ${c.form}; self.tail = ${c.tail}; self.capped = ${c.capped};`;
      const undo = `${endSlRs(c.slash)}self.back(save); ${lostRs()}`;
      const slots = `${opLeaf('t.end', 'save')} self.${rsLib('put_v')}(v1, f1, save + 1, self.pos);`;
      const x = d && directSiteRs(d, id(key), site({ held: new Map([[0, { o: 't.off', e: 't.end' }], [1, { v: 'v1', f: 'f1' }]]), end: (value, flags) => `${set} return (${value('t.off')}, ${flags});` }));
      return `${commit ? '' : '        '}if let Some((pbp, ptgt, pform)) = Self::${r.name}_pre(t.lid${preGated ? `, self.${rsLib('ctx')}` : ''})${preCapRs(r)} {
            ${c.slash ? 'let lm = self.lg_len(); ' : ''}${commit ? 'let save = self.pos; let sb = self.scratch.len(); let ck = self.b.checkpoint();\n            ' : ''}self.pos += 1;
            let (v1, f1) = ${operand(r.lv?.prefix, 'pbp')};
            if f1 != 0 && ptgt && ${lf('self.form')} != 0 { ${commit ? '' : droppedRs()}${undo} self.capped = false; return (0, 0); }
            ${x ? `if f1 != 0 { ${x.code} }
            ${undo}` : commit ? `if f1 != 0 { ${slots} let v = self.fin_v::<{ ${slotArmRs(id(key))} }>(sb, save); ${set} return v; }
            ${undo}` : `if f1 != 0 && ${beatsRs(c)} { ${slots} best = Some(${finRs(id(key), 'sb, self.off_at(save), save')}); ${won(c)} } else { ${lostRs()} ${endSlRs(c.slash)}}
            self.back(save);`}
        }`;
    },
    commitLeaf: (i, s) => {
      const d = directRs(id(`nud${i}`), ids), state = `self.form = ${s.form}; self.tail = ${s.tail};`;
      if (d === null) return `{ let save = self.pos; let sb = self.scratch.len(); self.push_leaf(t.kid as u16, self.pos as u32, t.off, t.end); self.pos += 1; ${state} return self.fin_v::<{ ${slotArmRs(id(`nud${i}`))} }>(sb, save); }`;
      return `{ self.pos += 1; ${directSiteRs(d, id(`nud${i}`), site({ held: new Map([[0, { o: 't.off', e: 't.end' }]]), end: (value, flags) => `${state} return (${value('t.off', 't.end')}, ${flags});` })).code} }`;
    },
    commitSeq: (c) => {
      const d = !c.nullable ? directRs(id(`nud${c.i}`), ids) : null;
      if (d !== null) {
        const arm = directArmRs(d, id(`nud${c.i}`), site({ skip: skipOf(c.i), first: 't' }), `self.form = ${c.form}; self.tail = ${c.tail};${c.capKept ? '' : ` self.capped = ${c.capped};`}`, c.undo, c.slash, c.site);
        if (!c.undo) return arm;
        // A function of its own: its locals would be in the frame of every token this one is entered for, a name above all.
        fns.push(`    #[inline(never)]\n    fn ${r.name}_nud${c.i}(&mut self, t: Tok) -> (u64, u64) {\n        ${arm}\n        (0, 0)\n    }`);
        return `{ let v = self.${r.name}_nud${c.i}(t); if v.1 != 0 { return v; } }`;
      }
      return commitBodyRs(id(`nud${c.i}`), { ...c, cond: memoCondRs(c.site, c.cond) }, c.capKept ? `{ self.form = ${c.form}; self.tail = ${c.tail}; }` : c.form === '0' ? `nud ${c.tail} ${c.capped}` : `{ self.form = ${c.form}; self.tail = ${c.tail}; self.capped = ${c.capped}; }`, false, c.slash, true);
    },
    demand: { ...L.demand, nud: (test, bp) => { const ask = `if self.demand(1) { let lm = self.lg_len() - 1; let n = self.${r.name}_nud(${bp ? 'min_bp' : ''}); if n.1 == 0 { self.undo(lm); } return n; }`; return test === null ? ask : `        if ${test} { ${ask} }`; } },
    led: { ...L.led, notLeftLeaf: (words) => `!self.${rsLib('nll_blocked')}(&[${words.map(J).join(', ')}], lpos)` },
    ledArm: (i, cond, form, closes, exit, clean, capsFromTail, memo) => {
      const key = `led${i}`, d = r.ledRebind[i] == null ? directRs(id(key), ids) : null;
      const done = `${capsFromTail ? ` if self.capped { self.form = ${form}; return (lw, lf); }` : ''} form = ${form};${closes ? ' tail_closed = true;' : ''} continue 'led;`;
      const ck = clean ? '' : ' let ck = self.b.checkpoint();', undo = clean ? '' : ' self.b.restore(ck);', leave = exit ? ' break;' : '';
      if (d === null) return `{
                let led_save = self.pos; let lsb = self.scratch.len();${ck} ${put('led_save')}${memo === null ? '' : `
                ${memoStartRs(memo)}`}
                if ${memo === null ? cond : `ml >= 0 && { let ok = ${cond}; ${memoEndRs(memo, 'led_save as isize', 'ok')} }`} { ${take(key)}${done} }
                self.back(led_save); self.scratch.truncate(lsb);${undo}${leave}
            }`;
      // (a memo site has one end where it matched and one where it failed)
      const ended = (ok: boolean): string => (memo === null ? '' : ` ${memoEndRs(memo, 'led_save as isize', String(ok))};`);
      // the led switch's case tested the led's first literal
      const x = directSiteRs(d, id(key), site({ held: new Map([left('led_save')]), first: 'known', fail: "break 'd;", undone: clean ? 'pos' : 'all', end: over(`${ended(true)}${done}`) })), fails = x.code.includes("break 'd;");
      if (memo !== null && !fails) throw new Error(`portable: the arm ${r.name}.${key} is a memo site and cannot fail`);
      const saved = fails || x.code.includes('led_save') ? ' let led_save = self.pos;' : '';
      const body = x.code;
      return fails ? `{
               ${saved}${ck}${x.list ? ` let ls = ${lsLenRs()};` : ''}
                ${memo === null ? `'d: { ${body} }` : `${memoStartRs(memo)}
                if ml >= 0 { 'd: { ${body} }${ended(false)} }`}
                self.back(led_save);${undo}${x.list ? ' self.b.with(move |a| a.ls.truncate(ls));' : ''}${leave}
            }` : `{${saved}${x.list ? ` let ls = ${lsLenRs()};` : ''} ${body} }`;
    },
    postfixToks: (kids) => `            match t.kid {
${kids.map((k) => `                ${k} => { if !tail_closed { self.pos += 1; ${operator(F.postTok(k).key, '(self.pos - 1)', 't.end', new Map([[1, { o: 't.off', e: 't.end' }]]), 'self.push_leaf(t.kid as u16, self.pos as u32 - 1, t.off, t.end);')} form = ${F.postTok(k).form}; continue; } }`).join('\n')}
                _ => {}
            }`,
    postfixTpl: (hole, site) => `
            if !tail_closed && t.kid == ${kidOf(ids, '$templateHead')} { let lsb = self.scratch.len(); ${put('self.pos')} if ${lvRs(r.lv?.postfixTpl, `self.match_template(${site}, Self::parse_${hole}${tplArgRs(SHAPE_RS!.plan.nudTemplates.get(id(F.tpl.key)))})`)} { ${take(F.tpl.key)} form = ${F.tpl.form}; continue; } self.scratch.truncate(lsb); }`,
    get postfixOp() { return `            if row & ${OP_ROW.bpMask << OP_ROW.postShift} != 0 && ((row >> ${OP_ROW.postShift}) & ${OP_ROW.bpMask}) as i64 > min_bp && !tail_closed${r.postfixSameLine ? ' && !t.nl' : ''} { if row & ${OP_ROW.postTgt} != 0 && ${lf('form')} != 0 { return (0, 0); } self.pos += 1; ${operator('postop', '(self.pos - 1)', 't.end', new Map([[1, { o: 't.off', e: 't.end' }]]), opLeaf('t.end', '(self.pos - 1)'))} tail_closed = true; form = ${F.post}; continue; }`; },
    get binary() { return `            let (${F.lid ? 'op_lid, ' : ''}op_n, op_end, row) = if row & ${OP_ROW.lead} != 0 { let (l, n, e) = self.${rsLib('op_read')}(t); (${F.lid ? 'l, ' : ''}n, e, ${rowAt('l')}) } else { (${F.lid ? 't.lid, ' : ''}1, t.end, row) };
            let lbp = (row & ${OP_ROW.bpMask}) as i64;
            if lbp <= min_bp { break; }
            let rbp = ((row >> ${OP_ROW.rbpShift}) & ${OP_ROW.bpMask}) as i64; let tgt = row & ${OP_ROW.test} != 0; let no_unary = row & ${OP_ROW.noUnary} != 0;
            if ${B.refuse} { return (0, 0); }
            let led_save = self.pos;
            self.pos += op_n;
            let (rw, rf) = ${r.lv?.binary ? `if row & ${OP_ROW.lv} == 0 { ${operand(undefined, 'rbp')} } else { ${operand(true, 'rbp')} }` : operand(undefined, 'rbp')};
            if rf == 0 { self.back(led_save); ${B.once ? `if ${B.once} { self.capped = true; self.form = form; return (lw, lf); } ` : ''}break; }${B.refuseRight ? `
            if ${B.refuseRight} { self.back(led_save); return (0, 0); }` : ''}
            ${operator('bin', 'led_save', 'self.toks[self.pos - 1].end', new Map([[1, { o: 't.off', e: 'op_end' }], [2, { v: 'rw', f: 'rf' }]]), `${opLeaf('op_end', 'led_save')} self.${rsLib('put_v')}(rw, rf, led_save + op_n, self.pos);`)}
            if self.capped { self.form = ${B.form}; return (lw, lf); }
            form = ${B.form};${prattTail(r) === 'none' ? '' : ' tail_closed = true;'}
        }`; },
    bpOpen: (_label, nudBp, bp, tail) => `    /// ${r.name}'s value where a plan reads slots: in one.
    fn ${r.name}_bp(&mut self${bp ? ', min_bp: i64' : ''}) -> bool { let lpos = self.pos; let (lw, lf) = self.${r.name}_v(${bp ? 'min_bp' : ''}); if lf == 0 { return false; } ${put('self.pos')} true }
    fn ${r.name}_v(&mut self${bp ? ', min_bp: i64' : ''}) -> (u64, u64) {${F.dem.length ? '\n        let p0 = self.pos as isize;' : ''}
        let lpos = self.pos;
        let (mut lw, mut lf) = self.${r.name}_nud(${nudBp ? 'min_bp' : ''}); if lf == 0 { return (0, 0); }
        let mut form = self.form;
        if self.capped { return (lw, lf); }${tail === 'none' ? '' : `
        let ${tail === 'reassigned' ? 'mut ' : ''}tail_closed = self.tail;`}
        'led: loop {
            let t = self.peek();`,
    bpClose: `        self.capped = false;
        self.form = form;
        (lw, lf)
    }${lv ? `
    #[inline(never)]
    fn ${r.name}_v_lv(&mut self, min_bp: i64) -> (u64, u64) { if self.enter() { let r_ = self.${r.name}_v(min_bp); self.bud += 1; r_ } else { (0, 0) } }` : ''}`,
    nudEnter: (bp) => `    fn ${r.name}_nud(&mut self${bp ? ', min_bp: i64' : ''}) -> (u64, u64) {
        self.capped = false;
        let t = self.peek();`,
    nudClose: `        // A sub-parse may leave self.capped set: only a capped arm that won makes THIS node capped.
        self.capped = bc;
        self.form = bf;
        self.tail = bt;
        self.pos = best_pos;
        match best { Some(n) => self.b.value_of(n.h), None => (0, 0) }
    }`,
  };
}
function prattRule(r: PrattRule, ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, rec = false): string {
  const rid = ruleIdOf(ar, r.name);
  // (rec: the recording form: the row table's length kept where the builder's checkpoint is, and put back with it; t0 the frame's. Not where an operand is refused: parser-ir.ts cleanRules)
  const bpFn = `${r.name}_${rec ? 's' : ''}bp`, nudFn = `${r.name}_${rec ? 's' : ''}nud`;
  const keepT = rec ? ' let tn = self.st.tn;' : '', undoT = rec ? ' self.st.tn = tn;' : '';
  const keyOf: typeof keyOfRs = rec ? () => null : keyOfRs;   // (a parse that records rows keeps no call: candmemo.algo.ts cfmOn)
  // The operator tables (parser-ir prattOpTables) as `match` functions: LLVM compiles a match
  // on the lid returning constants to a lookup table, no hashing.
  const ops = prattOpTables(r, ids);
  // The operator row (parser-ir prattOpRow): one load per LED iteration, the index masked to the
  // table's power-of-two length (in range by construction: no bounds check).
  const row = prattOpRow(r, ids, ir.slash);
  // (the rule's id keeps two rules apart whose names differ in case only)
  const rowConst = `${r.name.toUpperCase()}_${rid}_ROW`;
  const rowAt = (lid: string) => `Self::${rowConst}[(${lid} as usize) & ${row.size - 1}]`;
  // The postfix and binary nodes' forms (parser-ir prattForms); lf masks the low bits.
  const F = prattForms(r, ir, ids);
  const lf = (f: string) => lowRs(ir, f);
  // The operators a target context reads are a `match` behind the table's test bit; a demand
  // operator's left operand with a twin number goes to the cold demand_<rule> (demandFnsRs; p0 its mark).
  const B = binaryForms(F, {
    is: (flag) => (flag === OP_ROW.test ? 'tgt' : flag === OP_ROW.noUnary ? 'no_unary' : `row & ${flag} != 0`), clear: (mask) => `row & ${mask} == 0`, strict: RS_TOTAL ? '!self.repairs' : null, low: lf, left: 'form', right: 'self.form', eq: '==', ne: '!=',
    test: F.test === 'left' ? `match op_lid { ${F.leftOps.map((o) => `${o.lid} => ${o.ctx ? `(form & ${o.ctx}) != ${o.ctx}` : 'false'}, `).join('')}_ => ${lf('form')} != 0 }`
      : `(${lf('form')} != 0 || (form & ${F.defer}) != 0 && !self.demand_${r.name}(op_lid as isize, form as isize, p0, self.pos as isize))`,
    keep: `(if tgt { match op_lid { ${F.keep.map((o) => `${o.lid} => form & ${o.acc}, `).join('')}_ => 0 } } else { 0 })`,
    dem: `(if tgt && (${F.dem.map((l) => `op_lid == ${l}`).join(' || ')}) { ${F.demForm} } else { 1 })`,
    skip: `((row >> ${OP_ROW.skipShift}) & 2) as u8`,
  });
  // A gated prefix operator (`await`, PrattRule.prefix's `when`) is one only where the context word
  // passes: a guard on its own arm, so no other operator's lookup reads the word.
  const preArms = ops.pre.map((p) => `${p.lid}${p.when ? ` if ctx & ${p.when.mask} == ${p.when.val}` : ''} => Some((${p.rbp}, ${p.tgt}, ${p.form}))`).join(', ');
  const preGated = ops.pre.some((p) => p.when !== undefined);
  // `won` records the node just finished as the best so far and moves `ck` past it; `lost` drops
  // what the arm built. A sequence arm's frame is the `cand!` macro (candRs).
  const state = (c: NudCand) => `${bestMark(c)} bf = ${c.form}; bt = ${c.tail}; bc = ${c.capped};`;
  const won = (c: NudCand) => `best_pos = self.pos;${state(c)}${rec ? ` self.st.${rsLib('rows_down')}(t0, tn);` : ''}${c.last ? '' : ` ck = self.b.checkpoint();${rec ? ' tn = self.st.tn;' : ''}`}`;
  // Slash forms (trail.algo.ts), as the Go target's: a rule that reaches a read hooks its NUD arms that may read one, the
  // candidates and the committed ones, so a NUD that fails leaves the log as it was.
  const lost = `${lostRs()}${undoT}`;
  // The bp frame's left operand is `left`, the node returned by the NUD or the last led, pushed by each arm that
  // takes it (the typed build holds its value instead: typedPrattRs).
  const finK = (key: string) => `left = ${finRs(aid(r.name, key, rid), `sb, self.off_at(left.${rsLib('span_tok') && 'tok_start'} as usize), left.tok_start as usize`)};`;
  const L: PrattLowering = {
    steps: rsSteps(ids, 'self', false, false, rec),   // no body guards in Pratt arms (see rsSteps)
    bare: rsSteps(ids, 'self', false, false),
    ifAll: ifRs,
    kidIs: (k) => `t.kid == ${k}`,
    lidIs: (l) => `t.lid == ${l}`,
    capBelow: (bp) => `min_bp < ${bp}`,
    nudGuard: (g, keyed) => guardCond(g, 't', keyed),
    capped: 'self.capped',
    best: BEST_RS,
    reachable: (o, c) => `(best_pos <= save + 1 || !self.${rsLib('closes_before')}(${o}, ${c}, best_pos))`,
    leafEnd: 'save + 1',
    nudLeaf: (c) => `{ self.push_leaf(t.kid as u16, self.pos as u32, t.off, t.end); self.pos += 1; best = Some(${finRs(aid(r.name, `nud${c.i}`, rid), 'sb, t.off as usize, save')}); ${won(c)} ${PLACE ? 'self.pos = save;' : 'self.back(save);'} }`,
    tplCooked: `self.tpl_cooked(t.off, ${ir.tpl ? tlen(ir.tpl.open) : 0})`,
    nudTpl: (c, hole, ck, w) => `        if t.kid == ${kidOf(ids, '$templateHead')} {
            ${c.slash ? 'let lm = self.lg_len(); ' : ''}${w === null ? '' : `let _c = self.${rsLib('ctx')}; self.ctx = ${ctxWord(w.keep, w.set, '_c')}; let _m = ${lvRs(r.lv?.nudTpl, `self.match_template${ck ? '_ck' : ''}(${c.site}, Self::parse_${hole})`, keyOf(r.lv?.nudTpl, ck ? 'cooked' : 'template', hole, c.site!))}; self.ctx = _c;
            `}match ${w === null ? lvRs(r.lv?.nudTpl, `self.match_template${ck ? '_ck' : ''}(${c.site}, Self::parse_${hole})`, keyOf(r.lv?.nudTpl, ck ? 'cooked' : 'template', hole, c.site!)) : '_m'} {
                Some(n) if ${beatsRs(c)} => { ${pushRs('n')} best = Some(${finRs(aid(r.name, `nud${c.i}`, rid), `sb, self.off_at(n.${rsLib('span_tok') && 'tok_start'} as usize), n.tok_start as usize`)}); ${won(c)} }
                _ => { ${lost} ${endSlRs(c.slash)}}
            }
            ${wentRs(c.went, 'self', 'save')}self.back(save);
        }`,
    nudSeq: (c) => candRs(c, aid(r.name, `nud${c.i}`, rid), state(c), rec),
    // (first at its key: its list is empty, `sb` its start, as a committed arm's; parser-ir.ts cutsFirst)
    nudCut: (c) => `{ ${c.slash ? 'let lm = self.lg_len(); ' : ''}let pc = self.cut_hit; self.cut_hit = false; let ok = ${c.site === null ? c.cond : `${rsMacro('cfm_cut')}!(self, cut ${c.site}, ${c.cond})`}; let h = self.cut_hit; self.cut_hit = pc;
            if h { if ok { ${c.slash ? `self.${rsLib('won')}(true, best_pos, lm); ` : ''}${rsAcceptRs(aid(r.name, `nud${c.i}`, rid), 'sb, self.off_at(save), save', `self.form = ${c.form}; self.tail = ${c.tail};${c.capKept ? '' : ` self.capped = ${c.capped};`} `)} } ${droppedRs()}${wentRs(c.went, 'self', 'save')}${endSlRs(c.slash)}self.back(save); ${lostRs()}${rec ? ' self.st.tn = t0;' : ''} ${nudFailRs()} }
            ${c.slash ? `let ok = ok && ${beatsRs(c)}; if !ok { self.${rsLib('ended')}(lm); }
            ` : ''}${candRs(c, aid(r.name, `nud${c.i}`, rid), state(c), rec, 'ok', false)} }`,
    prefixForm: 'pform',
    prefix: (c, commit) => {
      const undo = `${wentRs(c.went, 'self', 'save')}${endSlRs(c.slash)}self.back(save); ${lostRs()}`, call = lvBpRs(r.lv?.prefix, bpFn, 'pbp');
      const refuse = `{ ${undo} self.capped = false; return None; }`, fin = () => finRs(aid(r.name, `nud${c.i}`, rid), 'sb, self.off_at(save), save');
      const win = () => `best = Some(${fin()}); ${won(c)}`, lose = `{ ${lost} ${endSlRs(c.slash)}}`, set = `self.form = ${c.form}; self.tail = ${c.tail}; self.capped = ${c.capped}; `;
      return `${commit ? '' : '        '}if let Some((pbp, ptgt, pform)) = Self::${r.name}_pre(t.lid${preGated ? `, self.${rsLib('ctx')}` : ''})${preCapRs(r)} {
            ${c.slash ? 'let lm = self.lg_len(); ' : ''}${commit ? 'let save = self.pos; let sb = self.scratch.len(); let ck = self.b.checkpoint();\n            ' : ''}self.push_leaf(${ttIdOf(ar, '$operator')}, self.pos as u32, t.off, t.end); self.pos += 1;
            match ${call} {
                Some(_) if ptgt && ${lf('self.form')} != 0 => ${refuse}
                Some(operand)${commit ? '' : ` if ${beatsRs(c)}`} => { ${pushRs('operand')} ${commit ? `let n = ${fin()}; ${set}return Some(n);` : win()} }
                ${commit ? `None => { ${undo} }` : `_ => ${lose}`}
            }${commit ? '' : `\n            ${wentRs(c.went, 'self', 'save')}self.back(save);`}
        }`; },
    dispatch: dispatchRsL,
    // A committed arm (parser-ir.ts Commit) leaves what the frame's close would: its node, form,
    // tail and capped flag; failing, no node and the frame's empty state.
    committed: (conds, body, returns) => commitRs(conds, body, nudFailRs, returns),
    commitLeaf: (i, s) => `{ let save = self.pos; let sb = self.scratch.len(); self.push_leaf(t.kid as u16, self.pos as u32, t.off, t.end); self.pos += 1; let n = ${finRs(aid(r.name, `nud${i}`, rid), 'sb, t.off as usize, save')}; self.form = ${s.form}; self.tail = ${s.tail}; return Some(n); }`,
    commitSeq: (c) => commitBodyRs(aid(r.name, `nud${c.i}`, rid), { ...c, cond: memoCondRs(c.site, c.cond) }, c.capKept ? `{ self.form = ${c.form}; self.tail = ${c.tail}; }` : c.form === '0' ? `nud ${c.tail} ${c.capped}` : `{ self.form = ${c.form}; self.tail = ${c.tail}; self.capped = ${c.capped}; }`, rec, c.slash),
    get commitFail() { return nudFailRs(); },
    nudEnd: '    }',
    commitSw: commitSwRs,
    // (in the switches, as the Go target's)
    demand: {
      inSwitch: true,
      nud: (test, bp) => { const ask = `if self.demand(1) { let lm = self.lg_len() - 1; let n = self.${nudFn}(${bp ? 'min_bp' : ''}); if n.is_none() { self.undo(lm); } return n; }`; return test === null ? ask : `        if ${test} { ${ask} }`; },
      led: (kid, inGroup) => `${inGroup ? '' : '            '}if t.kid == ${kid} && self.demand(0) { continue; }`,
    },
    led: {
      tailOpen: '!tail_closed',
      lbpAbove: (lbp) => `${lbp} > min_bp`,
      sameLine: '!t.nl',
      notLeftLeaf: (words) => `!self.${rsLib('nll_blocked')}(&[${words.map(J).join(', ')}], &left)`,
      when: (mask, val) => `self.ctx & ${mask} == ${val}`,
      ifAll: (parts) => (parts.length ? `if ${parts.join(' && ')} ` : ''),
    },
    ledArm: (i, cond, form, closes, exit, clean, capsFromTail, site, went) => {
      const won = `{ ${finK(`led${i}`)}${capsFromTail ? ` if self.capped { self.form = ${form}; return Some(left); }` : ''} form = ${form};${closes ? ' tail_closed = true;' : ''} continue; }`;
      return `{
                let led_save = self.pos; let sb = self.scratch.len();${clean ? '' : ' let ck = self.b.checkpoint();'}${keepT}
                ${pushRs('left')}${site === null ? '' : `
                ${memoStartRs(site)}`}
                if ${site === null ? cond : `ml >= 0 && { let ok = ${cond}; ${memoEndRs(site, 'led_save as isize', 'ok')} }`} ${won}
                ${wentLedRs(went)}self.back(led_save); self.scratch.truncate(sb);${clean ? '' : ` ${restoreRs('self', 'ck')};`}${undoT}${exit ? ' break;' : ''}
            }`; },
    alike: { open: (guarded) => (guarded ? 'let mut sl: isize = -1; ' : `let sl: isize = ${SLASH_RS ? 'self.lg_len()' : '0'}; `), note: `sl = ${SLASH_RS ? 'self.lg_len()' : '0'}; `, retry: 'self.cfm_retry(sl)' },
    rebind: (p) => `${p.open} && self.rb_led(${rbSite(ids, [p.open, p.operand, p.sep, p.rest])}, ${p.sepLid}, 0)`,
    opRow: `            let row = ${rowAt('t.lid')};`,
    // on the row's dense led index (cases 1..k): a jump table whatever the lids
    ledSwitch: (cases) => `            match row >> ${OP_ROW.ledShift} {
${cases.map((c) => `                ${c.idx} => {\n${c.arms.map((a) => `                ${a}`).join('\n')}\n                }`).join('\n')}
                _ => {}
            }`,
    postfixToks: (kids) => `            match t.kid {
${kids.map((k) => `                ${k} => { if !tail_closed { let sb = self.scratch.len(); ${pushRs('left')} self.push_leaf(t.kid as u16, self.pos as u32, t.off, t.end); self.pos += 1; ${finK(F.postTok(k).key)} form = ${F.postTok(k).form}; continue; } }`).join('\n')}
                _ => {}
            }`,
    postfixTpl: (hole, site) => `
            if !tail_closed && t.kid == ${kidOf(ids, '$templateHead')} { if let Some(n) = ${lvRs(r.lv?.postfixTpl, `self.match_template(${site}, Self::parse_${hole})`, keyOf(r.lv?.postfixTpl, 'template', hole, site))} { let sb = self.scratch.len(); ${pushRs('left')} ${pushRs('n')} ${finK(F.tpl.key)} form = ${F.tpl.form}; continue; } }`,
    // a postfix lbp of 0 is no postfix operator (min_bp >= 0)
    postfixOp: `            if row & ${OP_ROW.bpMask << OP_ROW.postShift} != 0 && ((row >> ${OP_ROW.postShift}) & ${OP_ROW.bpMask}) as i64 > min_bp && !tail_closed${r.postfixSameLine ? ' && !t.nl' : ''} { if row & ${OP_ROW.postTgt} != 0 && ${lf('form')} != 0 { return None; } let sb = self.scratch.len(); ${pushRs('left')} self.push_leaf(${ttIdOf(ar, '$operator')}, self.pos as u32, t.off, t.end); self.pos += 1; ${finK('postop')} tail_closed = true; form = ${F.post}; continue; }`,
    noBinary: `            break;
        }`,
    get binary() { return `            let (${F.lid ? 'op_lid, ' : ''}op_n, op_end, row) = if row & ${OP_ROW.lead} != 0 { let (l, n, e) = self.${rsLib('op_read')}(t); (${F.lid ? 'l, ' : ''}n, e, ${rowAt('l')}) } else { (${F.lid ? 't.lid, ' : ''}1, t.end, row) };
            let lbp = (row & ${OP_ROW.bpMask}) as i64;
            if lbp <= min_bp { break; }
            let rbp = ((row >> ${OP_ROW.rbpShift}) & ${OP_ROW.bpMask}) as i64; let tgt = row & ${OP_ROW.test} != 0; let no_unary = row & ${OP_ROW.noUnary} != 0;
            if ${B.refuse} { return None; }
            let led_save = self.pos;${keepT}
            let sb = self.scratch.len(); ${pushRs('left')}
            self.push_leaf(${ttIdOf(ar, '$operator')}, self.pos as u32, t.off, op_end);
            self.pos += op_n;
            let rhs = match ${lvBinRs(r.lv?.binary, bpFn)} { Some(r) => r, None => { self.back(led_save); self.scratch.truncate(sb);${undoT} ${B.once ? `if ${B.once} { self.capped = true; self.form = form; return Some(left); } ` : ''}break; } };
            ${pushRs('rhs')}${B.refuseRight ? `
            if ${B.refuseRight} { ${wentLedRs(!rec)}self.back(led_save); self.scratch.truncate(sb); return None; }` : ''}
            ${finK('bin')}
            if self.capped { self.form = ${B.form}; return Some(left); }
            form = ${B.form};${prattTail(r) === 'none' ? '' : ' tail_closed = true;'}
        }`; },
    entry: (bp) => rec ? `    fn sparse_${r.name}(&mut self) -> ${rsRuleTy()} {
        self.${bpFn}(${bp ? '0' : ''})
    }
` : `    fn parse_${r.name}(&mut self) -> ${rsRuleTy()} {
        self.${bpFn}(${bp ? '0' : ''})
    }
    /// The operator row per lid (parser-ir prattOpRow: binary lbp / rbp / flags, postfix lbp / target, composite lead, led index).
    const ${rowConst}: [u32; ${row.size}] = [${row.rows.join(', ')}];
${preArms ? `    fn ${r.name}_pre(op: u16${preGated ? ', ctx: u8' : ''}) -> Option<(i64, bool, u8)> { match op { ${preArms}, _ => None } }
` : '' /* no prefix operator: no prefix arm calls it */}`,
    // Rust's `loop` takes no label here: a led's `continue` / `break` are the innermost loop's.
    bpOpen: (_label, nudBp, bp, tail) => `    fn ${bpFn}(&mut self${bp ? ', min_bp: i64' : ''}) -> ${rsRuleTy()} {${F.dem.length ? '\n        let p0 = self.pos as isize;' : ''}
        let mut left = self.${nudFn}(${nudBp ? 'min_bp' : ''})?;
        let mut form = self.form;
        if self.capped { return Some(left); }${tail === 'none' ? '' : `
        let ${tail === 'reassigned' ? 'mut ' : ''}tail_closed = self.tail;`}
        loop {
            let t = self.peek();`,
    bpClose: `        self.capped = false;
        self.form = form;
        Some(left)
    }${lvBpFnRs(r, bpFn, rec)}`,
    nudEnter: (bp) => `    fn ${nudFn}(&mut self${bp ? ', min_bp: i64' : ''}) -> ${rsRuleTy()} {
        self.capped = false;
        ${rsPeekOrFail()}`,
    nudOpen: (l) => `        let save = self.pos; let sb = self.scratch.len(); let ${mutRs(l)}ck = self.b.checkpoint();${rec ? ` let ${mutRs(l)}tn = self.st.tn; let t0 = tn;` : ''}
        let mut best: Option<Spanned<B::H>> = None; let mut best_pos = save;${biRs(l)}
        let (mut bf, mut bt, mut bc) = (0u8, false, false);`,
    nudClose: `        // A sub-parse may leave self.capped set: only a capped arm that won makes THIS node capped.
        self.capped = bc;
        self.form = bf;
        self.tail = bt;
        self.pos = best_pos;
        ${rsBestRs()}
    }`,
  };
  // (as descriptors: a getter prints only what is read)
  const fns: string[] = [];
  if (SHAPE_RS) Object.defineProperties(L, Object.getOwnPropertyDescriptors(typedPrattRs(r, ir, ids, ar, { F, B, lf, rowAt, won, preGated, L, fns })));
  return prattShell(r, ir, ids, L) + fns.map((f) => `\n${f}`).join('');
}


function docEditBlockRust(ir: ParserIR, shared: SharedAlgorithms): string {
  const relexFamily = `\n// ---- relex family: generated from src/ir/relex-family.ts (shared by the TS / Go / Rust targets) ----\n${shared.relexFamily(ir)}\n`;
  const initToks = (t: string): string => `scan_meta_toks(${t})`;
  // Whether the arena holds too much garbage to adopt from it again (the edit then parses afresh), and
  // the in-place move of an adopted subtree. The reclaim rule is the Go target's (shouldReclaim, where
  // it is stated): each of the arena's two lists against what the tree holds of it now, one walk.
  const arenaFns = sitesRs() ? `
/// The reclaim rule's counts, kept from edit to edit in the builder that holds the arena (a parse afresh
/// starts a new builder: none kept): the nodes and kid slots of the tree at of - 1 (0: none), and live_after's marks; edit_k: the
/// kids' length before the last edit's parse (edit_room).
/// Builder::live_after writes them: before the probe (Builder::should_reclaim, &self) for the tree an edit finds, which is walked
/// where they are another's or none (after a parse afresh), and for the new tree after an edit that adopted. An edit that leaves the tree
/// as it is, or whose text is rejected, leaves them too. The probe walks only for a builder that wraps this one and passes no live_after on.
#[derive(Default)]
pub struct Live { n: usize, k: usize, of: i32, mark: Vec<u64>, edit_k: usize }
fn should_reclaim_arena(nodes: &[Node], kids: &[i32], live: &Live, root: i32, baseline: usize) -> bool {
    if root < 0 || baseline == 0 { return false; }
    let (n, k) = if live.of == root + 1 { (live.n, live.k) } else {
        // (&self: the walk's stack is its own)
        let mut spill = Vec::new();
        let (n, k) = ArenaRead::new(nodes, kids, &mut spill, &mut []).ar_live(root as isize, 0);
        (n as usize, k as usize)
    };
    let lim = baseline.max(n);
    nodes.len() > ARENA_COMPACT_K * lim || kids.len() > ARENA_COMPACT_K * k
}
// Room in the arena for an edit that keeps it, made before its parse: for what the arena takes until it is compacted
// (room.algo.ts editRoomFor), and one edit beyond (the Go target's editRoom).
fn edit_room_arena(nodes: &mut Vec<Node>, kids: &mut Vec<i32>, live: &mut Live, root: i32, baseline: usize) {
    let (n, k) = (nodes.len(), kids.len());
    // (no counts kept for this tree, in a builder that wraps this one and passes no live_after on: the lists for it)
    let (ln, lk) = if live.of == root + 1 { (live.n, live.k) } else { (n, k) };
    let (mn, mk) = (ARENA_COMPACT_K * baseline.max(ln), ARENA_COMPACT_K * lk);
    if n == baseline { live.edit_k = k; }
    let need = (nodes[root as usize].kid_count as usize).max(k.saturating_sub(live.edit_k));
    let more = |a: usize, la: usize, ma: usize, b: usize, lb: usize, mb: usize| edit_room_for(a as isize, la as isize, ma as isize, b as isize, lb as isize, mb as isize) as usize;
    if nodes.capacity() - n < n >> 5 { nodes.reserve_exact((n >> 5) + more(n, ln, mn, k, lk, mk)); }
    if kids.capacity() - k < need + (k >> 5) { kids.reserve_exact(need + (k >> 5) + more(k, lk, mk, n, ln, mn)); }
    live.edit_k = k;
}
// After an edit that kept the arena made the tree at root from the one at old_root (nb nodes in the list before
// it): the kept counts become root's (the Go target's liveAfter, where the argument is stated). Counts kept for
// another tree, or none (the first edit after a parse afresh), or a new tree that is a node of the old one: root
// is walked. Counts that are root's already stay (old_root = root: asked before the probe; the arena only grows between two
// compactions, and a node's kid list never changes). check: whether they equal the walk's.
fn live_after_arena(nodes: &[Node], kids: &[i32], st: &mut Vec<i32>, live: &mut Live, old_root: i32, root: i32, nb: usize, check: bool) -> bool {
    if root < 0 { return true; }
    let kept = live.of == root + 1;
    if !kept && (old_root < 0 || live.of != old_root + 1 || (root as usize) < nb) {
        let (n, k) = ArenaRead::new(nodes, kids, st, &mut []).ar_live(root as isize, 0);
        live.n = n as usize; live.k = k as usize; live.of = root + 1;
        return true;
    }
    if !kept {
        let words = (nb + 63) >> 6;
        if live.mark.len() < words { live.mark.resize(words, 0); }
        let mut w = ArenaRead::new(nodes, kids, st, &mut live.mark[..words]);
        let (n, k) = w.ar_live(root as isize, nb as isize);
        let (dn, dk) = w.ar_live_old(old_root as isize);
        for x in w.m.iter_mut() { *x = 0; }
        live.n = (live.n as isize + n - dn) as usize; live.k = (live.k as isize + k - dk) as usize; live.of = root + 1;
    }
    !check || ArenaRead::new(nodes, kids, st, &mut []).ar_live(root as isize, 0) == (live.n as isize, live.k as isize)
}
/// An arena read by the reclaim counts (arena-family.ts arLive / arLiveOld), from the probe (&self) and live_after:
/// the stack's first PROBE_ST slots in st (no allocation), the rest in spill above its length sb.
const PROBE_ST: usize = 128;
struct ArenaRead<'a> { nodes: &'a [Node], kids: &'a [i32], st: [i32; PROBE_ST], spill: &'a mut Vec<i32>, sb: usize, m: &'a mut [u64] }
impl<'a> ArenaRead<'a> {
    fn new(nodes: &'a [Node], kids: &'a [i32], spill: &'a mut Vec<i32>, m: &'a mut [u64]) -> Self {
        let sb = spill.len();
        ArenaRead { nodes, kids, st: [0; PROBE_ST], spill, sb, m }
    }
${shared.walkFamily('live').split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
    // (slots go in pairs from 0 and PROBE_ST is even: a pair is never split)
    ${RS_INLINE} fn ar_kid_start(&self, i: isize) -> isize { self.nodes[i as usize].kid_start as isize }
    ${RS_INLINE} fn ar_kid_count(&self, i: isize) -> isize { self.nodes[i as usize].kid_count as isize }
    ${RS_INLINE} fn ar_kid(&self, s: isize) -> isize { self.kids[s as usize] as isize }
    ${RS_INLINE} fn wk_len(&self) -> isize { 0 }
    ${RS_INLINE} fn wk_put2(&mut self, t: isize, x: isize, y: isize) {
        let t = t as usize;
        if t + 2 <= PROBE_ST { self.st[t] = x as i32; self.st[t + 1] = y as i32; } else { self.spill.truncate(self.sb + t - PROBE_ST); self.spill.extend_from_slice(&[x as i32, y as i32]); }
    }
    ${RS_INLINE} fn wk_at(&self, t: isize) -> isize {
        let t = t as usize;
        (if t < PROBE_ST { self.st[t] } else { self.spill[self.sb + t - PROBE_ST] }) as isize
    }
    ${RS_INLINE} fn wk_cut(&mut self, _base: isize) { self.spill.truncate(self.sb); }
    ${RS_INLINE} fn lv_mark(&mut self, i: isize) { self.m[i as usize >> 6] |= 1u64 << (i as usize & 63); }
    ${RS_INLINE} fn lv_marked(&self, i: isize) -> bool { self.m[i as usize >> 6] >> (i as usize & 63) & 1 != 0 }
}
/// A builder's arena moved by arShift (arena-family.ts), its stack the builder's workspace scratch.
struct ArenaWalk<'a> { nodes: &'a mut [Node], kids: &'a mut [i32], st: &'a mut Vec<i32>${VOIDS_RS ? ', voids: bool, bd: isize' : ''} }
impl ArenaWalk<'_> {
${shared.spanFamily('shift', VOIDS_RS).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
    ${RS_INLINE} fn ar_kid(&self, s: isize) -> isize { self.kids[s as usize] as isize }
    ${RS_INLINE} fn ar_kid_set(&mut self, s: isize, x: isize) { self.kids[s as usize] = x as i32; }
    ${RS_INLINE} fn wk_len(&self) -> isize { self.st.len() as isize }
    ${RS_INLINE} fn wk_put2(&mut self, t: isize, x: isize, y: isize) { wk_put2(self.st, t, x, y) }
    ${RS_INLINE} fn wk_at(&self, t: isize) -> isize { self.st[t as usize] as isize }
    ${RS_INLINE} fn wk_cut(&mut self, base: isize) { self.st.truncate(base as usize); }
    ${RS_INLINE} fn ar_shift_node(&mut self, i: isize, tok_delta: isize) -> (isize, isize) {
        let nd = &mut self.nodes[i as usize];
        nd.tok_start = (nd.tok_start as isize + tok_delta) as u32;
        nd.tok_end = (nd.tok_end as isize + tok_delta) as u32;
        (nd.kid_start as isize, nd.kid_count as isize)
    }
${VOIDS_RS ? `    ${RS_INLINE} fn ar_shift_place(&mut self, i: isize) { let nd = &mut self.nodes[i as usize]; nd.kid_start = (nd.kid_start as isize + self.bd) as u32; }
    ${RS_INLINE} fn ar_places(&self) -> bool { self.voids && self.bd != 0 }
` : ''}    ${RS_INLINE} fn ar_shift_leaf(&self, h: isize, tok_delta: isize) -> isize {
        let (ti, tt) = decode_leaf(h as i32);
        encode_leaf((ti as isize + tok_delta) as u32, tt) as isize
    }
}
/// The compaction (src/ir/arena-family.ts) when the reclaim rule fires: a builder's arena, the document's rows
/// before the edit (tb: their ints, th: their nodes), and the forwarding list (made by the pass, dropped after it).
struct Compact<'a> {${VOIDS_RS ? " voids: &'a mut bool," : ''} nodes: &'a mut Vec<Node>, kids: &'a mut Vec<i32>, live: &'a mut Live, tb: &'a [i32], th: &'a mut [i32], fwd: Vec<i32> }
impl Compact<'_> {
${shared.arenaFamily(VOIDS_RS).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
    // Its externs over the builder's arena, the forwarding list and the rows.
    ${RS_INLINE} fn ar_kid_start(&self, i: isize) -> isize { self.nodes[i as usize].kid_start as isize }
    ${RS_INLINE} fn ar_kid_count(&self, i: isize) -> isize { self.nodes[i as usize].kid_count as isize }
    ${RS_INLINE} fn ar_kid(&self, s: isize) -> isize { self.kids[s as usize] as isize }
    ${RS_INLINE} fn ar_kid_set(&mut self, s: isize, x: isize) { self.kids[s as usize] = x as i32; }
${VOIDS_RS ? `    ${RS_INLINE} fn ar_voids_set(&mut self, on: bool) { *self.voids = on; }
` : ''}    ${RS_INLINE} fn ar_kids_down(&mut self, from: isize, to: isize, n: isize) { self.kids.copy_within(from as usize..(from + n) as usize, to as usize); }
    ${RS_INLINE} fn ar_move(&mut self, from: isize, to: isize, ks: isize) { let mut nd = self.nodes[from as usize]; nd.kid_start = ks as u32; self.nodes[to as usize] = nd; }
    // (the arena is now the tree, its root the last node: the rule's counts are the arena's)
    fn ar_cut(&mut self, n: isize, k: isize) {
        self.nodes.truncate(n as usize); self.kids.truncate(k as usize); self.fwd = Vec::new();
        self.live.n = n as usize; self.live.k = k as usize; self.live.of = n as i32;
    }
    fn fwd_open(&mut self, n: isize) { self.fwd = vec![0; n as usize]; }
    ${RS_INLINE} fn fwd_at(&self, i: isize) -> isize { self.fwd[i as usize] as isize }
    ${RS_INLINE} fn fwd_set(&mut self, i: isize, x: isize) { self.fwd[i as usize] = x as i32; }
    ${RS_INLINE} fn row_count(&self) -> isize { self.th.len() as isize }
    ${RS_INLINE} fn row_kind(&self, r: isize) -> isize { (self.tb[r as usize * ${SITE_W} + 5] & 3) as isize }
    ${RS_INLINE} fn row_node(&self, r: isize) -> isize { self.th[r as usize] as isize }
    ${RS_INLINE} fn row_node_set(&mut self, r: isize, x: isize) { self.th[r as usize] = x as i32; }
    fn ar_check(&self, ok: bool, what: isize) { if !ok { panic!("arena compaction: {}", ["", "a kid above its parent", "kid ranges out of order", "a row's node is not in the tree"][what as usize]); } }
}
` : '';
  // validate (CstBuilder::validate_entries): the entry group's rows against the old tree: one row
  // per root child, in order, the rows partitioning the tokens, each row's node, span and tokens its
  // child's, its ext past its tokens (toks: the tokens before the edit).
  // Multi-slot rows (EntryGroup.multi): one entry per site row, kid_count its slots; the entries
  // partition the tokens, take the root's children in order, every child inside its entry's tokens, a
  // first / last child that is a node at its entry's start / span.
  const entryAssertRs = ENTRY_MULTI_RS ? `fn assert_entries_vs_kids(entries: &[EntryMeta], b: &CstBuilder, toks: &[Tok], old_root: i32) {
    let (nodes, kids) = (&b.nodes[..], &b.kids[..]);
    let old = &nodes[old_root as usize];
    let (mut k, kend) = (old.kid_start as usize, (old.kid_start + old.kid_count) as usize);
    for i in 0..entries.len() {
        let e = &entries[i];
        assert!(e.tok_start < e.tok_end && e.ext >= e.tok_end && (i == 0 || entries[i - 1].tok_end == e.tok_start), "tok span entry {}", i);
        let n = e.kid_count as usize;
        assert!(k + n <= kend, "kid count entry {}", i);
        for j in k..k + n {
            let kid = kids[j];
            let (ts, te) = if kid < 0 { let (ti, _) = decode_leaf(kid); (ti, ti + 1) } else { (nodes[kid as usize].tok_start, nodes[kid as usize].tok_end) };
            assert!(ts >= e.tok_start && te <= e.tok_end && (j > k || ts == e.tok_start), "kid {} of entry {}", j - k, i);
        }
        if n > 0 {
            if kids[k] >= 0 { assert_eq!(e.off, b.span_of(kids[k], toks).0, "off entry {}", i); }
            if kids[k + n - 1] >= 0 { assert_eq!(e.end, b.span_of(kids[k + n - 1], toks).1, "end entry {}", i); }
        }
        k += n;
    }
    assert_eq!(k, kend, "entry count vs root kids");
}
` : `fn assert_entries_vs_nodes(entries: &[EntryMeta], b: &CstBuilder, toks: &[Tok], old_root: i32) {
    let (nodes, kids) = (&b.nodes[..], &b.kids[..]);
    let old = &nodes[old_root as usize];
    assert_eq!(entries.len(), old.kid_count as usize, "entry count vs root kids");
    for i in 0..entries.len() {
        let kid = kids[old.kid_start as usize + i];
        assert!(kid >= 0, "entry {} expected rule node kid", i);
        let nd = &nodes[kid as usize];
        let e = &entries[i];
        assert!(e.tok_start < e.tok_end && e.ext >= e.tok_end && (i == 0 || entries[i - 1].tok_end == e.tok_start), "tok span entry {}", i);
        assert_eq!(e.kid_count, 1, "slot entry {}", i);
        assert_eq!(e.tok_start, nd.tok_start, "tok_start entry {}", i);
        assert_eq!(e.tok_end, nd.tok_end, "tok_end entry {}", i);
        assert_eq!((e.off, e.end), b.span_of(kid, toks), "span entry {}", i);
    }
}
`;
  const treeEqFn = `
fn check_tree_eq_arena(text: &str, toks_a: &[Tok], nodes: &[Node], kids: &[i32], root: Option<i32>${G(', gw: u8')}) -> bool {
    let root_ok = root.is_some();
    let s1 = if let Some(r) = root {
        let mut b = String::new();
        write_json_arena(nodes, kids, toks_a, r, &mut b);
        b
    } else { String::new() };
    let fresh = ${G('parse_in(text, gw)', 'parse(text)')}.ok();
    match (root_ok, fresh) {
        (false, None) => true,
        (true, Some((p, fr))) => {
            let mut b2 = String::new();
            write_json(&p, fr, &mut b2);
            s1 == b2
        }
        _ => false,
    }
}
`;
  // (gs: with slash forms, the lexer's list where the parse demanded one, the builder's then being the tree's)
  const docTkRs = ir.slash ? 'self.tr.gs.as_ref().unwrap_or(doc_tk(&self.b, &self.tk))' : 'doc_tk(&self.b, &self.tk)';
  const reparseFn = `    /// The parse of the text over ntoks${sitesRs() ? `, whose first prefix and last suffix tokens the table's text has too` : ''}${ir.slash ? ' (err: the lexer error they stop at)' : ''}; first: in the
    /// builder given. Returns the nodes reused, and (validation) whether the kept counts hold.
    fn reparse(&mut self, ntoks: Vec<Tok>${sitesRs() ? ', prefix: usize, suffix: usize' : ''}${ir.slash ? ', err: Option<LexErr>' : ''}, first: bool) -> (usize, bool) {
        self.torn = true; self.align = None;
${sitesRs() ? `        // A new builder where nothing is adopted: no table, no shift, or a reclaim that does not compact.
        let (new_n, len) = (ntoks.len(), self.text.len());
        let (mut reclaim, mut live_ok) = (false, true);
        if let (true, Some(r)) = (B::SUPPORTS_SHIFT, self.root) { live_ok = self.b.live_after(r, r, 0, self.validate); if self.b.should_reclaim(r, self.baseline) {
            let th: &mut [B::H] = if self.st.ok { &mut self.st.th } else { &mut [] };
            match self.b.compact(r, &self.st.tb, th) { Some(nr) => { self.root = Some(nr); self.baseline = self.b.arena_len(); } None => reclaim = true }
        } }
        let old_root = self.root;
        ${rowToksRs() ? `if let Some(held_tk) = &self.held_tk { ${rowCheckRs('self.b', 'held_tk')} }` : rowCheckRs('self.b')}
        let adopt = B::SUPPORTS_SHIFT && old_root.is_some() && !reclaim && self.st.ok;
` : '        let adopt = false;\n'}        let mut p = Parser::<_, true> { toks: Toks::new(ntoks), pos: 0, max_look: 0, peek_end: 0,${placeInitRs(ir)}${rsPrattInit(ir)}${rsParserInit('&self.text', 'self', 'self.gw')} b: if adopt || first { std::mem::take(&mut self.b) } else { B::default() }, scratch: Vec::new() };${rsNeed('cfm') ? ' p.cfm_open();' : ''}
${ir.slash ? `        if err.is_none() { p.tr.win = Some(Box::new(Win { step: Some(|s, w, t, o, tr${lexReadsGoal(ir) ? ', gw' : ''}| { let (u, q, e); (w.mt, u, w.ml, _, q, _, _, e, _) = window_relex_step(s, std::mem::take(&mut w.mt), t, std::mem::take(&mut w.ml), s, o, o + 1, "/", false${relexCuts(ir) ? ', 0, false' : ''}, Some(tr)${gwRs(ir, 'gw')}); (u, q, e) }), gm: std::mem::take(&mut self.toks), gl: std::mem::take(&mut self.look), mt: Vec::new(), ml: Vec::new() })); }
        p.tr.lx_e = err;${hasSlashSkips(ir) ? ' p.tr.sl_ok = first;   // (the opening lex records its slash tokens; an edit keeps no list)' : ''}
` : ''}${sitesRs() ? `        if let (true, Some(o)) = (adopt, old_root) { p.b.edit_room(o, self.baseline); }
        let mark = p.b.checkpoint();
        std::mem::swap(&mut p.st, &mut self.st);
        if B::SUPPORTS_SHIFT { let (td, bd) = (new_n as isize - p.st.n, len as isize - p.st.ln); p.st.begin(adopt, prefix, new_n - suffix, td, bd, new_n, len); }
        let r = if B::SUPPORTS_SHIFT { p.sparse_${ir.entry}() } else { p.parse_${ir.entry}() };
` : `        let r = p.${rsRootCall(ir)}();
`}${relexCuts(ir) ? `        let e = if p.lex_end() { None } else { p.tr.lx_e.take() };
        self.lex_err = if cut_off(&e) { Default::default() } else { e.map(|e| lex_error(&self.text, e)).into() };
` : ir.slash ? '        self.lex_err = if p.lex_end() { None } else { p.tr.lx_e.take().map(|e| lex_error(&self.text, e)) };\n' : ''}        let root = match r { Some(fr) if ${ir.slash ? relexCuts(ir) ? 'matches!(self.lex_err.get(), Some(None)) && ' : 'self.lex_err.is_none() && ' : ''}p.pos == p.toks.len() && p.deep_at < 0 => Some(fr.root()), _ => None };
        self.live = root.is_some();
${sitesRs() ? `        let mut reused = 0usize;
        if self.live || !B::SUPPORTS_SHIFT {
            if let (true, Some(o), Some(r)) = (adopt, old_root, root) { live_ok &= p.b.live_after(o, r, mark.0, self.validate); }
            self.root = root;
            if B::SUPPORTS_SHIFT { reused = p.st.end(true); }${ir.slash ? '\n            if p.tr.any { p.st.ok = false; p.st.th.clear(); }' : ''}${rowToksRs() ? '\n            self.held_tk = if self.validate { Some(p.toks.to_vec()) } else { None };' : ''}
        } else {
${FLAT_RS ? '' : `            if p.st.held && !p.st.r_end { for i in (0..p.st.iv.len()).step_by(2) {
                let e = p.st.iv[i] as usize;
                if p.st.ob[e * ${SITE_W} + 5] & 3 == 1 { let h = p.b.shift(p.st.oh[e], -p.st.bd, -p.st.td); p.st.oh[e] = h; }
            } }
`}            if p.st.hold() { p.b.restore(mark); } else { self.root = None; }
        }
        std::mem::swap(&mut p.st, &mut self.st);
` : '        self.root = root;\n'}        if !adopt { self.baseline = p.b.arena_len(); }
        self.last_pos = p.pos;
${ir.slash ? '        if let Some(w) = p.tr.win.take() { self.toks = w.gm; self.look = w.gl; }\n' : ''}        self.b = p.b; doc_keep_scratch(&mut self.b, p.scratch);${docBackRs()} doc_keep_tk(&mut self.b, &mut self.tk, p.toks.v);
        self.torn = false;
        ${sitesRs() ? '(reused, live_ok)' : '(0, true)'}
    }
`;
  const holds = shared.relexHolds(ir), takes = shared.relexTakes(ir), stop = holds && ir.slash !== undefined;
  const reArgs = (list: string, prefix: string, suffix: string, err: string, first = false): string => `${list}${sitesRs() ? `, ${prefix}, ${suffix}` : ''}${ir.slash ? `, ${err}` : ''}, ${first}`;
  const drop = `self.root = None;${sitesRs() ? ' self.st.ok = false; self.st.th.clear();' : ''}`;
  const docExtraField = `${sitesRs() ? '\n    st: Sites<B::H>,' : ''}${rowToksRs() ? '\n    // (validation) the tokens of the text the table is of\n    held_tk: Option<Vec<Tok>>,' : ''}`;
  const docExtraInit = `${sitesRs() ? ', st: Sites::new()' : ''}${rowToksRs() ? ', held_tk: None' : ''}`;
  // (a typed AST has no document; the relex family is printed all the same: its limits and its reject are the parse's too, and
  // what nothing reaches is dropped)
  return `${SHAPE_RS ? '' : 'pub struct Edit { pub start: usize, pub end: usize, pub text: String }\n'}/// A document's lexer state after a token, beside the token itself (its list of Toks, index for index), in 32 bits. No field can
/// come round: a text has at most ${LEAF_TOKS} tokens, so at most as many open brackets, and a count that need not be exact stops at
/// its largest value.
#[derive(Clone, Copy, PartialEq, Eq)]
struct AlignMeta(u32);
${{
    brackets: `// flags (3 bits), the open frames (3, at most 7), the open parens (26)
${RS_INLINE} fn am_pd(m: &AlignMeta) -> u32 { m.0 >> 6 }
${RS_INLINE} fn am_td(m: &AlignMeta) -> u32 { m.0 >> 3 & 7 }
${RS_INLINE} fn am_lc(m: &AlignMeta) -> bool { m.0 & 1 != 0 }
${RS_INLINE} fn am_lb(m: &AlignMeta) -> bool { m.0 & 2 != 0 }
${RS_INLINE} fn am_hd(m: &AlignMeta) -> bool { m.0 & 4 != 0 }
${RS_INLINE} fn mk_align(_fd: u32, pd: u32, lc: bool, lb: bool, hd: bool, td: u32) -> AlignMeta {
    AlignMeta(pd << 6 | td << 3 | (hd as u32) << 2 | (lb as u32) << 1 | lc as u32)
}`,
    flow: `// the open flow brackets
${RS_INLINE} fn am_fd(m: &AlignMeta) -> u32 { m.0 }
${RS_INLINE} fn mk_align(fd: u32, _pd: u32, _lc: bool, _lb: bool, _hd: bool, _td: u32) -> AlignMeta { AlignMeta(fd) }`,
    word: `// the low (16 bits) and the high half (15) of a word, whether a frame is open
${RS_INLINE} fn am_fd(m: &AlignMeta) -> u32 { m.0 & 0xffff }
${RS_INLINE} fn am_pd(m: &AlignMeta) -> u32 { m.0 >> 16 & 0x7fff }
${RS_INLINE} fn am_td(m: &AlignMeta) -> u32 { m.0 >> 31 }
${RS_INLINE} fn mk_align(fd: u32, pd: u32, _lc: bool, _lb: bool, _hd: bool, td: u32) -> AlignMeta { AlignMeta(fd | (pd & 0x7fff) << 16 | td.min(1) << 31) }`,
  }[shared.metaLayout(ir)]}
${RS_INLINE} fn shift_tok(t: &Tok, delta: isize) -> Tok {
    Tok { off: t.off.wrapping_add(delta as u32), end: t.end.wrapping_add(delta as u32), ..*t }
}
${SHAPE_RS ? '' : `/// What the last edit re-used and re-lexed (\`Doc::alignment\` returns it).
pub struct Align { pub old_n: usize, pub new_n: usize, pub prefix: usize, pub suffix: usize, pub relexed: usize, pub reused: usize, pub stream_eq: Option<bool>, pub tree_eq: Option<bool> }
`}// A position of s (relex-family.ts editRange): 0 <= p <= len(s), on a character boundary.
fn edit_pos(s: &str, p: isize) -> bool { p >= 0 && s.is_char_boundary(p as usize) }
// relex-family.ts \`splice\`, allocated once (format! grows from empty)
fn str_splice(s: &str, a: usize, b: usize, ins: &str) -> String {
    let mut o = String::with_capacity(s.len() - (b - a) + ins.len());
    o.push_str(&s[..a]); o.push_str(ins); o.push_str(&s[b..]);
    o
}
#[cold] fn edit_reject(start: isize, end: isize, n: isize) {
    panic!("edit: start {}, end {} is not a range of the text (length {})", start, end, n);
}
${relexFamily}
${SHAPE_RS ? '' : `// A document's lexer tokens, kept once: in its builder if it keeps them (Builder::toks), else in the document's tk
fn doc_tk<'a, B: Builder>(b: &'a B, tk: &'a Vec<Tok>) -> &'a Vec<Tok> { b.toks().unwrap_or(tk) }
fn doc_take_tk<B: Builder>(b: &mut B, tk: &mut Vec<Tok>) -> Vec<Tok> { std::mem::take(b.toks_mut().unwrap_or(tk)) }
fn doc_keep_tk<B: Builder>(b: &mut B, tk: &mut Vec<Tok>, t: Vec<Tok>) { *b.toks_mut().unwrap_or(tk) = t; }
// The parse's scratch kept, empty, in the document's builder (its workspace, if it has one): the walks over its tree
// (src/ir/arena-family.ts) run their stack on it, so they reuse its memory.
fn doc_keep_scratch<B: Builder>(b: &mut B, mut s: Vec<B::H>) { if let Some(w) = b.workspace_mut() { s.clear(); w.scratch = s; } }
${treeEqFn}${arenaFns}${entrySitesRs() ? entryAssertRs : ''}pub struct Doc<B: Builder = CstBuilder> {
    text: String,
    // The lexer's tokens (tk) and the lexer state after each (toks, one meta per token), both
    // made by the scan and by the relex of an edit (relex-family.ts); the lexer's are kept once (doc_tk).
    toks: Vec<AlignMeta>,
    tk: Vec<Tok>,${shared.relexTakes(ir) ? `
    // the relex's long readers (relex-family.ts relexLookSplice), kept with the token lists
    look: Vec<isize>,` : ''}${shared.relexHolds(ir) ? `
    // stuck: the text does not lex; toks and tk are the last text's that did (base), whose range [at, to) it replaces.
    stuck: bool, base: String, at: usize, to: usize,` : ''}
    ${stop ? '// (not set: the first lex_error() finds it)\n    lex_err: std::sync::OnceLock<Option<SyntaxError>>' : 'lex_err: Option<SyntaxError>'},
    align: Option<Align>,
    validate: bool,${G('\n    gw: u8,')}
    b: B,${rsNeed('bm_at') ? '\n    // the bracket matches\' cells its parsers use (Parser::bm), kept from parse to parse\n    bm: Vec<i32>, bm_log: Vec<u32>,' : ''}${cfmStays() ? '\n    // the failure memo\'s store its parsers use (Parser::cfm), kept from parse to parse\n    cfm: CfmStore,' : ''}${ir.slash ? `
    tr: Trail,` : ''}${docExtraField}
    root: Option<B::H>,
    // root is the text's tree (else the table's, kept: Sites::hold)
    live: bool,
    // the builder panicked in the parse of the text: there is no tree, no builder and no token list of it (now, edit)
    torn: bool,
    baseline: usize,
    last_pos: usize,
}
impl<B: Builder + Default> Doc<B> {
    /// Explicit builder (handout Doc::new(src, builder) form — Rust has no arity overload).
    pub fn new_with(text: String, b: B) -> Doc<B> {${G(` Doc::new_with_goal(text, b, None) }
    /// new_with whose every parse, edits included, begins in \`goal\`.
    pub fn new_with_goal(text: String, b: B, goal: Option<Goal>) -> Doc<B> {`)}
        // A text that does not lex: the state an edit to it leaves (no tokens, no tree${ir.slash ? ' unless the forms its parse demands lex' : ''}; the next
        // edit relexes it all), so the Doc reaches every later text an edit makes (edited ≡ fresh).
        let (toks, tk, err${slResRs(ir, 'sl')}) = ${initToks(`&text${gwRs(ir, 'goal_word(goal)')}`)};
        let lexes = err.is_none();
        let mut d = Doc { ${shared.relexHolds(ir) ? 'stuck: !lexes, base: if lexes { String::new() } else { text.clone() }, at: 0, to: 0, ' : ''}text, toks: if lexes { toks } else { Vec::new() }, tk: Vec::new(),${shared.relexTakes(ir) ? ' look: Vec::new(),' : ''} lex_err: ${stop ? 'Default::default()' : 'None'}, align: None, validate: false,${G(' gw: goal_word(goal),')} b${rsNeed('bm_at') ? ', bm: Vec::new(), bm_log: Vec::new()' : ''}${cfmStays() ? ', cfm: CfmStore::default()' : ''}${ir.slash ? `, tr: ${hasSlashSkips(ir) ? 'sl' : 'Trail::default()'}` : ''}${docExtraInit}, root: None, live: false, torn: false, baseline: 0, last_pos: 0 };
        ${ir.slash ? `d.reparse(${reArgs('tk', '0', '0', 'err', true)});
        if !lexes { d.tr.gs = Some(Vec::new()); }` : `match err {
            None => { d.reparse(${reArgs('tk', '0', '0', 'None', true)}); }
            Some(e) => { d.lex_err = Some(lex_error(&d.text, e)); doc_keep_tk(&mut d.b, &mut d.tk, Vec::new()); }
        }`}
        d
    }
    /// Convenient constructor via B::default(). Bare Doc::new(src) → CstBuilder (default type param).
    pub fn new(text: String) -> Doc<B> {
        Doc::new_with(text, B::default())
    }
${reparseFn}    pub fn set_validate(&mut self, v: bool) {
        self.validate = v;${rowToksRs() ? `
        self.held_tk = if v && self.live { Some(doc_tk(&self.b, &self.tk).clone()) } else { None };` : ''}
    }
    pub fn text(&self) -> &str { &self.text }
    pub fn alignment(&self) -> Option<&Align> { self.align.as_ref() }
    // (a read has the document shared: it cannot parse the text again, and what is here is not the text's)
    #[track_caller] fn now(&self) { assert!(!self.torn, "the builder panicked in this document's last edit, so it has no tree of its text: call edit(&[]) to parse the text again"); }
    /// The builder that holds the tree. Panics after a panic of the builder in \`edit\` that the caller caught, until the next
    /// \`edit\`, which parses the whole text in a new builder; \`edit(&[])\` does only that.
    pub fn builder(&self) -> &B { self.now(); &self.b }
    /// The root of the text's tree (None: it has none). Panics after a caught panic of the builder in \`edit\`, until the next
    /// \`edit\` (\`edit(&[])\` will do), as \`builder\` does.
    pub fn root_handle(&self) -> Option<B::H> { self.now(); if self.live { self.root } else { None } }
    /// The lexer error of the current text (None when it lexes): the Doc then has no tree. Panics after a caught panic of the
    /// builder in \`edit\`, until the next \`edit\` (\`edit(&[])\` will do), as \`builder\` does.
    pub fn lex_error(&self) -> Option<&SyntaxError> { self.now(); ${stop ? `self.lex_err.get_or_init(|| {
        let ins = &self.text[self.at..self.to + self.text.len() - self.base.len()];
        let tk = self.tr.gs.as_ref().unwrap_or(doc_tk(&self.b, &self.tk)).clone();
        window_relex_step(&self.base, self.toks.clone(), tk, self.look.clone(), &self.text, self.at as isize, self.to as isize, ins, false, 0, true, None${gwRs(ir, 'self.gw')}).7.map(|e| lex_error(&self.text, e))
    }).as_ref()` : 'self.lex_err.as_ref()'} }
    pub fn edit(&mut self, edits: &[Edit]) {
        if self.torn {
            self.b = B::default(); self.toks = Vec::new(); self.tk = Vec::new();${takes ? ' self.look = Vec::new();' : ''}${ir.slash ? ' self.tr = Trail::default();' : ''}
            ${drop} self.live = false;${holds ? ' self.stuck = true; self.base = self.text.clone(); self.at = 0; self.to = 0;' : ''}
        }
${stop ? `        ${sitesRs() ? `let lim = if !(B::SUPPORTS_SHIFT && self.root.is_some() && self.st.ok && (self.stuck || edits.len() == 1)) { 0 } else if self.live { ${rustTarget.shared.cutTokens()} } else { -${rustTarget.shared.cutTokens()} };` : 'let lim = 0;'}
        self.change(edits, lim, self.toks.len());
    }
    fn change(&mut self, edits: &[Edit], lim: isize, old_n: usize) {
` : '        let old_n = self.toks.len();\n'}        // A lexer error in the relex is the text's own (the relexed stream equals a fresh lex:
        // relex-family.ts): the text is rejected${shared.relexHolds(ir) ? ', and the Doc keeps the tokens of the last text that lexed for the next edit' : ` and the Doc keeps no token stream (the next edit
        // relexes it all)`}.
${shared.relexTakes(ir) ? `        // The relex takes the document's two lists and changes them in place: a malformed edit panics
        // here, while the document still holds them (the call checks again: its rule for every caller).
        check_edits(&self.text, edits);
` : ''}${shared.relexHolds(ir) ? `        // While the text does not lex, the edit is made on the last text that did.
        let (todo, now);
        let relex: &[Edit] = if self.stuck {
            let mut all = Vec::with_capacity(edits.len() + 1);
            all.push(Edit { start: self.at, end: self.to, text: self.text[self.at..self.to + self.text.len() - self.base.len()].to_string() });
            all.extend(edits.iter().map(|e| Edit { start: e.start, end: e.end, text: e.text.clone() }));
            let (next, a, b, till) = join_edits(&self.base, &all, 0);
            todo = [Edit { start: a as usize, end: b as usize, text: next[a as usize..till as usize].to_string() }];
            self.stuck = false; self.text = std::mem::take(&mut self.base); now = Some(next);
            &todo
        } else { now = None; edits };
` : ''}        let stepped = ${shared.relexEdits(ir, { ...RS_RELEX_ARGS, ...(holds ? { edits: 'relex' } : {}), ...(ir.slash ? { tk: 'match self.tr.gs.take() { Some(t) => t, None => doc_take_tk(&mut self.b, &mut self.tk) }' } : {}) })};
        let (ntoks, relexed, prefix, suffix, align_ok) = match stepped {
            ${takes ? '(text, toks, tk, look, n, p, s, ok, None' : '(text, toks, tk, n, p, s, ok, None'}${stop ? ', ..' : ''}) => { self.toks = toks;${takes ? ' self.look = look;' : ''}${stop ? '' : ' self.lex_err = None;'} self.text = text; (tk, n as usize, p, s, ok) }
            ${holds ? `(base, toks, ${stop ? 'mut tk' : 'tk'}, look, steps, at, to, ${stop ? 'ok' : '_'}, Some(e)${stop ? ', lexed, kept' : ''}) => {
                self.text = match now { Some(t) => t, None => apply_edits(&self.text, edits) };
                self.toks = toks; self.look = look;
                self.stuck = true; self.base = base; self.at = at; self.to = to;
                // (stopped after an edit: what the table's text shares is unknown)
                if steps > 0 { ${drop} }
                self.live = false;
                let v = if self.validate { Some(true) } else { None };
${stop ? `                // The tokens before the error, in the list's room (what followed is put back)
                let rest = tk.split_off(kept);
                tk.extend(lexed);
                let v = if self.validate { Some(ok && check_stream_eq(&self.text, &self.toks, &tk, Some(e)${gwRs(ir, 'self.gw')})) } else { v };
                self.reparse(${reArgs('tk', 'kept.min(self.st.p)', '0', 'Some(e)')});
                let tv = if self.validate && B::SUPPORTS_TREE_EQ { Some(self.b.check_tree_eq(&self.text, self.root_handle()${G(', self.gw')})) } else { None };
                let list = match &mut self.tr.gs { Some(t) => t, None => self.b.toks_mut().unwrap_or(&mut self.tk) };
                list.truncate(kept); list.extend(rest);
                if self.tr.cut_open { return self.change(&[], 0, old_n); }
` : `                self.lex_err = Some(lex_error(&self.text, e));
                doc_keep_tk(&mut self.b, &mut self.tk, tk); self.torn = false;
                let tv = if B::SUPPORTS_TREE_EQ { v } else { None };
`}` : `(${takes ? '_, ' : ''}_, _, _, _, _, _, _, Some(${ir.slash ? '_' : 'e'})) => {
                self.text = apply_edits(&self.text, edits);
                self.toks = Vec::new();${takes ? `
                self.look = Vec::new();` : ''}
                ${drop} self.live = false;
                let v = if self.validate { Some(true) } else { None };
${ir.slash ? `                let (_, ptk, e${slResRs(ir)}) = ${initToks(`&self.text${gwRs(ir, 'self.gw')}`)};
                self.reparse(${reArgs('ptk', '0', '0', 'e')});
                self.tr.gs = Some(Vec::new());
                let tv = if self.validate && B::SUPPORTS_TREE_EQ { Some(self.b.check_tree_eq(&self.text, self.root_handle()${G(', self.gw')})) } else { None };
` : `                self.lex_err = Some(lex_error(&self.text, e));
                doc_keep_tk(&mut self.b, &mut self.tk, Vec::new()); self.torn = false;
                let tv = if B::SUPPORTS_TREE_EQ { v } else { None };
`}`}                self.align = Some(Align { old_n, new_n: 0, prefix: 0, suffix: 0, relexed: 0, reused: 0, stream_eq: v, tree_eq: tv });
                return;
            }
        };
        let new_n = self.toks.len();
${sitesRs() ? `        self.st.p = self.st.p.min(prefix);
        self.st.s = self.st.s.min(suffix).min((self.st.n as usize).min(new_n) - self.st.p);
        let (reused, live_ok) = self.reparse(${reArgs('ntoks', 'self.st.p', 'self.st.s', 'None')});
` : `        let (reused, live_ok) = self.reparse(${reArgs('ntoks', '0', '0', 'None')});
`}        // (stream_eq also holds the alignment's check: the relex's own against the computed one)
        let stream_eq = if self.validate { Some(align_ok && check_stream_eq(&self.text, &self.toks, ${docTkRs}${stop ? ', None' : ''}${gwRs(ir, 'self.gw')})) } else { None };
        // (tree_eq also holds the check of the reclaim rule's kept counts against the walk's)
        let tree_eq = if self.validate && B::SUPPORTS_TREE_EQ { Some(live_ok && self.b.check_tree_eq(&self.text, self.root_handle()${G(', self.gw')})) } else { None };
        self.align = Some(Align { old_n, new_n, prefix, suffix, relexed, reused, stream_eq, tree_eq });
    }
}
impl Doc<CstBuilder> {
    pub fn cst_json(&self) -> Option<String> {
        let root = self.root_handle()?;
        if self.last_pos != self.b.toks.len() { return None; }
        let mut out = String::new();
        write_json_arena(&self.b.nodes, &self.b.kids, &self.b.toks, root, &mut out);
        Some(out)
    }
}`}`;
}
// What builds a tree of the user's choice is public only where a builder can be the user's: a typed AST's rules call its own.
const rsCstPub = (): string => (SHAPE_RS ? '' : 'pub ');
// scan_meta_toks's last result (relex-family.ts RelexMode.slash: the slash tokens' list) where it is bound: as `to`, or dropped.
const slResRs = (ir: ParserIR, to = '_'): string => (hasSlashSkips(ir) ? `, ${to}` : '');



// A document's relexEdits call (relex-family.ts relexEditsArgs): a windowed relex takes the two lists out of the
// document (it changes them in place and returns them); a mode without one reads the old meta where it is.
const RS_RELEX_ARGS = { text: '&self.text', toks: 'std::mem::take(&mut self.toks)', tkRead: 'doc_tk(&self.b, &self.tk)', tk: 'doc_take_tk(&mut self.b, &mut self.tk)', look: 'std::mem::take(&mut self.look)', edits: 'edits', check: 'self.validate', lim: 'lim', goal: 'self.gw as isize' };

/** Emit Builder trait, CstBuilder/SlimBuilder, sole Parser machine, and parse_with helpers. */
// The `ahead` test's table: whether a token is in tokenSets[k] (see tokenSetBits).
function tokenSetRuntimeRust(ir: ParserIR, ids: LexIdPlan): string {
  checkEndToken(ir, ids);
  const b = tokenSetBits(ids, ir.tokenSets);
  const rows: string[] = [];
  for (let r = 0; r * b.width < b.words.length; r++) rows.push(`[${b.words.slice(r * b.width, (r + 1) * b.width).join(', ')}]`);
  // each item is kept only where something reaches it (rs-unreferenced.ts)
  const words = ctxWordLids(ir, ids);
  return `const TOKEN_SET_KID: usize = ${b.kidBase};
static TOKEN_SETS: [[u32; ${b.width}]; ${rows.length}] = [${rows.join(', ')}];
${RS_INLINE}
fn in_token_set(k: usize, t: &Tok) -> bool {
    // Rows are exact-size (one per lid, then one per kid) and a token's ids are always in range,
    // as for the lexer's flag tables; k is a constant at every call site, so is word k >> 5.
    let (l, c) = unsafe { (TOKEN_SETS.get_unchecked(t.lid as usize), TOKEN_SETS.get_unchecked(TOKEN_SET_KID + t.kid as usize)) };
    (l[k >> 5] | c[k >> 5]) & (1 << (k & 31)) != 0
}
// Whether t is a word the context ctx reserves (ParserIR.ctxWords): with the \`ahead\` test of the
// guard's own set, an \`aheadCtx\` test.
${words.length ? `${RS_INLINE}
fn in_ctx_words(ctx: u8, t: &Tok) -> bool { ${words.map((w) => `(ctx & ${w.bit} != 0 && t.lid == ${w.lid})`).join(' || ')} }` : '// no context reserves a word: ctx_word is false'}`;
}

// The library methods the recovery engine (recoveryRegionRust's Recov, printed after the library)
// calls among those printed by need.
const RECOV_LIB_USES = ['ahead', 'ctx_word', 'second_in', 'match_comp', 'head_leaf_text', 'ctx', 'match_lit', 'match_tok', 'mark', 'call_rule', 'op_read'];
function emitParserMachine(ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan, shapeB: boolean, shared: SharedAlgorithms, recovery: boolean): string {
  // The Builder trait's entry method (validate_entries) and CstBuilder's side of it:
  // the public surface of a grammar with an entry group.
  const api = entrySitesRs();
  DEPTH_INIT_RS = ir.depth.limit;
  rsMacroUses = new Set();
  rsLibUses = new Set();
  if (ir.memo?.length) rsLib('memo');
  if (hasRebind(ir)) rsLib('rbm');
  // the slash tokens' list and its cursor (cursor.algo.ts slashIn), where the bracket checks ask it
  if (hasSlashSkips(ir)) rsLib('sl');
  if (ir.slash) rsLib('src');   // (a demand relexes the text)
  if (hasFailMemo(ir)) rsLib('cfm');
  if (tplCookedUsed(ir)) rsLib('tpl_cooked');
  // the farthest refused piece is read only by the strict error of total parsing (reject_diag)
  if (tplCookedUsed(ir) && recovery) rsLib('tpl_far');
  if (recovery || ir.assignTargets || ir.rules.some((r) => r.kind === 'pratt')) rsLib('pratt_state');
  if (recovery) { for (const m of RECOV_LIB_USES) rsLib(m); ir.forms.buildShared.forEach((b, id) => { if (b) rsLib(`sub_${id}`); }); if (REC_ROWS_RS) ir.forms.siteShared.forEach((b, id) => { if (b) rsLib(`sub_${id}_s`); }); if (hasAdjacentSteps(ir)) rsLib('adjacent'); if (hasFollowSteps(ir)) rsLib('follow'); }
  const ruleFns = [...ir.rules.filter((r) => ir.forms.buildRules.includes(r.name)).map((r) => {
    if (r.kind === 'pratt') return prattRule(r, ir, ids, ar);
    return rdRule(r, ir, ids, ar);
  }), ...ir.rules.filter((r) => sitesRs() && (FLAT_RS ? r.name === ir.entry : SITE_FORMS_RS.rules.has(r.name))).map((r) => (r.kind === 'pratt' ? prattRule(r, ir, ids, ar, true) : rdRule(r, ir, ids, ar, true, ENTRY_SITES_RS && r.name === ir.entry))),
    ...ir.rules.filter((r) => ir.forms.recognizeRules.includes(r.name)).map((r) => ruleR(r, ids, ir)),
    ...ir.rules.filter((r): r is RdRule => r.kind === 'rd' && r.pick !== undefined && ir.forms.buildRules.includes(r.name)).map((r) => pickFnRs(r, ids))].join('\n\n');
  // before the library: their steps record the combinators they call (rsLib)
  const lookSharedFns = lookFns(ir, ids, ar) + sharedFns(ir, ids, ar);
  // printed inside the library below, but their steps record what they call too: before it
  const rebindFns = rebindRuntimeRs(ir, ids, shared, recovery), demandFns = demandFnsRs(ir, ids, ar, shared), candMemoFns = candMemoRuntimeRs(ir, recovery);
  if (rsNeed('ctx_word') && ctxWordLids(ir, ids).length) rsLib('ctx');
  // a row's key holds the context word (the site function, printed with the library: siteFnsRs)
  if (SITE_WORD_RS && sitesRs()) rsLib('ctx');
  // ck: the `cooked` references' matcher (tplCookedUsed): each piece must have a cooked value.
  const matchTemplateOf = (ck: boolean): string => `    // interp: the rule that parses each \`\${…}\` hole — the one the matching reference declares
    // (the grammar's expression rule, or the rule a withHoles reference names).${ck ? ' Each piece must\n    // have a cooked value (a `cooked` reference).' : ''}
    // k: the template's failure-memo site (parser-ir.ts tplSite).
    fn match_template${ck ? '_ck' : ''}(&mut self, k: isize, interp: fn(&mut Self) -> ${rsRuleTy()}${SHAPE_RS ? ', arm: u16' : ''}) -> ${rsRuleTy()} {
        ${hasFailMemo(ir) ? `let cs = self.pos as isize; ${memoStartRs('k')}
        if ml < 0 { return ${rsNo()}; }
        let n = self.template${ck ? '_ck' : ''}(interp${SHAPE_RS ? ', arm' : ''});
        ${memoEndRs('k', 'cs', SHAPE_RS ? 'n' : 'n.is_some()')};
        n` : `let _ = k;
        self.template${ck ? '_ck' : ''}(interp${SHAPE_RS ? ', arm' : ''})`}
    }
    fn template${ck ? '_ck' : ''}(&mut self, interp: fn(&mut Self) -> ${rsRuleTy()}${SHAPE_RS ? ', arm: u16' : ''}) -> ${rsRuleTy()} {
        ${rsPeekOrFail()}
        if t.kid != ${kidOf(ids, "$templateHead")}${ck ? ` || !self.tpl_cooked(t.off, ${tlen(ir.tpl!.open)})` : ''} { return ${rsNo()}; }
        let save = self.pos; let sb = self.scratch.len(); let ck = self.b.checkpoint();
        self.push_leaf(${ttIdOf(ar, '$templateHead')}, self.pos as u32, t.off, t.end); self.pos += 1;
        loop {
            ${((call) => (SHAPE_RS ? `if !${call} { ${wentRs(true, 'self', 'save')}self.back(save); self.scratch.truncate(sb); ${restoreRs('self', 'ck')}; return false; }` : `let expr = match ${call} { Some(e) => e, None => { ${wentRs(true, 'self', 'save')}self.back(save); self.scratch.truncate(sb); ${restoreRs('self', 'ck')}; return None; } };
            if expr.present { self.scratch.push(expr.h); }`))(ir.tpl?.holeCtx ? `{ let _hc = self.ctx; self.ctx = ${ctxWord(ir.tpl.holeCtx.keep, ir.tpl.holeCtx.set, '_hc')}; let _hr = interp(self); self.ctx = _hc; _hr }` : 'interp(self)')}
            let next = self.peek();
${ck ? `            if (next.kid == ${kidOf(ids, "$templateMiddle")} || next.kid == ${kidOf(ids, "$templateTail")}) && !self.tpl_cooked(next.off, ${tlen(ir.tpl!.interpClose)}) { ${wentRs(true, 'self', 'save')}self.back(save); self.scratch.truncate(sb); ${restoreRs('self', 'ck')}; return ${rsNo()}; }\n` : ''}            if next.kid == ${kidOf(ids, "$templateMiddle")} { self.push_leaf(${ttIdOf(ar, '$templateMiddle')}, self.pos as u32, next.off, next.end); self.pos += 1; continue; }
            if next.kid == ${kidOf(ids, "$templateTail")} { self.push_leaf(${ttIdOf(ar, '$templateTail')}, self.pos as u32, next.off, next.end); self.pos += 1; break; }
            ${wentRs(true, 'self', 'save')}self.back(save); self.scratch.truncate(sb); ${restoreRs('self', 'ck')}; return ${rsNo()};
        }
        ${SHAPE_RS ? `let n = self.finish(arm, sb, self.off_at(save), save); if n.present { self.scratch.push(n.h); }
        true` : `Some(self.finish(${ruleIdOf(ar, '$template')}, sb, self.off_at(save), save))`}
    }
`;
  const matchTemplate = ir.tpl ? matchTemplateOf(false) + (tplCookedUsed(ir) ? matchTemplateOf(true) : '') : '';

  const punctId = ttIdOf(ar, '$punct');
  // The leaf types SlimBuilder never keeps (its leaf's match).
  // Node::void of the node over scratch[sb..].
  const voidRs = VOIDS_RS ? '\n        let void = match scratch[sb..].last() { None => true, Some(&h) => h >= 0 && self.nodes[h as usize].void };' : '';
  const slimDropMatch = ['$punct', '$keyword', '$operator'].map((n) => ttIdOf(ar, n)).join(' | ');

  return `// ─── Builder API ─────────────────────────────────────────────────────────────
// Builder is pure / bottom-up. Backtracking truncates scratch (+ optional arena
// checkpoint); discarded handles are garbage. H: Copy (arena i32) — owning
// builders that need cleanup on truncate must self-manage.
${rsCstPub()}trait Builder {
    type H: Copy;
    /// When false, Doc::edit skips subtree reuse (fresh parse). Default: no shift.
    const SUPPORTS_SHIFT: bool = false;
    /// When true, validate runs treeEq against a full CST (CstBuilder only).
    const SUPPORTS_TREE_EQ: bool = false;
    /// When true, finish never returns present false (CstBuilder): the engine's tests of it fold away.
    const KEEPS_EVERY_NODE: bool = false;
    /// Shift handle spans by edit deltas. Leaves may return a re-encoded handle.
    /// Engine never touches arena kid encoding directly (D0 R5).
    ${RS_INLINE}
    fn shift(&mut self, h: Self::H, _byte_delta: isize, _tok_delta: isize) -> Self::H { h }
    /// Arena reclaim probe (CstBuilder). Default: never reclaim.
    ${RS_INLINE}
    fn should_reclaim(&self, _root: Self::H, _baseline: usize) -> bool { false }
    /// After an edit that kept the arena made the tree at root from the one at old_root (nb: arena_len
    /// before it): the reclaim probe's kept counts follow; also before the probe, for the tree at old_root = root (nb 0).
    /// check: whether they equal a walk's. Default: none kept.
    ${RS_INLINE}
    fn live_after(&mut self, _old_root: Self::H, _root: Self::H, _nb: usize, _check: bool) -> bool { true }
    /// When the reclaim probe fires: the tree at root moved to the front of the arena, the document's rows (tb: their
    /// ints, th: their handles) moved with it, and the root's new handle; None: not done (the edit then parses
    /// afresh, in a new builder). Default: None.
    ${RS_INLINE}
    fn compact(&mut self, _root: Self::H, _tb: &[i32], _th: &mut [Self::H]) -> Option<Self::H> { None }
    /// Room made in the arena before the parse of an edit that keeps it. Default: none.
    ${RS_INLINE}
    fn edit_room(&mut self, _root: Self::H, _baseline: usize) {}
    /// Arena node count for baseline after fresh parse. Default 0.
    ${RS_INLINE}
    fn arena_len(&self) -> usize { 0 }
    /// Kid at relative index under root (the root's entries' kids). Default dummy.
    ${RS_INLINE}
    fn root_kid_at(&self, _root: Self::H, _idx: usize) -> Self::H { Self::dummy_h() }
    /// Rule id of a rule-node handle (reuse finish). Default 0.
    ${RS_INLINE}
    fn rule_id_of(&self, _h: Self::H) -> u16 { 0 }
${api ? `    /// The entry group's rows against the tree and its tokens (CstBuilder). Default no-op.
    ${RS_INLINE}
    fn validate_entries(&self, _entries: &[EntryMeta], _root: Self::H, _toks: &[Tok]) {}
` : ''}    /// treeEq oracle (CstBuilder). Default true (unused when SUPPORTS_TREE_EQ=false).
    ${RS_INLINE}
    fn check_tree_eq(&self, _text: &str, _root: Option<Self::H>${G(', _gw: u8')}) -> bool { true }
    /// Where the builder keeps the parse stream its handles' leaves index (CstBuilder and
    /// SlimBuilder serialize against it); parse_with and Doc store it there. Default: not kept
    /// (a Doc keeps it itself).
    ${RS_INLINE}
    fn toks(&self) -> Option<&Vec<Tok>> { None }
    ${RS_INLINE}
    fn toks_mut(&mut self) -> Option<&mut Vec<Tok>> { None }
    /// Where the builder keeps the engine's transient buffers between parses (see Workspace).
    /// parse_with takes them from here and puts them back, so a builder that returns one makes a
    /// later parse reuse their capacity. Default: none kept (each parse allocates its own).
    ${RS_INLINE}
    fn workspace_mut(&mut self) -> Option<&mut Workspace<Self::H>> { None }
    fn leaf(&mut self, scratch: &mut Vec<Self::H>, tt_id: u16, tok_idx: u32, off: u32, end: u32) -> bool;
    /// Consume scratch[sb..] → 0..=n handles; return (primary H, off, present).
    /// Default: span_of + node (drop/splice via leftover scratch count). CstBuilder overrides
    /// with an arena \`finish\` twin so monomorphization matches native parse.
    ${RS_INLINE}
    fn finish(
        &mut self, scratch: &mut Vec<Self::H>, sb: usize, rule_id: u16,
        fallback_off: u32, tok_start: u32, tok_end: u32, toks: &[Tok],
    ) -> (Self::H, u32, bool) {
        let nn = scratch.len();
        let (offset, end) = if nn > sb {
            let (o0, _) = self.span_of(scratch[sb], toks);
            let (_, e1) = self.span_of(scratch[nn - 1], toks);
            (o0, e1)
        } else {
            (fallback_off, fallback_off)
        };
        self.node(scratch, sb, rule_id, offset, end, tok_start, tok_end);
        let n = scratch.len() - sb;
        if n == 1 {
            (scratch.pop().unwrap(), offset, true)
        } else if n == 0 {
            (Self::dummy_h(), offset, false)
        } else {
            let h = scratch[sb];
            scratch.truncate(sb);
            (h, offset, true)
        }
    }
    fn node(&mut self, scratch: &mut Vec<Self::H>, sb: usize, rule_id: u16, off: u32, end: u32, tok_start: u32, tok_end: u32);
    fn span_of(&self, h: Self::H, toks: &[Tok]) -> (u32, u32);
    fn head_span(&self, h: Self::H, toks: &[Tok]) -> (u32, u32);
    /// Arena builders: (nodes.len(), kids.len()). Default no-op for pure builders.
    ${RS_INLINE} fn checkpoint(&self) -> (usize, usize) { (0, 0) }
    ${RS_INLINE} fn restore(&mut self, _ck: (usize, usize)) {}
    fn dummy_h() -> Self::H;
    /// Token span of handle h (leaf encoding or rule node).
    fn tok_range(&self, h: Self::H) -> (u32, u32);${SHAPE_RS ? `
    /// A shape's look at the token table, once after the lexer (rust-shape.ts: escaped identifiers).
    ${RS_INLINE} fn lexed(&mut self) {}
    /// A shape's step: the slot just left gets grammar tag t (rust-shape.ts).
    ${RS_INLINE} fn tag(&mut self, _scratch: &mut Vec<Self::H>, _t: i32) {}
    /// A shape's marked iteration: a marker slot with tag mt goes before its slots (from c).
    ${RS_INLINE} fn mark(&mut self, _scratch: &mut Vec<Self::H>, _c: usize, _mt: i32) {}${SHAPE_RS.plan.tagStats.none > 0 ? `
    /// The same of one that may have taken no token; off: where the next token starts.
    ${RS_INLINE} fn mark_at(&mut self, _scratch: &mut Vec<Self::H>, _c: usize, _mt: i32, _off: u32) {}` : ''}
    /// A shape's record k of the arm about to be finished: the child stack's length after one of
    /// its steps (shape-plan.ts: computed positions).
    ${RS_INLINE} fn rec(&mut self, _k: usize, _v: usize) {}
    /// A shape's finish of engine arm A, named at its accept site (finish's (H, off, present)).
    ${RS_INLINE}
    fn finish_arm<const A: u16>(&mut self, scratch: &mut Vec<Self::H>, sb: usize, fallback_off: u32, tok_start: u32, tok_end: u32, toks: &[Tok]) -> (Self::H, u32, bool) {
        self.finish(scratch, sb, A, fallback_off, tok_start, tok_end, toks)
    }
    /// A slot's value and its flags (target-rust.ts typedPrattRs), and the slot of such a value.
    fn value_of(&mut self, _h: Self::H) -> (u64, u64) { unreachable!() }
    fn slot_of(&self, _w: u64, _f: u64, _off: u32, _end: u32) -> Self::H { unreachable!() }
    /// f over the shape builder: the plans of the arms built from their children's values (src/shape/direct-plan.ts) are its methods.
    fn with<R>(&mut self, _f: impl FnOnce(&mut Ast<'_>) -> R) -> R { unreachable!() }` : ''}
}

/// The engine's transient buffers — the scratch stack of handles, the top-level entry list and the
/// lexer's bracket / template stacks — kept by a builder between parses (Builder::workspace_mut).
/// Opaque: only parse_with reads or writes it, and each parse starts every buffer empty, so what a
/// previous parse (accepted, rejected or panicking) left in it is never observed. Generic over the
/// builder's handle type because the scratch stack holds handles.
${rsCstPub()}struct Workspace<H> {
    scratch: Vec<H>,
    lex: LexStacks,${rsNeed('bm_at') ? `
    bm: Vec<i32>, bm_log: Vec<u32>,` : ''}${cfmStays() ? `
    cfm: CfmStore,` : ''}
}
impl<H> Default for Workspace<H> {
    fn default() -> Self { Workspace { scratch: Vec::new(), lex: LexStacks::default()${rsNeed('bm_at') ? ', bm: Vec::new(), bm_log: Vec::new()' : ''}${cfmStays() ? ', cfm: CfmStore::default()' : ''} } }
}
${rsNeed('cfm') ? `/// The failure memo's store (candmemo-family.ts): the buckets, the records, and how many the last run kept.
#[derive(Default)]
struct CfmStore { cfb: Vec<i32>, cfr: Vec<i32>, n: isize }
` : ''}
/// Parser-side span+handle frame. Span fields are independent of H (Pratt never reads H for spans).
#[derive(Clone, Copy)]
struct Spanned<H: Copy> { h: H,${rsNeed('span_tok') ? ' tok_start: u32,' : ''} present: bool }
impl<H: Copy> Spanned<H> {
    /// The root of an accepted parse. Accepting or rejecting is the parser's verdict, never the
    /// builder's, so a builder that kept no node for the entry rule breaks the contract (the
    /// built-in builders always keep the root): reported loudly, not as a reject.
    fn root(self) -> H { if !self.present { panic!("the builder kept no node for the root rule of an accepted parse (a Builder must return one for the entry rule)"); } self.h }
}
/// Where a construct that may have to undo what it tries starts: the position, the scratch length
/// and the builder's checkpoint. Parser::reset goes back to it.
#[derive(Clone, Copy)]
struct Mark { pos: usize, sb: usize, ck: (usize, usize) }
${sitesRs() ? sitesRuntimeRs(ir, shared) : ''}/// A node's children appended to the kids arena: a node has few (about two), so an element loop
/// printed at each finish, never a call (a generic \`extend\` is inlined or called at LLVM's choice,
/// which made each finish site's cost depend on the size of the function holding it).
${RS_INLINE}
fn copy_kids(kids: &mut Vec<i32>, s: &[i32], done: usize, total: usize) {
    let n = kids.len();
    if s.len() > kids.capacity() - n { grow(kids, s.len(), done, total, 8); }
    unsafe {
        let p = kids.as_mut_ptr().add(n);
        for i in 0..s.len() { p.add(i).write(*s.get_unchecked(i)); }
        kids.set_len(n + s.len());
    }
}
${macrosRs(rsMacroUses, SHAPE_RS !== null)}

${SHAPE_RS ? '' : `#[derive(Default)]
pub struct CstBuilder {
    nodes: Vec<Node>,
    pub kids: Vec<i32>,
    toks: Vec<Tok>,
    ws: Workspace<i32>,${sitesRs() ? '\n    live: Live,' : ''}${VOIDS_RS ? '\n    // (whether nodes may hold one without a token below the root, since the builder was made or its arena compacted)\n    voids: bool,' : ''}
}
impl CstBuilder {
    pub fn new() -> Self { Self::default() }
}
impl Builder for CstBuilder {
    type H = i32;
    ${RS_INLINE}
    fn toks(&self) -> Option<&Vec<Tok>> { Some(&self.toks) }
    ${RS_INLINE}
    fn toks_mut(&mut self) -> Option<&mut Vec<Tok>> { Some(&mut self.toks) }
    ${RS_INLINE}
    fn workspace_mut(&mut self) -> Option<&mut Workspace<i32>> { Some(&mut self.ws) }
    const SUPPORTS_SHIFT: bool = ${sitesRs() ? 'true' : 'false'};
    const SUPPORTS_TREE_EQ: bool = true;
    const KEEPS_EVERY_NODE: bool = true;
    ${RS_INLINE}
    fn dummy_h() -> i32 { 0 }
${api ? `    ${RS_INLINE}
    #[allow(unused_variables)] // (byte_delta: read where a node without a token can be a child)
    fn shift(&mut self, h: i32, byte_delta: isize, tok_delta: isize) -> i32 {
        ArenaWalk { nodes: &mut self.nodes, kids: &mut self.kids, st: &mut self.ws.scratch${VOIDS_RS ? ', voids: self.voids, bd: byte_delta' : ''} }.ar_shift(h as isize, tok_delta) as i32
    }
    ${RS_INLINE}
    fn should_reclaim(&self, root: i32, baseline: usize) -> bool {
        should_reclaim_arena(&self.nodes, &self.kids, &self.live, root, baseline)
    }
    ${RS_INLINE}
    fn live_after(&mut self, old_root: i32, root: i32, nb: usize, check: bool) -> bool {
        live_after_arena(&self.nodes, &self.kids, &mut self.ws.scratch, &mut self.live, old_root, root, nb, check)
    }
    fn edit_room(&mut self, root: i32, baseline: usize) { edit_room_arena(&mut self.nodes, &mut self.kids, &mut self.live, root, baseline); }
    fn compact(&mut self, root: i32, tb: &[i32], th: &mut [i32]) -> Option<i32> {
        Some(Compact {${VOIDS_RS ? ' voids: &mut self.voids,' : ''} nodes: &mut self.nodes, kids: &mut self.kids, live: &mut self.live, tb, th, fwd: Vec::new() }.ar_compact(root as isize) as i32)
    }
    ${RS_INLINE}
    fn arena_len(&self) -> usize { self.nodes.len() }
    ${RS_INLINE}
    fn root_kid_at(&self, root: i32, idx: usize) -> i32 {
        let old = &self.nodes[root as usize];
        self.kids[old.kid_start as usize + idx]
    }
    ${RS_INLINE}
    fn rule_id_of(&self, h: i32) -> u16 { self.nodes[h as usize].rule_id }
    ${RS_INLINE}
    fn validate_entries(&self, entries: &[EntryMeta], root: i32, toks: &[Tok]) {
        assert_entries_vs_${shapeB ? 'kids' : 'nodes'}(entries, self, toks, root);
    }
    ${RS_INLINE}
    fn check_tree_eq(&self, text: &str, root: Option<i32>${G(', gw: u8')}) -> bool {
        check_tree_eq_arena(text, &self.toks, &self.nodes, &self.kids, root${G(', gw')})
    }
` : `${sitesRs() ? `    // Reuse sites: a node the document adopts is moved in place (its handle stays).
    ${RS_INLINE}
    #[allow(unused_variables)] // (byte_delta: read where a node without a token can be a child)
    fn shift(&mut self, h: i32, byte_delta: isize, tok_delta: isize) -> i32 {
        ArenaWalk { nodes: &mut self.nodes, kids: &mut self.kids, st: &mut self.ws.scratch${VOIDS_RS ? ', voids: self.voids, bd: byte_delta' : ''} }.ar_shift(h as isize, tok_delta) as i32
    }
    ${RS_INLINE}
    fn should_reclaim(&self, root: i32, baseline: usize) -> bool {
        should_reclaim_arena(&self.nodes, &self.kids, &self.live, root, baseline)
    }
    ${RS_INLINE}
    fn live_after(&mut self, old_root: i32, root: i32, nb: usize, check: bool) -> bool {
        live_after_arena(&self.nodes, &self.kids, &mut self.ws.scratch, &mut self.live, old_root, root, nb, check)
    }
    fn edit_room(&mut self, root: i32, baseline: usize) { edit_room_arena(&mut self.nodes, &mut self.kids, &mut self.live, root, baseline); }
    fn compact(&mut self, root: i32, tb: &[i32], th: &mut [i32]) -> Option<i32> {
        Some(Compact {${VOIDS_RS ? ' voids: &mut self.voids,' : ''} nodes: &mut self.nodes, kids: &mut self.kids, live: &mut self.live, tb, th, fwd: Vec::new() }.ar_compact(root as isize) as i32)
    }
` : ''}    ${RS_INLINE}
    fn arena_len(&self) -> usize { self.nodes.len() }
    ${RS_INLINE}
    fn check_tree_eq(&self, text: &str, root: Option<i32>${G(', gw: u8')}) -> bool {
        check_tree_eq_arena(text, &self.toks, &self.nodes, &self.kids, root${G(', gw')})
    }
`}    ${RS_INLINE}
    fn checkpoint(&self) -> (usize, usize) { (self.nodes.len(), self.kids.len()) }
    ${RS_INLINE}
    fn restore(&mut self, ck: (usize, usize)) { self.nodes.truncate(ck.0); self.kids.truncate(ck.1); }
    ${RS_INLINE}
    fn leaf(&mut self, scratch: &mut Vec<i32>, tt_id: u16, tok_idx: u32, _off: u32, _end: u32) -> bool {
        scratch.push(encode_leaf(tok_idx, tt_id as u8));
        true
    }
    /// Byte-twin of Parser::finish (arena path): compute span, extend kids, push node, return id.
    ${RS_INLINE}
    fn finish(
        &mut self, scratch: &mut Vec<i32>, sb: usize, rule_id: u16,
        fallback_off: u32, tok_start: u32, tok_end: u32, toks: &[Tok],
    ) -> (i32, u32, bool) {
        let nn = scratch.len();
        let kid_start = if nn > sb { self.kids.len() as u32 } else {${VOIDS_RS ? ' self.voids = true;' : ''} fallback_off };${voidRs}
        copy_kids(&mut self.kids, &scratch[sb..nn], tok_end as usize, toks.len());
        scratch.truncate(sb);
        put(&mut self.nodes, Node { rule_id,${VOIDS_RS ? ' void,' : ''} kid_start, kid_count: (nn - sb) as u32, tok_start, tok_end }, tok_end as usize, toks.len(), 8);
        // (get: no panic, so nothing is read where the caller does not use the offset)
        ((self.nodes.len() - 1) as i32, ${VOIDS_RS ? 'if nn > sb && tok_start == tok_end { self.span_of((self.nodes.len() - 1) as i32, toks).0 } else ' : ''}if nn > sb { toks.get(tok_start as usize).map_or(0, |t| t.off) } else { fallback_off }, true)
    }
    ${RS_INLINE}
    fn node(&mut self, scratch: &mut Vec<i32>, sb: usize, rule_id: u16, off: u32, _end: u32, tok_start: u32, tok_end: u32) {
        let nn = scratch.len();
        let kid_start = if nn > sb { self.kids.len() as u32 } else {${VOIDS_RS ? ' self.voids = true;' : ''} off };${voidRs}
        copy_kids(&mut self.kids, &scratch[sb..nn], 0, 0);
        scratch.truncate(sb);
        put(&mut self.nodes, Node { rule_id,${VOIDS_RS ? ' void,' : ''} kid_start, kid_count: (nn - sb) as u32, tok_start, tok_end }, 0, 0, 8);
        scratch.push((self.nodes.len() - 1) as i32);
    }
    ${RS_INLINE}
    fn span_of(&self, h: i32, toks: &[Tok]) -> (u32, u32) {
        if h < 0 { let (ti, tt) = decode_leaf(h); (toks[ti as usize].off, leaf_end(toks, ti, tt)) }
        else { SpanRead { nodes: &self.nodes,${VOIDS_RS ? ' kids: &self.kids,' : ''} toks }.of(h) }
    }
    ${RS_INLINE}
    fn head_span(&self, h: i32, toks: &[Tok]) -> (u32, u32) {
        let mut id = h;
        loop {
            if id < 0 { let (ti, tt) = decode_leaf(id); return (toks[ti as usize].off, leaf_end(toks, ti, tt)); }
            let nd = &self.nodes[id as usize];
            if nd.kid_count == 0 { return (nd.kid_start, nd.kid_start); }
            id = self.kids[nd.kid_start as usize];
        }
    }
    ${RS_INLINE}
    fn tok_range(&self, h: i32) -> (u32, u32) {
        if h < 0 { let (ti, _) = decode_leaf(h); (ti, ti + 1) }
        else { let nd = &self.nodes[h as usize]; (nd.tok_start, nd.tok_end) }
    }
}
/// Where a node of an arena begins and ends (arena-family.ts arSpan: from the tokens it covers).
struct SpanRead<'a> { nodes: &'a [Node],${VOIDS_RS ? " kids: &'a [i32]," : ''} toks: &'a [Tok] }
impl SpanRead<'_> {
    ${RS_INLINE} fn of(&self, h: i32) -> (u32, u32) { let (off, end) = self.ar_span(h as isize); (off as u32, end as u32) }
${shared.spanFamily('span', VOIDS_RS).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
    ${RS_INLINE} fn ar_kid_start(&self, i: isize) -> isize { self.nodes[i as usize].kid_start as isize }
    ${RS_INLINE} fn ar_kid_count(&self, i: isize) -> isize { self.nodes[i as usize].kid_count as isize }${VOIDS_RS ? `
    ${RS_INLINE} fn ar_kid(&self, s: isize) -> isize { self.kids[s as usize] as isize }
    ${RS_INLINE} fn ar_void(&self, i: isize) -> bool { self.nodes[i as usize].void }` : ''}
    ${RS_INLINE} fn ar_tok_start(&self, i: isize) -> isize { self.nodes[i as usize].tok_start as isize }
    ${RS_INLINE} fn ar_tok_end(&self, i: isize) -> isize { self.nodes[i as usize].tok_end as isize }
    ${RS_INLINE} fn ar_tok_off(&self, t: isize) -> isize { self.toks[t as usize].off as isize }
    ${RS_INLINE} fn ar_tok_stop(&self, t: isize) -> isize { self.toks[t as usize].end as isize }
}

/// A SlimBuilder's node. It keeps its span: the builder drops punctuation, so a node may begin after the first token
/// it covers and end before the last.
#[derive(Clone, Copy)]
struct SlimNode { n: Node, offset: u32, end: u32 }
#[derive(Default)]
pub struct SlimBuilder {
    nodes: Vec<SlimNode>,
    pub kids: Vec<i32>,
    toks: Vec<Tok>,
    ws: Workspace<i32>,
}
impl SlimBuilder {
    pub fn new() -> Self { Self::default() }
}
impl Builder for SlimBuilder {
    type H = i32;
    ${RS_INLINE}
    fn toks(&self) -> Option<&Vec<Tok>> { Some(&self.toks) }
    ${RS_INLINE}
    fn toks_mut(&mut self) -> Option<&mut Vec<Tok>> { Some(&mut self.toks) }
    ${RS_INLINE}
    fn workspace_mut(&mut self) -> Option<&mut Workspace<i32>> { Some(&mut self.ws) }
    ${RS_INLINE}
    fn dummy_h() -> i32 { 0 }
    ${RS_INLINE}
    fn arena_len(&self) -> usize { self.nodes.len() }
    ${RS_INLINE}
    fn rule_id_of(&self, h: i32) -> u16 { if h < 0 { 0 } else { self.nodes[h as usize].n.rule_id } }
    ${RS_INLINE}
    fn root_kid_at(&self, root: i32, idx: usize) -> i32 {
        let old = &self.nodes[root as usize].n;
        self.kids[old.kid_start as usize + idx]
    }
    ${RS_INLINE}
    fn checkpoint(&self) -> (usize, usize) { (self.nodes.len(), self.kids.len()) }
    ${RS_INLINE}
    fn restore(&mut self, ck: (usize, usize)) { self.nodes.truncate(ck.0); self.kids.truncate(ck.1); }
    ${RS_INLINE}
    fn leaf(&mut self, scratch: &mut Vec<i32>, tt_id: u16, tok_idx: u32, _off: u32, _end: u32) -> bool {
        match tt_id { ${slimDropMatch} => return false, _ => {} }
        scratch.push(encode_leaf(tok_idx, tt_id as u8));
        true
    }
    ${RS_INLINE}
    fn node(&mut self, scratch: &mut Vec<i32>, sb: usize, rule_id: u16, off: u32, end: u32, tok_start: u32, tok_end: u32) {
        let nn = scratch.len();
        let count = nn - sb;
        if count == 1 { return; }
        // The root keeps its node with no child: an accepted parse always has a root (parse_with).
        if count == 0 && rule_id != ${ruleIdOf(ar, ir.entry)} { scratch.truncate(sb); return; }
        let kid_start = self.kids.len();
        copy_kids(&mut self.kids, &scratch[sb..nn], 0, 0);
        scratch.truncate(sb);
        put(&mut self.nodes, SlimNode { n: Node { rule_id,${VOIDS_RS ? ' void: false,' : ''} kid_start: kid_start as u32, kid_count: count as u32, tok_start, tok_end }, offset: off, end }, 0, 0, 8);
        scratch.push((self.nodes.len() - 1) as i32);
    }
    ${RS_INLINE}
    fn span_of(&self, h: i32, toks: &[Tok]) -> (u32, u32) {
        if h < 0 { let (ti, tt) = decode_leaf(h); (toks[ti as usize].off, leaf_end(toks, ti, tt)) }
        else { let nd = &self.nodes[h as usize]; (nd.offset, nd.end) }
    }
    ${RS_INLINE}
    fn head_span(&self, h: i32, toks: &[Tok]) -> (u32, u32) {
        let mut id = h;
        loop {
            if id < 0 { let (ti, tt) = decode_leaf(id); return (toks[ti as usize].off, leaf_end(toks, ti, tt)); }
            let nd = &self.nodes[id as usize];
            if nd.n.kid_count == 0 { return (nd.offset, nd.end); }
            id = self.kids[nd.n.kid_start as usize];
        }
    }
    ${RS_INLINE}
    fn tok_range(&self, h: i32) -> (u32, u32) {
        if h < 0 { let (ti, _) = decode_leaf(h); (ti, ti + 1) }
        else { let nd = &self.nodes[h as usize].n; (nd.tok_start, nd.tok_end) }
    }
}
`}
${rsNeed('bm_at') ? `/// A document's bracket cells (Parser::bm) opened for its next parse: the ones the last parse wrote
/// cleared (the log), so it costs what that parse found, not the token count; taken out of the document.
fn bm_open(bm: &mut Vec<i32>, log: &mut Vec<u32>) -> Vec<i32> {
    for &j in log.iter() { bm[j as usize] = 0; }
    log.clear();
    std::mem::take(bm)
}
` : ''}struct Parser<${rsLt()}B: Builder${SHAPE_RS ? '' : ' = CstBuilder'}, const X: bool = true> {
    toks: Toks,
    pos: usize,
    /// One past the furthest token the current entry's parse has examined, as far as recorded:
    /// a read past the current token (second_in, a composed '>') records here at once; a peek
    /// records in peek_end, which back() and look_end() fold in.
    /// X: whether the extent is kept. A document records it per entry and an error's place is read
    /// from it; a plain parse (parse_with) has no reader, so its parser is compiled without (look_max).
    max_look: usize,
    /// One past the token of the latest peek. Between two moves back the position only grows,
    /// so the latest peek is the furthest one since the last move back.
    peek_end: usize,${PLACE ? `\n    /// The furthest position held (back).\n    far: usize,${keepsReach(ir) ? '\n    /// reach_in: the furthest position before each attempt that may be kept.\n    fs: Vec<usize>,\n    cfm_reach: isize,\n    /// The lookaheads open.\n    looking: isize,' : ''}${hasFollowSteps(ir) ? '\n    /// In a run for the place of an error more than 0 (place, opened).\n    placing: isize,' : ''}${ir.entries ? '\n    /// The rule the parse began at.\n    began: Entry,' : ''}` : ''}
    /// The nesting limit (parser-ir.ts DepthPlan; target-ts.ts depthRuntimeTs): the levels left before
    /// the slow path (deep), the levels past them, the token where the first entry past the limit began (-1: none).
    bud: isize,
    room: isize,
    deep_at: isize,${rsNeed('pratt_state') ? `
    capped: bool,
    /// Assignment-target form of the node the last nud/bp call returned.
    form: u8,${targetFieldsRs(ir)}
    /// Whether the node the last nud call returned closes the access tail.
    tail: bool,${hasNudCuts(ir) ? `
    /// A commit point reached (cursor.algo.ts cutAt; parser-ir.ts PrattRule.nudCut).
    cut_hit: bool,` : ''}${RS_TOTAL && endsLoops(ir) ? `
    /// A broken text is being recovered (parser-ir.ts binaryForms \`strict\`).
    repairs: bool,` : ''}` : ''}${rsNeed('ctx') ? `
    /// The context word in force (a bit per context parameter; see parser-ir.ts's context word).
    /// A \`ctx\` step sets it for its body and puts back what it found, so outside every such body it is 0.
    ctx: u8,` : ''}${G(`
    /// The goal word (Goal; parser-ir.ts ParserIR.goals).
    gw: u8,`)}${rsNeed('mk_reg') ? `
    /// A markup container's element-name register: its name token's index (parser-ir.ts MkOp).
    mk: usize,` : ''}${rsNeed('won_arm') ? `
    /// Of the arms that share their start, the one whose end matched last (parser-ir.ts AltShare).
    won_arm: u16,` : ''}${rsNeed('src') ? `
    src: &'a str,` : ''}${rsNeed('tpl_far') ? `
    /// The farthest template piece a \`cooked\` reference refused (its token index; -1: none) and
    /// the backslash it refused at (reject_diag reads them).
    tf: isize,
    tq: isize,` : ''}${rsNeed('memo') ? `
    /// Recognize, then build (parser-ir.ts markPicks): the kept ends (memo_at), the token list
    /// they were found over (address, length), the epoch and the live frames' depth (pick_in).
    mm: Vec<i32>,
    mm_toks: (usize, usize),
    pk_epoch: isize,
    pk_depth: i32,` : ''}${rsNeed('rbm') ? `
    /// rb_led's memo (rebind-family.ts): 5 per (token, site); its calls open, the epoch of the
    /// outermost, the capped operands open.
    rbm: Vec<i32>,
    rbm_depth: isize,
    rbm_epoch: isize,
    rbm_cap: isize,` : ''}${rsNeed('cfm') ? `
    /// The failure memo (candmemo-family.ts): its store, and this run's: one past the furthest start kept,
    /// the furthest place a failed site stopped${ir.slash ? ', the demand log\'s state as last asked (its length, its id)' : ''}, the re-bind caps open.
    cfm: CfmStore,
    cfm_hi: isize,${!callsOnly(ir) ? `
    cfm_far: isize,
    cfm_seen: isize,` : ''}${hasSharedStart(ir) ? '\n    cfm_start: isize,' : ''}${ir.slash ? `
    cfm_ln: isize,
    cfm_ls: isize,` : ''}${hasRebind(ir) ? `
    cfm_off: isize,` : ''}${KEPT_RS ? `
    /// Kept calls (candmemo.algo.ts): the state; the node of the call that ended last, those of the records, the builder up to the last of them.
    cfm_on: isize, cfm_gone: isize, cfm_low: isize, cfm_r: isize,
    kn: Option<Spanned<B::H>>, kh: Vec<Option<Spanned<B::H>>>, ko_ck: (usize, usize),` : ''}` : ''}${rsNeed('bm_at') ? `
    /// The bracket matches' cells (cursor.algo.ts bm_at), the ones written since they were opened
    /// (bm_open), and the shortest token count a -1 cell was written over.
    bm: Vec<i32>,
    bm_log: Vec<u32>,
    bm_none: usize,` : ''}${ir.slash ? '\n    /// The slash trail (trail.algo.ts).\n    tr: Trail,' : ''}
    b: B,
    scratch: Vec<B::H>,${sitesRs() ? `
    /// Reuse sites (parser-ir.ts SitePlan): the row table, which the recording forms write (a document's parse).
    st: Sites<B::H>,` : ''}
}

${tokenSetRuntimeRust(ir, ids)}
impl<${rsLt()}B: Builder, const X: bool> Parser<${rsLt()}B, X> {
    /// The slow path of the nesting limit's count (w levels entered, the budget ran out): more budget
    /// within the limit (a document's site), else past it: nothing entered, every later entry fails.
    /// (no call in a grammar without a counted rule and without total parsing)
    #[cold]
    #[inline(never)]
    #[allow(dead_code)]
    fn deep(&mut self, w: isize) -> bool {${KEPT_RS ? `
        if self.cfm_deep() { return true; }` : ''}
        if self.bud + self.room >= 0 { let k = if self.room > ${deepQuant(ir)} { ${deepQuant(ir)} } else { self.room }; self.bud += k; self.room -= k; return true; }
        self.bud += w;
        if self.deep_at < 0 { self.deep_at = self.pos as isize; self.bud -= ${DEPTH_STICKY}; }
        false
    }
    /// A level's entry at a counted call site (levelRs, lvRs): the budget taken, deep when it ran out.
    ${RS_INLINE}
    #[allow(dead_code)]
    fn enter(&mut self) -> bool { self.bud -= 1; self.bud >= 0 || self.deep(1) }${KEPT_RS ? KEPT_HERE : ''}
${PLACE ? placeRuntimeRs(ir, ids) : ''}    // A parse's end: the root the entry rule gave, or why the text has none (its lex error first).
    fn verdict(&mut self, src: &str, r: Option<Spanned<B::H>>) -> Result<B::H, SyntaxError> {${ir.slash ? `
        if !self.lex_end() { return Err(lex_error(src, self.tr.lx_e.take().unwrap())); }` : ''}
        match r {
            Some(fr) if self.pos == self.toks.len() && self.deep_at < 0 => Ok(fr.root()),
            _ => { ${PLACE ? 'let (at, deep, rest) = self.placed(r.is_some()); ' : ''}let (at, why) = reject_at(src, &self.toks, ${PLACE ? 'at' : 'self.pos'}, ${PLACE ? 'deep, rest' : `self.deep_at${ir.slash ? ', self.tr.conf' : ''}`}); Err(SyntaxError { offset: at as usize, message: format!("Parse error at offset {}: {}", at, why) }) }
        }
    }
${recovery ? `    /// A parse's start (depth 0, nothing past the limit): a parser that runs again (total parsing).
    fn dep_reset(&mut self) { self.bud = ${DEPTH_INIT_RS}; self.room = 0; self.deep_at = -1;${ir.slash ? ' self.tr.conf = 0;' : ''} }
` : ''}    /// The look extent (max_look, peek_end), kept where X: a parser whose extents nothing reads writes
    /// neither, and reads 0.
    ${RS_INLINE}
    #[allow(dead_code)]
    fn look_max(&self) -> usize { if X { self.max_look } else { 0 } }
    ${RS_INLINE}
    #[allow(dead_code)]
    fn peek_last(&self) -> usize { if X { self.peek_end } else { 0 } }
    ${RS_INLINE}
    #[allow(dead_code)]
    fn set_max_look(&mut self, e: usize) { if X { self.max_look = e; } }
    ${RS_INLINE}
    fn set_peek_end(&mut self, e: usize) { if X { self.peek_end = e; } }
    ${RS_INLINE}
    #[allow(dead_code)]
    fn saw(&mut self, e: usize) { if X && e > self.max_look { self.max_look = e; } }
    ${RS_INLINE}
    fn peek(&mut self) -> Tok {
        self.set_peek_end(self.pos + 1);
        self.toks.at(self.pos)
    }
${rsNeed('match_lit_r') || rsNeed('match_tok_r') ? `    ${RS_INLINE}
    fn here(&self) -> Tok { self.toks.at(self.pos) }
` : ''}${rsCursorFns((f) => f === 'back' || (f === 'unread' || f === 'untake') && rsNeed(f))}
${memoMethodsRs(ir)}${recovery || sitesRs() || relexCuts(ir) ? rsCursorFns((f) => f === 'lookEnd' || (f === 'lookReset' && (recovery || sitesRs()))) : ''}${rsNeed('tpl_cooked') ? `
    /// Whether the template piece at off, its lead delimiter lead bytes, has a cooked value (the
    /// span scanner, strict: lex-family.ts tplSpan); a piece without one is recorded.
    /// The offset of the first backslash in the piece's text from off + lead that begins no escape, or -1.
    fn tpl_esc(&self, off: u32, lead: isize) -> isize { _tpl_esc(self.src, off as isize + lead) }
${rsNeed('tpl_far') ? `    #[cold]
    fn tpl_cooked_miss(&mut self, q: isize) -> bool { if self.pos as isize > self.tf { self.tf = self.pos as isize; self.tq = q; } false }
    #[inline]
    fn tpl_cooked(&mut self, off: u32, lead: isize) -> bool {
        let q = self.tpl_esc(off, lead);
        q < 0 || self.tpl_cooked_miss(q)
    }` : `    #[inline]
    fn tpl_cooked(&self, off: u32, lead: isize) -> bool { self.tpl_esc(off, lead) < 0 }`}` : ''}${rsNeed('nud_none') ? `
    /// A NUD that matched nothing, from its commit switch: the state its frame leaves then (prattRule's nudClose).
    ${RS_INLINE}
    fn nud_none(&mut self) -> ${SHAPE_RS ? '(u64, u64)' : rsRuleTy()} { self.capped = false; self.form = 0; self.tail = false; ${SHAPE_RS ? '(0, 0)' : rsNo()} }` : ''}${targetRuntimeRs(ir)}${rebindFns}${candMemoFns}${demandFns}${rsNeed('mark') ? `
    ${RS_INLINE}
    fn mark(&self) -> Mark { Mark { pos: self.pos, sb: self.scratch.len(), ck: self.b.checkpoint() } }
    /// Undo everything since m: the position (as back), the scratch list and the builder.
    ${RS_INLINE}
    fn reset(&mut self, m: Mark) { self.back(m.pos); self.scratch.truncate(m.sb); ${restoreRs('self', 'm.ck')}; }` : ''}${sitesRs() ? siteFnsRs() : ''}
${rsNeed('ahead') ? `    ${RS_INLINE}
    fn ahead(&mut self, k: usize, is: bool) -> bool { in_token_set(k, &self.peek()) == is }
` : ''}${rsNeed('ctx_word') ? `    ${RS_INLINE}
    /// Whether the next token is a word the context in force reserves; outside every context it reads nothing.
    fn ctx_word(&mut self) -> bool { ${ctxWordLids(ir, ids).length ? `self.ctx & ${ctxWordBits(ir)} != 0 && in_ctx_words(self.ctx, &self.peek())` : 'false'} }
` : ''}${rsNeed('second_in') ? `    /// Whether the token after the current one is in token set k (a longest-match candidate's SECOND guard).
    ${RS_INLINE}
    fn second_in(&mut self, k: usize) -> bool {
        let i = self.pos + 1;
        self.saw(i + 1);
        i < self.toks.len() && in_token_set(k, &self.toks[i])
    }
` : ''}${rsNeed('nth_in') ? `    /// Whether the token n after the current one is in token set k (Guard.paths).
    ${RS_INLINE}
    fn nth_in(&mut self, n: usize, k: usize) -> bool {
        let i = self.pos + n;
        self.saw(i + 1);
        i < self.toks.len() && in_token_set(k, &self.toks[i])
    }
` : ''}${rsNeed('pair_in') ? `    /// A pair test (Guard.pairs): when t is in tokenSets[w], the token after it must be in tokenSets[s].
    ${RS_INLINE}
    fn pair_in(&mut self, w: usize, t: &Tok, s: usize) -> bool { !in_token_set(w, t) || self.second_in(s) }
` : ''}    ${RS_INLINE}
    fn off_at(&self, i: usize) -> usize { if i < self.toks.len() { self.toks[i].off as usize } else { 0 } }
    ${RS_INLINE}
    fn push_leaf(&mut self, tt_id: u16, tok_idx: u32, off: u32, end: u32) {
        let _ = self.b.leaf(&mut self.scratch, tt_id, tok_idx, off, end);
    }${rsNeed('push_node') ? `
    /// A call's node appended to the child list, unless the builder kept none for it (present false).
    ${RS_INLINE}
    fn push_node(&mut self, v: Spanned<B::H>) { if B::KEEPS_EVERY_NODE || v.present { self.scratch.push(v.h); } }` : ''}${SHAPE_RS ? `
    ${RS_INLINE}
    fn sh_tag(&mut self, t: i32) -> bool { self.b.tag(&mut self.scratch, t); true }
    /// finish of engine arm A (an accept site's const argument: Builder::finish_arm).
    ${RS_INLINE}
    fn fin<const A: u16>(&mut self, sb: usize, fallback_off: usize, tok_start: usize) -> Spanned<B::H> {
        let (h, _, present) = self.b.finish_arm::<{ A }>(&mut self.scratch, sb, fallback_off as u32, tok_start as u32, self.pos as u32, &self.toks);
        ${rsFinSpanned()}
    }
    /// finish of engine arm A (a Pratt rule's), its value handed over: nothing is pushed.
    ${RS_INLINE}
    fn fin_v<const A: u16>(&mut self, sb: usize, tok_start: usize) -> (u64, u64) {
        let off = self.off_at(tok_start) as u32;
        let (h, _, _) = self.b.finish_arm::<{ A }>(&mut self.scratch, sb, off, tok_start as u32, self.pos as u32, &self.toks);
        self.b.value_of(h)
    }
    /// The value of tokens at..to, left in a slot, where a construct plan reads it.
    #[inline(never)]
    fn put_v(&mut self, w: u64, f: u64, at: usize, to: usize) { let h = self.b.slot_of(w, f, self.toks[at].off, self.toks[to - 1].end); self.scratch.push(h); }${rsNeed('take_v') ? `
    /// The value of the node a rule just left in a slot.
    ${RS_INLINE}
    fn take_v(&mut self) -> (u64, u64) { match self.scratch.pop() { Some(h) => self.b.value_of(h), None => (0, 0) } }` : ''}${rsNeed('take_lit') ? `
    ${RS_INLINE}
    fn take_lit(&mut self, lid: u16) -> Option<Tok> { let t = self.peek(); if t.lid != lid { return None; } self.pos += 1; Some(t) }` : ''}${rsNeed('take_tok') ? `
    ${RS_INLINE}
    fn take_tok(&mut self, kid: u16) -> Option<Tok> { let t = self.peek(); if t.kid != kid { return None; } self.pos += 1; Some(t) }` : ''}${rsNeed('ls_len') ? `
    // The list stack of the arms built from their children's values: its length, words onto it, an attempt undone.
    ${RS_INLINE}
    fn ls_len(&mut self) -> usize { self.b.with(move |a| a.ls.len()) }` : ''}${rsNeed('keep') ? `
    ${RS_INLINE}
    fn keep(&mut self, w: u64) { self.b.with(move |a| a.ls.push(w)) }` : ''}${rsNeed('keep_n') ? `
    ${RS_INLINE}
    fn keep_n<const N: usize>(&mut self, ws: [u64; N]) { self.b.with(move |a| a.ls.extend_from_slice(&ws)) }` : ''}${rsNeed('undo_l') ? `
    fn undo_l(&mut self, m: (usize, (usize, usize), usize)) { self.back(m.0); self.b.restore(m.1); self.b.with(move |a| a.ls.truncate(m.2)); }` : ''}${rsNeed('undo_b') ? `
    ${RS_INLINE}
    fn undo_b(&mut self, m: (usize, (usize, usize))) { self.back(m.0); self.b.restore(m.1); }` : ''}${rsNeed('at_l') ? `
    ${RS_INLINE}
    fn at_l(&mut self) -> (usize, (usize, usize), usize) { (self.pos, self.b.checkpoint(), self.b.with(move |a| a.ls.len())) }` : ''}${rsNeed('at_b') ? `
    ${RS_INLINE}
    fn at_b(&mut self) -> (usize, (usize, usize)) { (self.pos, self.b.checkpoint()) }` : ''}${rsNeed('match_sep') ? `
    /// match_lit, the token left out of the child stack.
    ${RS_INLINE}
    fn match_sep(&mut self, lid: u16) -> bool { let ok = self.peek().lid == lid; if ok { self.pos += 1; } ok }` : ''}
    /// finish of engine arm A, its node pushed (an accept site's hand-over: rsAcceptRs).
    ${RS_INLINE}
    fn fin_push<const A: u16>(&mut self, sb: usize, fallback_off: usize, tok_start: usize) {
        let n = self.scratch.len();
        let (h, _, present) = self.b.finish_arm::<{ A }>(&mut self.scratch, sb, fallback_off as u32, tok_start as u32, self.pos as u32, &self.toks);
        if !present { return; }
        // Where the arm had a child, the node goes in its first child's place, within the length
        // the stack had: no capacity check. SAFETY: sb < n <= capacity, and H is Copy (the slots
        // past the length the finish truncated to are initialized and need no drop).
        if n > sb { unsafe { self.scratch.set_len(sb + 1); *self.scratch.get_unchecked_mut(sb) = h; } } else { self.scratch.push(h); }
    }
    /// A building call run only to recognize: whether it matched, the node it pushed dropped (rsDropRs).
    ${RS_INLINE}
    fn rec_built(&mut self, f: fn(&mut Self) -> bool) -> bool { let sb = self.scratch.len(); let ok = f(self); self.scratch.truncate(sb); ok }
    /// An rd rule's longest-match close: its best node pushed; whether there is one (rsBestRs).
    ${RS_INLINE}
    fn push_best(&mut self, best: Option<Spanned<B::H>>) -> bool {
        match best { Some(n) => { if n.present { self.scratch.push(n.h); } true } None => false }
    }
    /// The entry rule's node, popped from the stack it was pushed on, as the root reads take it.
    fn parse_root(&mut self) -> Option<Spanned<B::H>> {
        let sb = self.scratch.len();
        if !self.parse_${ir.entry}() { return None; }
        let present = self.scratch.len() > sb;
        Some(${rsSpanned('if present { self.scratch.pop().unwrap() } else { B::dummy_h() }', '0', 'present')})
    }` : ''}
    ${RS_INLINE}
    fn finish(&mut self, rule_id: u16, sb: usize, fallback_off: usize, tok_start: usize) -> Spanned<B::H> {
        let (h, _, present) = self.b.finish(
            &mut self.scratch, sb, rule_id, fallback_off as u32, tok_start as u32, self.pos as u32, &self.toks,
        );
        ${rsFinSpanned()}
    }
${rsNeed('head_leaf_text') ? `    ${RS_INLINE}
    fn head_leaf_text(&self, ${SHAPE_RS ? 'at: usize' : 'f: &Spanned<B::H>'}) -> &'a str {
        ${SHAPE_RS ? `// (the typed build: of the value that starts at token \`at\`)
        let (a, b) = match self.toks.get(at) { Some(t) => (t.off, t.end), None => return "" };` : `if !f.present { return ""; }
        let (a, b) = self.b.head_span(f.h, &self.toks);`}
        let a = a as usize; let b = b as usize;
        if a <= b && b <= self.src.len() { &self.src[a..b] } else { "" }
    }
` : ''}${markupRuntimeRs(ir, ids, shared)}${rsNeed('nll_blocked') ? `    ${RS_INLINE}
    fn nll_blocked(&self, words: &[&str], left: ${SHAPE_RS ? 'usize' : '&Spanned<B::H>'}) -> bool {
        let h = self.head_leaf_text(left); words.iter().any(|w| *w == h)
    }
` : ''}${rsNeed('match_lit') ? `    ${RS_INLINE}
    fn match_lit(&mut self, lid: u16) -> bool {
        let t = self.peek();
        if t.lid != lid { return false; }
        self.push_leaf(if lid >= LID_KW { ${ttIdOf(ar, '$keyword')} } else { ${punctId} }, self.pos as u32, t.off, t.end); self.pos += 1;
        true
    }
` : ''}${rsNeed('match_comp') ? `    /// Match a composite '>'-led literal (a lookahead operand; never a tree leaf).
    ${RS_INLINE}
    fn match_comp(&mut self, lid: u16) -> bool {
        self.set_peek_end(self.pos + 1);
        if self.pos >= self.toks.len() { return false; }   // (gt_op reads the list from pos)
        let (c, n, _) = gt_op(&self.toks, self.pos);
${compLeadLids(ids).length > 0 ? `        // (the composite read examined the token after it, matched or not: TS's _opLid)
        if ${rsLeadEq(ids, 'self.toks[self.pos].lid')} { self.saw(self.pos + n + 1); }
` : ''}        if c != lid { return false; }
${compLeadLids(ids).length > 0 ? '' : `        self.saw(self.pos + n + 1);
`}        self.pos += n;
        true
    }
` : ''}${rsNeed('op_read') ? `    /// The binary operator read at pos (t = toks[pos]): its lid, token count and end offset. A '>'
    /// read counts the tokens it inspected toward max_look.
    ${RS_INLINE}
    fn op_read(&mut self, t: Tok) -> (u16, usize, u32) {
        if ${rsLeadNe(ids, 't.lid')} { return (t.lid, 1, t.end); }
        let r = gt_op(&self.toks, self.pos);
        self.saw(self.pos + r.1 + 1);
        r
    }
` : ''}${rsNeed('match_tok') ? `    ${RS_INLINE}
    /// A token kind's leaf type id is its kid (ArenaIdPlan: TT_NAMES starts with the kids).
    fn match_tok(&mut self, kid: u16) -> bool {
        let t = self.peek();
        if t.kid != kid { return false; }
        self.push_leaf(kid, self.pos as u32, t.off, t.end); self.pos += 1;
        true
    }
` : ''}${rsNeed('call_rule') ? `    ${RS_INLINE}
    fn call_rule(&mut self, f: fn(&mut Self) -> ${rsRuleTy()}) -> bool {${SHAPE_RS ? `
        f(self)` : `
        match f(self) {
            Some(fr) => { if fr.present { self.scratch.push(fr.h); } true }
            None => false
        }`}
    }
` : ''}${rsNeed('star') ? `    ${RS_INLINE}
    fn star(&mut self, once: fn(&mut Self) -> bool) -> bool {
        loop {
            let m = self.mark();
            if !once(self) { ${wentRs(true, 'self', 'm.pos')}self.reset(m); break; }
        }
        true
    }
` : ''}${rsNeed('opt') ? `    ${RS_INLINE}
    fn opt(&mut self, body: fn(&mut Self) -> bool) -> bool {
        let m = self.mark();
        if !body(self) { ${wentRs(true, 'self', 'm.pos')}self.reset(m); }
        true
    }
` : ''}${rsNeed('sep_by') ? `    ${RS_INLINE}
    fn sep_by(&mut self, elem: fn(&mut Self) -> bool, delim: u16) -> bool {
        let m0 = self.mark();
        if !elem(self) { ${wentRs(true, 'self', 'm0.pos')}self.reset(m0); return true; }
        loop {
            if !self.match_lit(delim) { break; } // a failed delimiter match changes nothing: no mark before it
            let m2 = self.mark();
            if !elem(self) { ${wentRs(true, 'self', 'm2.pos')}self.reset(m2); break; }
        }
        true
    }
` : ''}${rsNeed('star_in') ? `    // The guarded forms: the body is attempted only where the next token is in tokenSets[k]. Out of
    // line and generic over the body, so each site is its own small function with the body inlined.
    #[inline(never)]
    fn star_in<F: Fn(&mut Self) -> bool>(&mut self, k: usize, once: F) -> bool {
        while self.ahead(k, true) {
            let m = self.mark();
            if !once(self) { ${wentRs(true, 'self', 'm.pos')}self.reset(m); break; }
        }
        true
    }
` : ''}${rsNeed('opt_out') ? `    // The attempt of a guarded opt / sep whose guard the caller tested: out of line, per site.
    #[inline(never)]
    fn opt_out<F: Fn(&mut Self) -> bool>(&mut self, body: F) -> bool {
        let m = self.mark(); if !body(self) { ${wentRs(true, 'self', 'm.pos')}self.reset(m); } true
    }
` : ''}${rsNeed('sep_by_out') ? `    #[inline(never)]
    fn sep_by_out<F: Fn(&mut Self) -> bool>(&mut self, elem: F, delim: u16) -> bool {
        let m0 = self.mark();
        if !elem(self) { ${wentRs(true, 'self', 'm0.pos')}self.reset(m0); return true; }
        loop {
            if !self.match_lit(delim) { break; } // a failed delimiter match changes nothing: no mark before it
            let m2 = self.mark();
            if !elem(self) { ${wentRs(true, 'self', 'm2.pos')}self.reset(m2); break; }
        }
        true
    }
` : ''}${rsNeed('opt_out_r') ? `    #[inline(never)]
    fn opt_out_r<F: Fn(&mut Self) -> bool>(&mut self, body: F) -> bool {
        let sp = self.pos; if !body(self) { ${wentRs(true, 'self', 'sp')}self.back(sp); } true
    }
` : ''}${rsNeed('sep_by_out_r') ? `    #[inline(never)]
    fn sep_by_out_r<F: Fn(&mut Self) -> bool>(&mut self, elem: F, delim: u16) -> bool {
        let sp0 = self.pos;
        if !elem(self) { ${wentRs(true, 'self', 'sp0')}self.back(sp0); return true; }
        loop {
            if !self.match_lit_r(delim) { break; } // a failed delimiter match changes nothing: no mark before it
            let sp2 = self.pos;
            if !elem(self) { ${wentRs(true, 'self', 'sp2')}self.back(sp2); break; }
        }
        true
    }
` : ''}${rsNeed('star_in_r') ? `    #[inline(never)]
    fn star_in_r<F: Fn(&mut Self) -> bool>(&mut self, k: usize, once: F) -> bool {
        while self.ahead(k, true) { let sp = self.pos; if !once(self) { ${wentRs(true, 'self', 'sp')}self.back(sp); break; } }
        true
    }
` : ''}${rsNeed('star_c') ? `    // A clean body (Step.clean) leaves no trace when it fails: no mark, nothing to undo; the same
    // code builds or recognizes (the body is the form's own), except a delimiter's match.
    ${RS_INLINE}
    fn star_c(&mut self, once: fn(&mut Self) -> bool) -> bool { while once(self) {} true }
` : ''}${rsNeed('opt_c') ? `    ${RS_INLINE}
    fn opt_c(&mut self, body: fn(&mut Self) -> bool) -> bool { body(self); true }
` : ''}${rsNeed('sep_by_c') ? `    ${RS_INLINE}
    fn sep_by_c(&mut self, elem: fn(&mut Self) -> bool, delim: u16) -> bool {
        if elem(self) { while self.match_lit(delim) && elem(self) {} }
        true
    }
` : ''}${rsNeed('sep_by_c_r') ? `    ${RS_INLINE}
    fn sep_by_c_r(&mut self, elem: fn(&mut Self) -> bool, delim: u16) -> bool {
        if elem(self) { while self.match_lit_r(delim) && elem(self) {} }
        true
    }
` : ''}${rsNeed('star_in_c') ? `    #[inline(never)]
    fn star_in_c<F: Fn(&mut Self) -> bool>(&mut self, k: usize, once: F) -> bool {
        while self.ahead(k, true) && once(self) {}
        true
    }
` : ''}${rsNeed('opt_out_c') ? `    #[inline(never)]
    fn opt_out_c<F: Fn(&mut Self) -> bool>(&mut self, body: F) -> bool { body(self); true }
` : ''}${rsNeed('sep_by_out_c') ? `    #[inline(never)]
    fn sep_by_out_c<F: Fn(&mut Self) -> bool>(&mut self, elem: F, delim: u16) -> bool {
        if elem(self) { while self.match_lit(delim) && elem(self) {} }
        true
    }
` : ''}${rsNeed('sep_by_out_c_r') ? `    #[inline(never)]
    fn sep_by_out_c_r<F: Fn(&mut Self) -> bool>(&mut self, elem: F, delim: u16) -> bool {
        if elem(self) { while self.match_lit_r(delim) && elem(self) {} }
        true
    }
` : ''}${rsNeed('alt_lit') ? `    ${RS_INLINE}
    fn alt_lit(&mut self, lids: &[u16]) -> bool {
        for lid in lids { if self.match_lit(*lid) { return true; } }
        false
    }
` : ''}${rsNeed('star_l') ? `    // A body that fails with leaves only (Step.leaves) changes nothing but the position and the
    // scratch list when it fails: its mark is those two, with no builder checkpoint.
    ${RS_INLINE}
    fn star_l(&mut self, once: fn(&mut Self) -> bool) -> bool {
        loop { let sp = self.pos; let sb = self.scratch.len(); if !once(self) { self.back(sp); self.scratch.truncate(sb); break; } }
        true
    }
` : ''}${rsNeed('opt_l') ? `    ${RS_INLINE}
    fn opt_l(&mut self, body: fn(&mut Self) -> bool) -> bool {
        let sp = self.pos; let sb = self.scratch.len(); if !body(self) { self.back(sp); self.scratch.truncate(sb); } true
    }
` : ''}${rsNeed('sep_by_l') ? `    ${RS_INLINE}
    fn sep_by_l(&mut self, elem: fn(&mut Self) -> bool, delim: u16) -> bool {
        let sp0 = self.pos; let sb0 = self.scratch.len();
        if !elem(self) { self.back(sp0); self.scratch.truncate(sb0); return true; }
        loop {
            if !self.match_lit(delim) { break; } // a failed delimiter match changes nothing: no mark before it
            let sp2 = self.pos; let sb2 = self.scratch.len();
            if !elem(self) { self.back(sp2); self.scratch.truncate(sb2); break; }
        }
        true
    }
` : ''}${rsNeed('star_in_l') ? `    #[inline(never)]
    fn star_in_l<F: Fn(&mut Self) -> bool>(&mut self, k: usize, once: F) -> bool {
        while self.ahead(k, true) { let sp = self.pos; let sb = self.scratch.len(); if !once(self) { self.back(sp); self.scratch.truncate(sb); break; } }
        true
    }
` : ''}${rsNeed('opt_out_l') ? `    #[inline(never)]
    fn opt_out_l<F: Fn(&mut Self) -> bool>(&mut self, body: F) -> bool {
        let sp = self.pos; let sb = self.scratch.len(); if !body(self) { self.back(sp); self.scratch.truncate(sb); } true
    }
` : ''}${rsNeed('sep_by_out_l') ? `    #[inline(never)]
    fn sep_by_out_l<F: Fn(&mut Self) -> bool>(&mut self, elem: F, delim: u16) -> bool {
        let sp0 = self.pos; let sb0 = self.scratch.len();
        if !elem(self) { self.back(sp0); self.scratch.truncate(sb0); return true; }
        loop {
            if !self.match_lit(delim) { break; } // a failed delimiter match changes nothing: no mark before it
            let sp2 = self.pos; let sb2 = self.scratch.len();
            if !elem(self) { self.back(sp2); self.scratch.truncate(sb2); break; }
        }
        true
    }
` : ''}    // The recognize forms (ParserIR.forms): the same tokens examined, nothing built.
${rsCursorFns((f) => ((f === 'matchLitR' || f === 'matchTokR' || f === 'adjacent' || f === 'follow' || f === 'closeAt' || f === 'closesBefore' || f === 'bmScan' || f === 'cutAt') && rsNeed(snake(f))) || ((f === 'slashIn' || f === 'slashFrom' || f === 'slashSeek') && rsNeed('sl')), true)}${PLACE ? placeCellsRs(ir, ids) : ''}${rsNeed('follow_in') ? `    /// Whether token i is in token set k (the bracket check's follow, cursor.algo.ts).
    ${RS_INLINE}
    fn follow_in(&self, k: isize, i: usize) -> bool { in_token_set(k as usize, &self.toks[i]) }
` : ''}${rsNeed('bm_at') ? `    /// The bracket matches' cells (cursor.algo.ts bm_at); a document's parser is given its document's (bm_open).
    ${RS_INLINE}
    fn bm_at(&self, i: usize) -> isize { if i < self.bm.len() { self.bm[i] as isize } else { 0 } }
    ${RS_INLINE}
    fn bm_put(&mut self, i: usize, v: isize) {
        if i >= self.bm.len() { self.bm_grow(i); }
        if self.bm[i] == 0 { self.bm_log.push(i as u32); }
        self.bm[i] = v as i32;
    }
    #[cold]
    #[inline(never)]
    fn bm_grow(&mut self, i: usize) {
        let n = (i + 1).max(self.toks.len()).max(2 * self.bm.len());
        if self.bm.is_empty() { self.bm = vec![0; n]; } else { self.bm.resize(n, 0); }
    }
    fn bm_none_ok(&self) -> bool { self.toks.len() <= self.bm_none }
    fn bm_none_set(&mut self) { if self.toks.len() < self.bm_none { self.bm_none = self.toks.len(); } }
` : ''}${rsNeed('sl') ? `    ${RS_INLINE}
    fn sl_at(&self, k: isize) -> usize { self.tr.sl[k as usize] as usize }
    fn sl_has(&self) -> bool { self.tr.sl_ok }
    fn slash_tok(&self, i: usize) -> bool {
        let toks = &self.toks;${hasRebind(ir) ? ' let cf = &self.tr.cf;' : ''}
        let at = |k: usize| ${hasRebind(ir) ? 'if k < toks.len() { &toks[k] } else { &cf[k - toks.len()] }' : '&toks[k]'};
        let t = at(i);
        ${slashTokTest(ir, ids, { tok: (k, f) => (k === 0 ? `t.${f}` : `at(i - ${k}).${f}`), eq: '==', room: 'i > 2', guess: `${shared.elementFn('guess')}(self.src, t.off as isize).0 > 0` })}
    }
    fn sl_len(&mut self) -> isize {
        if !self.tr.sl_ok {
            self.tr.sl.clear(); self.tr.sl_ok = true;
            for i in 0..self.toks.len()${hasRebind(ir) ? ' + self.tr.cf.len()' : ''} { if self.slash_tok(i) { self.tr.sl.push(i as u32); } }
        }
        self.tr.sl.len() as isize
    }
` : ''}${ir.slash ? trailRuntimeRs(ir, recovery, shared.elementFn('guess')) : ''}${rsNeed('star_r') ? `    ${RS_INLINE}
    fn star_r(&mut self, once: fn(&mut Self) -> bool) -> bool {
        loop { let sp = self.pos; if !once(self) { ${wentRs(true, 'self', 'sp')}self.back(sp); break; } }
        true
    }
` : ''}${rsNeed('opt_r') ? `    ${RS_INLINE}
    fn opt_r(&mut self, body: fn(&mut Self) -> bool) -> bool {
        let sp = self.pos; if !body(self) { ${wentRs(true, 'self', 'sp')}self.back(sp); } true
    }
` : ''}${rsNeed('sep_by_r') ? `    ${RS_INLINE}
    fn sep_by_r(&mut self, elem: fn(&mut Self) -> bool, delim: u16) -> bool {
        let sp0 = self.pos;
        if !elem(self) { ${wentRs(true, 'self', 'sp0')}self.back(sp0); return true; }
        loop {
            if !self.match_lit_r(delim) { break; } // a failed delimiter match changes nothing: no mark before it
            let sp2 = self.pos;
            if !elem(self) { ${wentRs(true, 'self', 'sp2')}self.back(sp2); break; }
        }
        true
    }
` : ''}${rsNeed('alt_lit_r') ? `    ${RS_INLINE}
    fn alt_lit_r(&mut self, lids: &[u16]) -> bool {
        for lid in lids { if self.match_lit_r(*lid) { return true; } }
        false
    }
` : ''}
${matchTemplate}${lookSharedFns}${ENTRIES_RS ? entryRootRs(ir) : ''}${ruleFns}
}
`;
}

function emitParseWithHelpers(ir: ParserIR): string {
  return `
// Inlined: built in the caller's frame, so the parser is never moved.
${GOALS_RS ? goalsRs(ir) : ''}${ENTRIES_RS ? entriesRs(ir) : ''}${RS_INLINE}
fn parse_begin<'x, ${rsLt()}B: Builder + Default, const X: bool>(${rsLt() ? "src: &'a str, " : ''}b: &'x mut B${G(', gw: u8')}) -> ParseGuard<'x, ${rsLt()}B, X> {
    // A builder that parsed before is reused: its token buffer, arena and workspace are emptied
    // (capacity kept), so nothing of the previous parse stays reachable and nothing is allocated
    // again. The guard hands them back to the builder when the parse ends, also by a panic (input
    // the lexer cannot tokenize), so a rejected parse does not cost the next one its buffers
    // (except the lexer's two small stacks after a lexer panic: see LexStacks).
    let toks = b.toks_mut().map(std::mem::take).unwrap_or_default();
    let ${rsNeed('bm_at') || cfmStays() || lexReadsGoal(ir) ? 'mut ' : ''}ws = b.workspace_mut().map(std::mem::take).unwrap_or_default();${lexReadsGoal(ir) ? '\n    ws.lex.gw = gw;' : ''}
    b.restore((0, 0));
    let owned = std::mem::take(b);
    ${rsNeed('cfm') ? 'let mut g = ' : ''}ParseGuard { home: b, lex: ws.lex, p: Parser { toks: Toks::buffer(toks), pos: 0, max_look: 0, peek_end: 0,${placeInitRs(ir)}${rsPrattInit(ir)}${rsParserInit('src', rsNeed('bm_at') || rsNeed('cfm') ? 'ws' : null, 'gw')} b: owned, scratch: ws.scratch } }${rsNeed('cfm') ? ';\n    g.p.cfm_open();\n    g' : ''}
}

/// The tree of src, built with b: its root's handle, or the error of a text the grammar does not derive.
${rsCstPub()}fn parse_with<'a, B: Builder + Default>(src: &'a str, b: &mut B) -> Result<B::H, SyntaxError> {${G(` parse_with_goal(src, b, None) }
/// parse_with of a parse that begins in \`goal\`.
${rsCstPub()}fn parse_with_goal<'a, B: Builder + Default>(src: &'a str, b: &mut B, goal: Option<Goal>) -> Result<B::H, SyntaxError> {`)}${EN(` parse_with_entry(src, b, Entry::default()${G(', goal')}) }
/// parse_with of a text that is one rule \`entry\`${G(' (a parse that begins in \`goal\`)')}. A document is always the grammar's entry.
${rsCstPub()}fn parse_with_entry<'a, B: Builder + Default>(src: &'a str, b: &mut B, entry: Entry${G(', goal: Option<Goal>')}) -> Result<B::H, SyntaxError> {`)}
    // (nothing reads a plain parse's look extent: Parser's X)
    let mut g = parse_begin::<B, false>(${rsLt() ? 'src, ' : ''}b${G(', goal_word(goal)')});
${ir.noteEscapes ? '    _ESC.with(|c| c.set(false));\n' : ''}    let (p, lex) = (&mut g.p, &mut g.lex);
    ${SLASH_RS ? `let e = p.toks.edit(|t| lex_into(src, t, lex));
    std::mem::swap(&mut p.tr, &mut lex.tr);
    p.tr.lx_e = e;` : 'if let Some(e) = p.toks.edit(|t| lex_into(src, t, lex)) { return Err(lex_error(src, e)); }'}${ir.noteEscapes ? '\n    p.b.lexed();' : ''}
    p.scratch.clear();
${ir.calls ? '    p.cfm_may();\n' : ''}${PLACE ? EN('    p.began = entry;\n') : ''}    let r = p.${EN('parse_entry(entry)', `${rsRootCall(ir)}()`)};
    p.verdict(src, r)
}

/// Returns a parse's buffers to the builder parse_with took them from, when the parse ends.
struct ParseGuard<'x, ${rsLt()}B: Builder + Default, const X: bool> { home: &'x mut B, lex: LexStacks, p: Parser<${rsLt()}B, X> }
impl<'x, ${rsLt()}B: Builder + Default, const X: bool> Drop for ParseGuard<'x, ${rsLt()}B, X> {
    fn drop(&mut self) {
        *self.home = std::mem::take(&mut self.p.b);
        if let Some(t) = self.home.toks_mut() { *t = self.p.toks.take(); }
        if let Some(w) = self.home.workspace_mut() {
            w.scratch = std::mem::take(&mut self.p.scratch);
            ${SLASH_RS ? 'self.lex.tr = self.p.tr.open();\n            ' : ''}w.lex = std::mem::take(&mut self.lex);${rsNeed('bm_at') ? `
            w.bm = std::mem::take(&mut self.p.bm); w.bm_log = std::mem::take(&mut self.p.bm_log);` : ''}${cfmStays() ? `
            w.cfm = std::mem::take(&mut self.p.cfm);` : ''}
        }
    }
}

${SHAPE_RS ? '' : `/// What a handle of a tree stands for: \`b.cst(root)\`, b the builder the text was parsed with.
#[derive(Clone, Copy)]
pub enum Cst<'t> { Node(CstNode<'t>), Leaf(CstLeaf) }
/// A node of the tree: its rule, where it begins and ends in the text (bytes), its children in order.
#[derive(Clone, Copy)]
pub struct CstNode<'t> { tree: CstTree<'t>, rule: u16, off: u32, end: u32, kids: &'t [i32] }
/// A leaf of the tree: a token, or the operator that two or more \`>\` and \`=\` make.
#[derive(Clone, Copy)]
pub struct CstLeaf { tt: u8, off: u32, end: u32 }
#[derive(Clone, Copy)]
enum CstTree<'t> { Full(&'t CstBuilder), Slim(&'t SlimBuilder) }
impl<'t> CstTree<'t> {
    #[inline]
    fn at(self, h: i32) -> Cst<'t> {
        let (off, end) = match self { CstTree::Full(b) => b.span_of(h, &b.toks), CstTree::Slim(b) => b.span_of(h, &b.toks) };
        if h < 0 { return Cst::Leaf(CstLeaf { tt: decode_leaf(h).1, off, end }); }
        let (n, kids) = match self { CstTree::Full(b) => (&b.nodes[h as usize], &b.kids), CstTree::Slim(b) => (&b.nodes[h as usize].n, &b.kids) };
        let from = if n.kid_count == 0 { 0 } else { n.kid_start as usize };
        Cst::Node(CstNode { tree: self, rule: n.rule_id, off, end, kids: &kids[from..from + n.kid_count as usize] })
    }
}
impl<'t> CstNode<'t> {
    #[inline]
    pub fn rule(self) -> &'static str { RULE_NAMES[self.rule as usize] }
    #[inline]
    pub fn children(self) -> impl DoubleEndedIterator<Item = Cst<'t>> + ExactSizeIterator + 't {
        self.kids.iter().map(move |&h| self.tree.at(h))
    }
    #[inline]
    pub fn offset(self) -> u32 { self.off }
    #[inline]
    pub fn end(self) -> u32 { self.end }
}
impl CstLeaf {
    #[inline]
    pub fn token_type(self) -> &'static str { TT_NAMES[self.tt as usize] }
    #[inline]
    pub fn offset(self) -> u32 { self.off }
    #[inline]
    pub fn end(self) -> u32 { self.end }
}
impl CstBuilder {
    /// The tree at a handle of the last parse with this builder (its root, or a document's root_handle).
    #[inline]
    pub fn cst(&self, h: i32) -> Cst<'_> { CstTree::Full(self).at(h) }
}
impl SlimBuilder {
    /// The tree at a handle of the last parse with this builder.
    #[inline]
    pub fn cst(&self, h: i32) -> Cst<'_> { CstTree::Slim(self).at(h) }
}

pub fn cst_json_with(b: &CstBuilder, root: i32) -> String {
    let mut out = String::new();
    write_json_arena(&b.nodes, &b.kids, &b.toks, root, &mut out);
    out
}

pub fn slim_json_with(b: &SlimBuilder, root: i32) -> String {
    let mut out = String::new();
    let nodes: Vec<Node> = b.nodes.iter().map(|x| x.n).collect();
    JsonWalk { nodes: &nodes, slim: &b.nodes, kids: &b.kids, toks: &b.toks, out: &mut out, st: Vec::new() }.ar_json(root as isize);
    out
}
`}`;
}

const RS_ELEM: Record<Exclude<ListTy, `recs_${string}`>, string> = { metas: 'AlignMeta', toks: 'Tok', bools: 'bool', depths: 'i64', ints: 'isize', cells: 'isize', idxs: 'u32', edits: 'Edit' };
const RS_SCALAR: Record<string, string> = { int: 'isize', lid: 'u16', depth: 'i64', pos: 'u32', idx: 'usize', byte: 'u8', bool: 'bool', meta: 'AlignMeta', tok: 'Tok' };
const RS_TOK: Record<TokInt, string> = { off: 'u32', end: 'u32', kid: 'u16', lid: 'u16', fl: 'u8' };
const RS_MK: Record<keyof MkMeta, string> = { fd: 'u32', pd: 'u32', lc: 'bool', lb: 'bool', hd: 'bool', td: 'u32' };
// Operator spelling and binding strength; unary is 90, a negative literal 7, an `as` cast 8
// (bare as an argument or index, parenthesized as an operand, where `x as T < y` reads as generics).
const RS_OPS: Record<BinOp, [string, number]> = {
  band: ['&', 0], bor: ['|', 0],
  or: ['||', 1], and: ['&&', 2], eq: ['==', 3], ne: ['!=', 3], lt: ['<', 4], ult: ['<', 4], le: ['<=', 4], gt: ['>', 4], ge: ['>=', 4], shr: ['>>', 5], shl: ['<<', 5], add: ['+', 6], sub: ['-', 6],
};
const RS_CAST = 8;
const RS_IND = '    ';
const snake = (s: string): string => s.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase());
// The Rust keywords (strict, 2018+ and reserved, edition 2024 `gen` included): no name of ours or a
// grammar's may be printed as an identifier as it is.
export const RS_KEYWORDS = new Set(['as', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while', 'async', 'await', 'dyn', 'abstract', 'become', 'box', 'do', 'final', 'macro', 'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try', 'gen']);
// The one place a Rust identifier is made from a name: a keyword is a raw identifier (`r#fn`), except the four that cannot be raw (`self`, `Self`, `crate`, `super`), which take a `_` suffix.
export const rsIdent = (n: string): string => (!RS_KEYWORDS.has(n) ? n : n === 'self' || n === 'Self' || n === 'crate' || n === 'super' ? `${n}_` : `r#${n}`);
const rsWrap = (r: R, min: number): string => (r.prec < min ? `(${r.c})` : r.c);
const rsBlock = (lines: string[]): string[] => lines.map((l) => RS_IND + l);

// The cursor family's methods (cursor.algo.ts) `only` admits, inside the Parser impl.
const rsCursorFns = (only: (f: string) => boolean, nl = false): string => {
  const t = emitCursorFamily(rustLowering, only, rsNeed('sl'), true, PLACE, false);
  return t ? t.split('\n').map((l) => (l ? `    ${l}` : l)).join('\n') + (nl ? '\n' : '') : '';
};
// Shared-algorithm lowering: snake_case, `as` casts, owned String/Vec vs borrowed &str/&[T].
// Lists without an exact capacity grow as they are pushed to. Exact capacities are kept.
const rustLowering: Lowering = {
  leafToks: LEAF_TOKS,
  logParam: true,
  // cfm_n is the store's (CfmStore::n), not the Parser's: the store moves from Parser to Parser (a
  // workspace, a Doc), and the next run's cfm_open must see the records the last one kept.
  // `parse`: the parse the recovery interpreter drives (`p`); the trail's fields and the row table's are structs of their own.
// The look extent is kept where the parser's X says so (look_max); the recovery interpreter drives one that keeps it.
  engineSet: (f, parse, v) => (!parse && (f === 'max_look' || f === 'peek_end') ? [`if X { self.${f} = ${v}; }`] : null),
  engine: (f, parse) => !parse && (f === 'max_look' || f === 'peek_end') ? `self.${f === 'max_look' ? 'look_max' : 'peek_last'}()` : `self.${parse ? 'p.' : ''}${f === 'cfm_n' ? 'cfm.n' : f === 'sl_lo' || f === 'sl_hi' || f === 'sl_ran' || f === 'conf' ? `tr.${f}` : f === 'rec' || f === 'tn' || f === 'rb' ? `st.${f}` : f}`,
  units: UNITS,
  ident: (n) => rsIdent(snake(n)),
  num: { int: 'isize', lid: 'u16', depth: 'i64', pos: 'u32', idx: 'usize', byte: 'u8' },
  type: (t, role, owned) => {
    if (isValTy(t)) return 'W';
    // a value list under construction: its start on the builder's list stack (rust-shape.ts vNewList)
    if (isValList(t)) return 'usize';
    if (isList(t)) {
      const el = isRecList(t) ? recName(t) : RS_ELEM[t];
      if (t === 'idxs') return 'Trail';   // (relex-family.ts: a whole lex's slash tokens, which the document's parse takes)
      return role === 'param' ? `&[${el}]` : `Vec<${el}>`;
    }
    if (isRec(t)) return recName(t);
    if (isOpt(t)) return `Option<${recName(t)}>`;
    if (t === 'str') return role === 'param' || !owned ? '&str' : 'String';
    if (t === 'edit') return '&Edit';
    if (t === 'log') return 'Option<&mut Trail>';
    return RS_SCALAR[t];
  },
  cast: (_cx, r, nat) => ({ ...r, c: `${rsWrap(r, ATOM)} as ${nat}`, nat, prec: RS_CAST }),
  owns: true,
  borrowStr: (r) => (!r.owned ? r.c : /^\w+$/.test(r.c) ? `${r.c}.as_str()` : `(${r.c}).as_str()`),
  borrowList: (r) => (r.owned ? `&${r.c}` : r.c),
  borrowVal: (r) => `&${r.c}`,
  // A lent string local is a Cow: borrowed from its initial value until a String the function made is assigned.
  lent: {
    init: (r) => `std::borrow::Cow::Borrowed(${rustLowering.borrowStr!(r)})`,
    set: (r) => (r.owned ? `std::borrow::Cow::Owned(${r.c})` : `std::borrow::Cow::Borrowed(${r.c})`),
    read: (id) => ({ c: `&*${id}`, prec: 90 }),
    into: (id) => `${id}.into_owned()`,
  },
  // Rust spelling: the table is built from its ranges by a const block, evaluated at compile time
  // (the same [bool; 256] constant as its 256 literals, a tenth of their bytes); a cold table
  // (tested off the hot path) is a 128-bit mask, a shift and a mask per test.
  charSet: (name, rs, cold) => cold ? `const ${name.toUpperCase()}: [u64; 2] = [${unitMask(rs, 0)}, ${unitMask(rs, 64)}];` : `const ${name.toUpperCase()}: [bool; 256] = { let r: &[(usize, usize)] = &[${rs.map(([lo, hi]) => `(${lo}, ${hi})`).join(', ')}]; let mut a = [false; 256]; let mut i = 0; while i < r.len() { let mut c = r[i].0; while c <= r[i].1 { a[c] = true; c += 1; } i += 1; } a };`,
  // Four bytes per round: one table test each, and one bounds test per round instead of per byte.
  runEndFn: `/// The end of the run of bytes in \`set\` from i: the first j >= i at which b ends or b[j] is not in it.
${RS_INLINE}
fn lex_run_end(b: &[u8], mut i: usize, set: &[bool; 256]) -> usize {
    while let Some(w) = b.get(i..i + 4) {
        if !set[w[0] as usize] { return i; }
        if !set[w[1] as usize] { return i + 1; }
        if !set[w[2] as usize] { return i + 2; }
        if !set[w[3] as usize] { return i + 3; }
        i += 4;
    }
    while i < b.len() && set[b[i] as usize] { i += 1; }
    i
}`,
  // Eight bytes per round test for the literal's first byte (a zero-byte mask of the word XOR that
  // byte: its lowest flagged byte is the first match); a match is then compared whole.
  findFn: `/// Where lit next occurs in b from i: the first j >= i at which b has it, or b.len().
#[inline(never)]
fn lex_find(b: &[u8], mut i: usize, lit: &[u8]) -> usize {
    const L: u64 = 0x0101_0101_0101_0101;
    let k = L * lit[0] as u64;
    loop {
        match b.get(i..i + 8) {
            Some(w) => {
                let v = u64::from_le_bytes([w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7]]) ^ k;
                let m = v.wrapping_sub(L) & !v & (L << 7);
                if m == 0 { i += 8; continue; }
                i += (m.trailing_zeros() >> 3) as usize;
            }
            None => {
                while i < b.len() && b[i] != lit[0] { i += 1; }
                if i == b.len() { return i; }
            }
        }
        if b[i..].starts_with(lit) { return i; }
        i += 1;
    }
}`,
  // Eight bytes per round: each test of the stop plan flags the bytes that may begin a stop (a
  // zero-byte mask of the word XOR a byte, or the bytes below a bound), ORed; each flagged byte, in
  // order, is then confirmed, without reading the word again.
  findAnyFn: (stops) => {
    const { masks, one, wide } = stopBytes(stops);
    const hex = (b: number) => `0x${b.toString(16).toUpperCase().padStart(2, '0')}`;
    const lets: string[] = [], terms: string[] = [];
    masks.forEach((m, k) => {
      if ('below' in m) terms.push(`(v.wrapping_sub(L * ${hex(m.below)}) & !v)`);
      else { lets.push(`let x${k} = v ^ (L * ${hex(m.eq)});`); terms.push(`(x${k}.wrapping_sub(L) & !x${k})`); }
    });
    const at = (j: string) => [
      ...one.map((b) => `b[${j}] == ${hex(b)}`),
      ...wide.map((w) => `(b[${j}..].starts_with(&[${w.head.map(hex).join(', ')}]) && matches!(b.get(${j} + ${w.head.length}), Some(&(${w.last.map(hex).join(' | ')}))))`),
    ].join(' || ');
    return `/// Where the next of ${stops.map((c) => `U+${c.toString(16).toUpperCase().padStart(4, '0')}`).join(', ')} is in b from i: the index of its first byte, or b.len().
#[inline(never)]
fn ${findAnyName(stops)}(b: &[u8], mut i: usize) -> usize {
    const L: u64 = 0x0101_0101_0101_0101;
    while let Some(w) = b.get(i..i + 8) {
        let v = u64::from_le_bytes([w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7]]);
        ${lets.join('\n        ')}
        let mut m = (${terms.join(' | ')}) & (L << 7);
        while m != 0 {
            let j = i + (m.trailing_zeros() >> 3) as usize;
            if ${at('j')} { return j; }
            m &= m - 1;
        }
        i += 8;
    }
    while i < b.len() {
        if ${at('i')} { return i; }
        i += 1;
    }
    i
}`;
  },
  expr: {
    literal: (v) => ({ c: typeof v === 'string' ? JSON.stringify(v) : String(v), prec: typeof v === 'number' && v < 0 ? 7 : ATOM }),
    not: (r) => ({ c: `!${rsWrap(r, ATOM)}`, prec: 90 }),
    bin: (op, a, b) => {
      // (unsigned: each side cast, whole)
      if (op === 'ult') { const u = (c: string) => `((${c}) as usize)`; return { c: `${u(a.c)} < ${u(b.c)}`, prec: 4 }; }
      const [sp, p] = RS_OPS[op];
      const side = (r: R, right: boolean): string =>
        (r.prec < p || r.prec === RS_CAST || (right && r.prec === p) || ((op === 'shr' || op === 'shl' || op === 'band' || op === 'bor') && r.prec < ATOM) || (COMPARISON.has(op) && r.prec >= 3 && r.prec <= 4) ? `(${r.c})` : r.c);
      return { c: `${side(a, false)} ${sp} ${side(b, true)}`, prec: p };
    },
    // An engine method is one of the recovery engine (`self`).
    call: (name, args, method, parse) => (SHAPE_RS && name in RS_SLOT ? RS_SLOT[name]!(args) : `${method || (SHAPE_RS && rsShapeCall(name)) ? 'self.' : ''}${parse ? `p.${name === 'rows_down' ? 'st.' : ''}${rsLib(name)}` : name}(${args.join(', ')})`),
    len: (cx, l) => cx.atom(`${rsWrap(l, ATOM)}.len()`, 'int', 'usize'),
    code: (cx, s, i) => ({ c: `${rsWrap(s, ATOM)}.as_bytes()[${cx.coerce(i, 'usize')}] as u32`, ty: 'int', nat: 'u32', prec: RS_CAST }),
    hasAt: (cx, s, i, lit) => cx.atom(`${rsWrap(s, ATOM)}.as_bytes()[${cx.coerce(i, 'usize')}..].starts_with(${J(lit)}.as_bytes())`, 'bool', 'bool'),
    inSet: (cx, set, c, cold) => {
      if (!cold) return cx.atom(`${set.toUpperCase()}[${cx.coerce(c, 'usize')}]`, 'bool', 'bool');
      const u = `(${cx.coerce(c, 'usize')})`; // `c as usize < 128` would read `<` as generic arguments
      return cx.atom(`(${u} < 128 && ${set.toUpperCase()}[${u} >> 6] >> (${u} & 63) & 1 != 0)`, 'bool', 'bool');
    },
    runEnd: (cx, set, s, i) => cx.atom(`lex_run_end(${rsWrap(s, ATOM)}.as_bytes(), ${cx.coerce(i, 'usize')}, &${set.toUpperCase()})`, 'int', 'usize'),
    find: (cx, s, i, lit) => cx.atom(`lex_find(${rsWrap(s, ATOM)}.as_bytes(), ${cx.coerce(i, 'usize')}, ${J(lit)}.as_bytes())`, 'int', 'usize'),
    findAny: (cx, s, i, stops) => cx.atom(`${findAnyName(stops)}(${rsWrap(s, ATOM)}.as_bytes(), ${cx.coerce(i, 'usize')})`, 'int', 'usize'),
    // One allocation: format! sizes the string from its arguments (&str or String alike).
    cat: (cx, parts) => cx.atom(`format!("${'{}'.repeat(parts.length)}", ${parts.map((r) => r.c).join(', ')})`, 'str', 'str', { owned: true }),
    // The decoded table is a field of the recovery engine (a slice of a table decoded once, OnceLock),
    // read through its one-line accessor (recoveryEngineRust): Rust indexes by usize, so a read
    // spelled in place carries the cast at every use.
    tab: (cx, name, i) => cx.atom(`self.t_${snake(name)}(${cx.coerce(i, 'isize')})`, 'int', 'isize'),
    own: (cx, r) => {
      if (r.ty === 'str') return cx.atom(`${rsWrap(r, ATOM)}.to_string()`, 'str', 'str', { owned: true });
      if (isList(r.ty)) return cx.atom(`${rsWrap(r, ATOM)}.to_vec()`, r.ty, r.ty, { owned: true });
      return r;
    },
  },
  stmt: {
    comment: (text) => [`// ${text}`],
    // a local whose initial value is never read is declared unassigned (rustc checks every read follows an assignment)
    let: (cx, s) => [s.deadInit
      ? `let ${s.twice ? 'mut ' : ''}${s.id}: ${cx.type(s.ty, 'local', s.owned)};`
      : `let ${s.mutable ? 'mut ' : ''}${s.id}${s.infer ? '' : `: ${cx.type(s.ty, 'local', s.owned)}`} = ${isNum(s.ty) ? cx.coerce(s.r, cx.nat(s.ty)) : s.r.c};`],
    set: (id, val) => [`${id} = ${val};`],
    if: (s) => {
      const head = `if ${s.c}`;
      if (s.inline !== undefined && RS_IND.length * s.depth + head.length + s.inline.length + 5 <= 110) return [`${head} { ${s.inline} }`];
      return [`${head} {`, ...rsBlock(s.then), ...(s.else ? ['} else {', ...rsBlock(s.else)] : []), '}'];
    },
    while: (c, body) => [c === 'true' ? 'loop {' : `while ${c} {`, ...rsBlock(body), '}'],
    break: () => ['break;'],
    run: (call) => `${call};`,
    return: (vals) => [`return ${vals.length === 1 ? vals[0] : `(${vals.join(', ')})`};`],
    fn: (f) => [
      ...f.doc.map((l) => `// ${l}`),
      ...(f.inline ? [RS_INLINE] : []),
      // Out of line only: `#[cold]` on the identifier escape scanners moved lex_from's register layout
      // (+0.2% to +0.4% lexer instructions on real inputs, profile runs 45034540295 / 45035043707).
      ...(f.cold ? ['#[inline(never)]'] : []),
      // `rare`: #[cold] on rb_led kept the Pratt loop's engine pointer in a register (without it the
      // loop reloaded it from the stack: +1.9% instructions on checker.ts, profile run 48934476886).
      ...(f.rare ? ['#[cold] #[inline(never)]'] : []),
      `fn ${f.name}(${[...(f.method ? [f.reads ? '&self' : '&mut self'] : []), ...(SHAPE_RS && rsIsPlanFn(f.name) ? ['s: &[Slot]'] : []), ...f.params.map((p) => `${p.mut ? 'mut ' : ''}${p.name}: ${p.type}`)].join(', ')})${f.rets.length === 0 ? '' : ` -> ${f.rets.length === 1 ? f.rets[0] : `(${f.rets.join(', ')})`}`} {`,
      ...rsBlock(f.body),
      '}',
    ].join('\n'),
  },
  intTable: (name, packed) => `const TABS_${snake(name).toUpperCase()}: &str = ${J(packed)};`,
  relex: {
    index: 'usize',
    expr: {
      index: (l, i) => ({ c: `${rsWrap(l, ATOM)}[${i.c}]`, prec: ATOM }),
      metaInt: (cx, m, f) => cx.atom(`am_${f}(${cx.ref(m)})`, 'int', 'u32'),
      metaFlag: (cx, m, f) => cx.atom(`am_${f}(${cx.ref(m)})`, 'bool', 'bool'),
      tokInt: (cx, t, f) => cx.atom(`${rsWrap(t, ATOM)}.${f}`, 'int', RS_TOK[f]),
      tokNl: (cx, t) => cx.atom(`${rsWrap(t, ATOM)}.nl`, 'bool', 'bool'),
      editInt: (cx, e, f) => cx.atom(`${e.c}.${f}`, 'int', 'usize'),
      editText: (cx, e) => cx.atom(`${e.c}.text.as_str()`, 'str', 'str', { owned: false }),
      tokText: (cx, s, t) => cx.atom(`tok_text(${cx.str(s)}, ${cx.ref(t)})`, 'str', 'str', { owned: false }),
      substr: (cx, s, a, b) => ({ c: `&${rsWrap(s, ATOM)}[${cx.coerce(a, 'usize')}..${cx.coerce(b, 'usize')}]`, ty: 'str', nat: 'str', prec: 90, owned: false }),
      lidOf: (cx, s) => cx.atom(`lid_of(${cx.str(s)}.as_bytes())`, 'lid', cx.nat('lid')),
      mkMeta: (cx, fs) => cx.atom(`mk_align(${fs.map(([f, r]) => cx.coerce(r, RS_MK[f])).join(', ')})`, 'meta', 'meta'),
      shiftTok: (cx, t, d) => cx.atom(`shift_tok(${cx.ref(t)}, ${cx.coerce(d, 'isize')})`, 'tok', 'tok'),
      retok: (cx, t, e, k) => cx.atom(`Tok { end: ${cx.coerce(e, 'u32')}, kid: ${cx.coerce(k, 'u16')}, ..${t.c} }`, 'tok', 'tok'),
      tokEq: (_cx, a, b) => ({ c: `${a.c} == ${b.c}`, ty: 'bool', nat: 'bool', prec: RS_OPS.eq[1] }),
      metaEq: (_cx, a, b) => ({ c: `${a.c} == ${b.c}`, ty: 'bool', nat: 'bool', prec: RS_OPS.eq[1] }),
      splice: (cx, s, a, b, ins) => cx.atom(`str_splice(${cx.str(s)}, ${cx.coerce(a, 'usize')}, ${cx.coerce(b, 'usize')}, ${cx.str(ins)})`, 'str', 'str', { owned: true }),
      noLog: (cx) => cx.atom('None', 'log', 'log'),
      newList: (cx, ty, cap) => cx.atom(cap ? `Vec::with_capacity(${cx.coerce(cap, 'usize')})` : ty === 'idxs' ? 'Trail::default()' : 'Vec::new()', ty, ty, { owned: true }),
      falses: (cx, n) => cx.atom(`vec![false; ${cx.coerce(n, 'usize')}]`, 'bools', 'bools', { owned: true }),
      zeros: (cx, n) => cx.atom(`vec![0; ${cx.coerce(n, 'usize')}]`, 'ints', 'ints', { owned: true }),
    },
    stmt: {
      setAt: (id, i, val) => [`${id}[${i}] = ${val};`],
      // (several at once: one capacity check)
      push: (_cx, l, rs, ty) => (rs.length === 1 || ty === 'cells' ? rs.map((r) => `${l}.push(${r.c});`) : [`${l}.extend_from_slice(&[${rs.map((r) => r.c).join(', ')}]);`]),
      truncate: (cx, l, r) => [`${l}.truncate(${cx.coerce(r, 'usize')});`],
      spliceIn: (cx, l, _ty, a, b, from, n) => [`drop(${l}.splice(${cx.coerce(a, 'usize')}..${cx.coerce(b, 'usize')}, ${rsWrap(from, ATOM)}[..${cx.coerce(n, 'usize')}].iter().cloned()));`],
      // (over the slice: no bounds check)
      shiftFrom: (cx, l, from, d) => [`{ let by = ${cx.coerce(d, 'isize')} as u32; for e in &mut ${l}[${cx.coerce(from, 'usize')}..] { e.off = e.off.wrapping_add(by); e.end = e.end.wrapping_add(by); } }`],
      carryAt: (cx, l, i, d, f) => [`{ let e = &mut ${l}[${cx.coerce(i, 'usize')}]; e.0 = e.0.wrapping_add((${cx.coerce(d, 'isize')} as u32) << 6) ^ ${cx.coerce(f, 'isize')} as u32; }`],
      for: (cx, v, from, to, body) => [`for ${v} in ${cx.coerce(from, 'isize')}..${cx.coerce(to, 'isize')} {`, ...rsBlock(body), '}'],
      forEach: (v, l, body) => [`for ${v} in ${l} {`, ...rsBlock(body), '}'],
      destructure: (_cx, s) => {
        if (!s.declare) return [`(${s.ids.join(', ')}) = ${s.call};`];
        return [`let (${s.names.map((n, i) => (n !== '_' && s.mutable(n) ? `mut ${s.ids[i]}` : s.ids[i])).join(', ')}) = ${s.call};`];
      },
      lexStep: (cx, s) => [
        `let lexed = lex_from(${cx.str(s.text)}, ${s.pos} as usize, ${[...s.state, ...(s.records ? [s.metas ? `Some(&mut ${s.metas})` : 'None'] : []), ...(s.slash && s.sl !== null ? [`Some(&mut ${s.sl})`] : SLASH_RS ? [s.log === null ? 'None' : `${s.log}.as_deref_mut()`] : []), `&mut ${s.out}`].join(', ')}, 1${s.goal ? `, ${cx.coerce(s.goal, 'isize')} as u8` : ''}${s.total ? ', true' : RS_TOTAL ? ', false' : ''});`,
        `${s.pos} = lexed.0 as isize;`,
        ...s.state.map((n, i) => `${n} = lexed.${i + 1};`),
        `${s.err} = lexed.${s.state.length + 1};`,
      ],
      // (a total lex: the recovery region's lex_into_t)
      lexAll: (cx, s) => (s.total
        ? [`let mut ${s.out}: Vec<Tok> = Vec::new();`, `let mut ${s.err} = lex_into_t(${cx.str(s.text)}, &mut ${s.out}, &mut LexStacks${s.goal ? ` { gw: ${cx.coerce(s.goal, 'isize')} as u8, ..LexStacks::default() }` : '::default()'});`]
        : s.goal
          ? [`let mut ${s.out}: Vec<Tok> = Vec::new();`, `let ${s.err} = lex_into(${cx.str(s.text)}, &mut ${s.out}, &mut LexStacks { gw: ${cx.coerce(s.goal, 'isize')} as u8, ..LexStacks::default() });`]
          : [`let (${s.mutable ? 'mut ' : ''}${s.out}, ${s.err}) = lex_all(${cx.str(s.text)});`]),
    },
  },
  shape: rsShapeLowering,
  record: {
    field: (cx, r, _rec, f, ty, nat) => cx.atom(`${rsWrap(r, ATOM)}.${rsIdent(snake(f))}`, ty, nat),
    setField: (id, f, val) => [`${id}.${rsIdent(snake(f))} = ${val};`],
    make: (cx, rec, fs) => cx.atom(`${rec} { ${fs.map(([f, v]) => `${rsIdent(snake(f))}: ${v}`).join(', ')} }`, `rec_${rec}`, `rec_${rec}`, { owned: true }),
    refType: (rec) => `&mut ${rec}`,
    refArg: (r) => `&mut ${r.c}`,
    extend: (_cx, l, from) => [`${l}.extend_from_slice(${from.owned ? `&${from.c}` : from.c});`],
    none: (cx, rec) => cx.atom('None', `opt_${rec}`, `opt_${rec}`),
    some: (cx, rec, r) => cx.atom(`Some(${r.c})`, `opt_${rec}`, `opt_${rec}`),
    isSome: (_cx, r) => ({ c: `${rsWrap(r, ATOM)}.is_some()`, prec: ATOM }),
    unwrap: (cx, rec, r) => cx.atom(`${rsWrap(r, ATOM)}.unwrap()`, `rec_${rec}`, `rec_${rec}`),
  },
};

// Callee-FIRST body guards: a Rust rd call runs its prologue before the dispatch that refuses (40-48
// instructions per refused call, PR #184), more than the guard's test on each iteration.
export const FACTS: PortableFacts = { calleeFirstGuards: true };

// The checks region (EmitOptions.checks): check, the diagnostics of a grammar's static semantics on a finished tree.
// The evaluator is shared (src/ir/check.algo.ts); this prints its tree access over the arena, its map of names and the entry.
function checksRegionRust(ir: ParserIR, shared: SharedAlgorithms, checks: Checks, recovery: boolean): string {
  const plan = shared.checkPlan(checks, ir), { ar } = plan, fam = shared.checkFamily(plan, recovery, !recovery);
  const lit = ar.ruleNames.length + ar.ttNames.length;
  // (the table's length made a power of two: an index masked with it needs no test)
  const size = 2 ** Math.ceil(Math.log2(plan.table.length));
  const pascal = (s: string): string => s[0]!.toUpperCase() + s.slice(1);
  // (the value where the caller gives none is a variant too, also where it is none he may give: the default holds it)
  const enums = plan.inputs.filter((i) => i.type === 'string').map((i) => {
    const values = i.values!.some((v) => v.id === i.preset!.id) ? i.values! : [i.preset!, ...i.values!], names = valueNames(i.name, values.map((v) => v.text));
    return { ...i, values, called: (v: { text: string }) => names.get(v.text)! };
  });
  // (a method; unpack_ints, printed with them in a module that has no other table, is none)
  const at = fam.methods.indexOf('// The int table packed in s'), methods = at < 0 ? fam.methods : fam.methods.slice(0, at), free = at < 0 ? '' : fam.methods.slice(at);
  return `
// ── Checks: ${checks.spec.name} ──
${fam.table}
static TAB_CK_T: std::sync::OnceLock<Vec<i32>> = std::sync::OnceLock::new();
${enums.map((i) => `/// What a CheckContext says of ${i.name}.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Check${pascal(i.name)} { ${i.values.map((v) => `${i.called(v)} = ${v.id}`).join(', ')} }
`).join('')}/// What a caller knows of the text the tree is of; the default is ${checks.spec.name}'s.
#[derive(Clone, Copy, Debug)]
pub struct CheckContext { ${plan.inputs.map((i) => `pub ${rsIdent(snake(i.name))}: ${i.type === 'bool' ? 'bool' : `Check${pascal(i.name)}`}`).join(', ')} }
impl Default for CheckContext {
    fn default() -> Self { CheckContext { ${plan.inputs.map((i) => `${rsIdent(snake(i.name))}: ${i.type === 'bool' ? Math.floor(plan.root / 2 ** i.shift) % 2 === 1 : `Check${pascal(i.name)}::${enums.find((e) => e.name === i.name)!.called(i.preset!)}`}`).join(', ')} } }
}
/// One thing the grammar's rules cannot say: the check's id, its message and the span it names (UTF-8 bytes); related: the
/// earlier place that makes this one an error.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct CheckDiagnostic { pub id: &'static str, pub message: String, pub offset: usize, pub end: usize, pub related: Option<(usize, usize)> }
const CHECK_MESSAGES: &[(&str, &str)] = &[${plan.messages.map((m) => `(${J(m.id)}, ${J(m.message)})`).join(', ')}];
/// The memory check_with works in, kept by the caller for its next call. It stays as large as the largest text needed: dropping
/// it gives the memory back. A call reads nothing an earlier one left, one that ended in an error or a panic included.
#[derive(Default)]
pub struct CheckWorkspace { rows: Vec<i32>, needs: Vec<i32>, names: CheckNames, ints: [Vec<isize>; 10] }
/// The names of a text, numbered from 1: each one's hash and the place of its bytes in the text, or, for one written with
/// escapes, in own (places from the text's end on). slots: hash's upper half and number, 0: free; at most half are taken.
#[derive(Default)]
struct CheckNames { list: Vec<(u64, usize, usize)>, own: Vec<u8>, slots: Vec<u64>, seed: u64 }
impl CheckNames {
    fn clear(&mut self) {
        self.list.clear();
        self.own.clear();
        self.slots.clear();
        self.slots.resize(256, 0);
        // (random: no text can be written so that its names meet in one slot)
        if self.seed == 0 { self.seed = std::hash::BuildHasher::hash_one(&std::hash::RandomState::new(), 0) | 1; }
    }
    fn hash(&self, s: &[u8]) -> u64 {
        let mix = |x: u64| { let r = x as u128 * 0x9e37_79b9_7f4a_7c15; (r ^ r >> 64) as u64 };
        let r4 = |i: usize| u32::from_le_bytes([s[i], s[i + 1], s[i + 2], s[i + 3]]) as u64;
        let (n, mut h, mut i) = (s.len(), self.seed ^ s.len() as u64, 0);
        if n < 4 { return mix(s.iter().fold(h, |h, &c| h.rotate_left(8) ^ c as u64)); }
        while i + 8 < n { h = mix(h ^ (r4(i) << 32 | r4(i + 4))); i += 8; }
        // (the last eight bytes, some of them read before; the first and last four of a shorter name)
        mix(h ^ (r4(n.max(8) - 8) << 32 | r4(n - 4)))
    }
    fn bytes<'b>(&'b self, src: &'b str, a: usize, b: usize) -> &'b [u8] {
        let n = src.len();
        if a < n { &src.as_bytes()[a..b] } else { &self.own[a - n..b - n] }
    }
    /// The number of the name at [a, b); a new one gets the next.
    fn number(&mut self, src: &str, a: usize, b: usize) -> isize {
        let key = self.bytes(src, a, b);
        let (h, m) = (self.hash(key), self.slots.len() - 1);
        let mut p = h as usize & m;
        while self.slots[p] != 0 {
            let (v, i) = (self.slots[p], self.slots[p] as u32 as usize);
            let (_, c, d) = self.list[i - 1];
            if v >> 32 == h >> 32 && self.bytes(src, c, d) == key { return i as isize; }
            p = (p + 1) & m;
        }
        self.list.push((h, a, b));
        let n = self.list.len();
        self.slots[p] = h >> 32 << 32 | n as u64;
        if n * 2 > m {
            self.slots.clear();
            self.slots.resize(2 * m + 2, 0);
            for (i, x) in self.list.iter().enumerate() {
                let mut p = x.0 as usize & (2 * m + 1);
                while self.slots[p] != 0 { p = (p + 1) & (2 * m + 1); }
                self.slots[p] = x.0 >> 32 << 32 | (i + 1) as u64;
            }
        }
        n as isize
    }
}
/// One check's state (its engine fields: check.algo.ts), over a builder's arena. rows: per node its row. needs: its conditions.
struct Checker<'a> {
    ck_src: &'a str, nodes: &'a [Node], kids: &'a [i32], toks: &'a [Tok], rows: Vec<i32>, needs: Vec<i32>, ck_ba: isize, ck_kh: isize, ck_vm: isize, names: CheckNames, tab: &'static [i32; ${size}],
    ck_bh: isize, ck_pc: isize, ck_nk: isize, ck_lo: isize, ck_hi: isize, ck_fv: isize, ck_acc: isize, ck_cr: isize, ck_cc: isize, ck_mo: isize, ck_ms: isize, ck_at: isize, ck_ca: isize, ck_cv: isize, ck_e0: isize, ck_e1: isize,
    ck_sv: Vec<isize>, ck_ks: Vec<isize>, ck_cx: Vec<isize>, ck_st: Vec<isize>, ck_dg: Vec<isize>, ck_bg: Vec<isize>, ck_bs: Vec<isize>, ck_bl: Vec<isize>, ck_mk: Vec<isize>, ck_bf: Vec<isize>,
}
impl<'a> Checker<'a> {
    ${RS_INLINE}
    fn t_ck_t(&self, i: isize) -> isize { self.tab[i as usize & ${size - 1}] as isize }
    fn ck_open(&mut self, h: isize) -> isize { self.nodes[h as usize].kid_count as isize }
    fn ck_kids(&self, h: isize) -> isize { self.nodes[h as usize].kid_count as isize }
    fn ck_first(&self, h: isize) -> isize { self.nodes[h as usize].kid_start as isize }
    fn ck_kid_at(&self, p: isize) -> isize { self.kids[p as usize] as isize }
    fn ck_next_esc(&self, i: isize) -> isize { self.ck_src[i as usize..].find('\\\\').map_or(self.ck_src.len() as isize, |e| i + e as isize) }
    fn ck_kid(&self, h: isize, i: isize) -> isize { self.kids[self.nodes[h as usize].kid_start as usize + i as usize] as isize }
    fn ck_rule(&self, h: isize) -> isize { self.nodes[h as usize].rule_id as isize }
    fn ck_sym(&self, x: isize) -> isize {
        if x >= 0 { return self.nodes[x as usize].rule_id as isize; }
        let (ti, tt) = decode_leaf(x as i32);
        if tt == ${ttIdOf(ar, '$keyword')} || tt == ${ttIdOf(ar, '$punct')} { ${lit} + self.toks[ti as usize].lid as isize } else { ${ar.ruleNames.length} + tt as isize }
    }
    fn ck_span(&self, x: isize) -> (isize, isize) {
        let (off, end) = SpanRead { nodes: self.nodes,${VOIDS_RS ? ' kids: self.kids,' : ''} toks: self.toks }.of(x as i32);
        (off as isize, end as isize)
    }
    ${RS_INLINE}
    fn ck_off(&self, x: isize) -> isize {
        if x >= 0 { self.ck_span(x).0 } else { self.toks[decode_leaf(x as i32).0 as usize].off as isize }
    }
    ${RS_INLINE}
    fn ck_end(&self, x: isize) -> isize {
        if x >= 0 { return self.ck_span(x).1; }
        let (ti, tt) = decode_leaf(x as i32);
        leaf_end(self.toks, ti, tt) as isize
    }
    fn ck_row(&self, h: isize) -> isize { self.rows[h as usize] as isize }
    fn ck_row_set(&mut self, h: isize, r: isize) { self.rows[h as usize] = r as i32; }
    fn ck_need(&self, h: isize) -> isize { self.needs[h as usize] as isize }
    fn ck_need_set(&mut self, h: isize, n: isize) { self.needs[h as usize] = n as i32; }
${recovery ? `    fn ck_broken(&self, h: isize) -> bool { self.nodes[h as usize].rule_id >= ${ar.ruleNames.length} }\n` : ''}    /// The diagnostics: ck_dg's records of six, with their messages (half of a surrogate pair alone, three bytes, shows as U+FFFD).
    fn said(&self) -> Vec<CheckDiagnostic> {
        self.ck_dg.chunks_exact(6).map(|d| {
            let (id, m) = CHECK_MESSAGES[d[0] as usize];
            let mut message = m.to_string();
            if d[5] > 0 {
                let (_, a, b) = self.names.list[d[5] as usize - 1];
                let mut s = self.names.bytes(self.ck_src, a, b).to_vec();
                for k in 0..s.len() { if s[k] == 0xed && s[k + 1] >= 0xa0 { s[k..k + 3].copy_from_slice(&[0xef, 0xbf, 0xbd]); } }
                message = m.replace("{name}", &String::from_utf8_lossy(&s));
            }
            CheckDiagnostic { id, message, offset: d[1] as usize, end: d[2] as usize, related: if d[3] < 0 { None } else { Some((d[3] as usize, d[4] as usize)) } }
        }).collect()
    }
    fn ck_name_at(&mut self, a: isize, b: isize) -> isize { self.names.number(self.ck_src, a as usize, b as usize) }
    fn ck_name_of(&mut self) -> isize {
        let (from, had) = (self.names.own.len(), self.names.list.len());
        for &c in &self.ck_bf {
            match char::from_u32(c as u32) {
                Some(ch) => self.names.own.extend_from_slice(ch.encode_utf8(&mut [0; 4]).as_bytes()),
                None => self.names.own.extend_from_slice(&[0xe0 | (c >> 12) as u8, 0x80 | (c >> 6 & 63) as u8, 0x80 | (c & 63) as u8]),
            }
        }
        let n = self.ck_src.len();
        let i = self.names.number(self.ck_src, n + from, n + self.names.own.len());
        if self.names.list.len() == had { self.names.own.truncate(from); }
        i
    }
${methods.trimEnd().split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
}
${free}
/// Every static error of the tree \`root\` that parse_with(src, b) gave, in the order of the text (a node's own before its
/// descendants').${recovery ? ` A tree with a repair (parse_total) is an error: what is
/// missing in one would make names look undeclared. A text with only a token in error (a wrong escape, a string without its
/// end) has a whole tree, which is checked.` : ''}
pub fn check(src: &str, b: &CstBuilder, root: i32, context: CheckContext) -> ${recovery ? 'Result<Vec<CheckDiagnostic>, String>' : 'Vec<CheckDiagnostic>'} {
    check_with(src, b, root, context, &mut CheckWorkspace::default())
}
/// check, in memory the caller keeps from call to call.
pub fn check_with(src: &str, b: &CstBuilder, root: i32, context: CheckContext, kept: &mut CheckWorkspace) -> ${recovery ? 'Result<Vec<CheckDiagnostic>, String>' : 'Vec<CheckDiagnostic>'} {
    let word: isize = ${[plan.at.init, ...plan.inputs.map((i) => `(context.${rsIdent(snake(i.name))} as isize) << ${i.shift}`)].join(' | ')};
    // (taken: a panic leaves an empty one)
    let CheckWorkspace { mut rows, mut needs, mut names, mut ints } = std::mem::take(kept);
    for v in [&mut rows, &mut needs] { v.clear(); v.resize(b.nodes.len(), 0); }
    for v in &mut ints { v.clear(); }
    names.clear();
    let [mut ck_sv, ck_ks, ck_cx, ck_st, ck_dg, mut ck_bg, ck_bs, ck_bl, ck_mk, ck_bf] = ints;
    ck_sv.push(0);
    ck_bg.resize(4, 0);
    let mut ck = Checker { ck_src: src, nodes: &b.nodes, kids: &b.kids, toks: &b.toks, rows, needs, ck_ba: 0, ck_kh: -1, ck_vm: 0, names, tab: std::convert::TryFrom::try_from(TAB_CK_T.get_or_init(|| unpack_ints(TABS_CK_T).into_iter().map(|x| x as i32).chain(std::iter::repeat(0)).take(${size}).collect()).as_slice()).expect("the table of the checks"),
        ck_bh: -1, ck_pc: 0, ck_nk: 0, ck_lo: 0, ck_hi: 0, ck_fv: 0, ck_acc: 0, ck_cr: 0, ck_cc: 0, ck_mo: 0, ck_ms: 0, ck_at: 0, ck_ca: -1, ck_cv: 0, ck_e0: 0, ck_e1: 0,
        ck_sv, ck_ks, ck_cx, ck_st, ck_dg, ck_bg, ck_bs, ck_bl, ck_mk, ck_bf };
    ${recovery ? `let bad = ck.ck_up(root as isize);
    if bad < 0 { ck.ck_down(root as isize, word); }
    let out = if bad < 0 { Ok(ck.said()) } else { Err(format!("check: the tree has a repair at offset {} (check the tree of a text that parses)", ck.ck_off(bad))) };` : `ck.ck_up(root as isize);
    ck.ck_down(root as isize, word);
    let out = ck.said();`}
    *kept = CheckWorkspace { rows: ck.rows, needs: ck.needs, names: ck.names, ints: [ck.ck_sv, ck.ck_ks, ck.ck_cx, ck.ck_st, ck.ck_dg, ck.ck_bg, ck.ck_bs, ck.ck_bl, ck.ck_mk, ck.ck_bf] };
    out
}
`;
}
// batch-check: records in, one line per record out: as the Go runner's.
const rsBatchCheck = (opts: EmitOptions): string => {
  if (!opts.checks) return '';
  const pascal = (s: string): string => s[0]!.toUpperCase() + s.slice(1);
  return `    if args.get(1).map(|a| a.as_str()) == Some("batch-check") {
        let (mut out, mut kept) = (String::new(), CheckWorkspace::default());
        for r in src.split("\\0--\\0") {
            let (head, s) = r.split_once('\\n').unwrap();
            let mut ctx = CheckContext::default();
${opts.goals ? '            let mut g: Option<Goal> = None;\n' : ''}            for kv in head.split_whitespace() {
                match kv {
${(opts.goals ?? []).map((g) => `                    "parse=${g}" => g = Some(Goal::${pascal(g)}),\n`).join('')}${Object.entries(opts.checks.spec.inherited ?? {}).filter(([, d]) => 'copy' in d && d.copy && d.type !== 'names').map(([k, d]) => d.type === 'bool'
    ? `                    "${k}=true" => ctx.${rsIdent(snake(k))} = true,\n                    "${k}=false" => ctx.${rsIdent(snake(k))} = false,\n`
    : [...valueNames(k, (d as { values?: readonly string[] }).values ?? [])].map(([v, name]) => `                    ${J(`${k}=${v}`)} => ctx.${rsIdent(snake(k))} = Check${pascal(k)}::${name},\n`).join('')).join('')}                    _ => panic!("batch-check: {}", kv),
                }
            }
            let mut cb = CstBuilder::new();
            let parsed = ${opts.goals ? 'parse_with_goal(s, &mut cb, g)' : 'parse_with(s, &mut cb)'}.map_err(|e| e.message.to_string());
${opts.recovery ? `            let parsed = parsed.or_else(|e| { cb = CstBuilder::new(); ${opts.goals ? 'parse_total_goal(s, &mut cb, g)' : 'parse_total(s, &mut cb)'}.0.ok_or(e) });
            match parsed.and_then(|root| check_with(s, &cb, root, ctx, &mut kept)) {
                Ok(ds) => {` : `            match parsed {
                Ok(root) => {
                    let ds = check_with(s, &cb, root, ctx, &mut kept);`}
                    let rows: Vec<String> = ds.iter().map(|d| { let (a, b) = d.related.map_or((-1, -1), |(a, b)| (a as isize, b as isize)); format!("[{:?},\\"{}\\",{},{},{},{}]", d.id, d.message.replace('\\\\', "\\\\\\\\").replace('"', "\\\\\\""), d.offset, d.end, a, b) }).collect();
                    out.push('['); out.push_str(&rows.join(",")); out.push(']');
                }
                Err(e) => { out.push('!'); out.push_str(&e.replace('\\n', " ")); }
            }
            out.push('\\n');
        }
        print!("{}", out);
        return;
    }
`;
};

export const rustTarget = defineParserTarget({
  name: 'rust',
  trail: true,
  ext: 'rs',
  lowering: rustLowering,
  emitParser(grammar: Grammar, shared: SharedAlgorithms, opts: EmitOptions): string {
    const ir = keepsCallsAs(portableIR(grammar, FACTS, opts.entries), opts);
    { const K = keptCalls(ir); KEPT_RS = K && { ...K, runs: [], alone: callsOnly(ir) }; }
    ENTRIES_RS = ir.entries !== undefined;
    ENTRY_SITES_RS = hasEntrySites(ir);
    GOALS_RS = ir.goals !== undefined; GOAL_CTX_RS = ir.goalCtx ?? 0;
    ENTRY_MULTI_RS = ENTRY_SITES_RS && ir.sites!.entry!.multi;
    SITES_RS = hasSites(ir) || ENTRY_SITES_RS;
    VOIDS_RS = !!opts.recovery || ir.voids;
    FLAT_RS = ENTRY_SITES_RS && !hasSites(ir);
    SITE_WORD_RS = ir.sites !== null && ir.sites.word;
    SITE_TF_RS = !!opts.recovery && hasSites(ir) && tplCookedUsed(ir);
    SITE_FORMS_RS = { rules: new Set(ir.forms.siteRules), shared: ir.forms.siteShared }; SITE_PRATT_RS = new Set(ir.rules.filter((r) => r.kind === 'pratt').map((r) => r.name));
    REC_ROWS_RS = !!opts.recovery && hasSites(ir) && !ENTRY_MULTI_RS; HOLD_RS = REC_ROWS_RS && ir.slash !== undefined; PART_RS = REC_ROWS_RS && (ir.slash !== undefined || shared.hasCut(ir)); STAY_RS = REC_ROWS_RS && shared.relexStays(ir);
    ENTRY_ITER_RS = ''; SLASH_RULES_RS = slashReaders(ir)?.rules ?? new Set();
    if (opts.shape) {
      if (opts.recovery) throw new Error('rustTarget: a shape-building parser has no total parsing yet (emit options `shape` and `recovery` together)');
      if (opts.shape.source !== grammar) throw new Error('rustTarget: the shape was defined on another grammar object than the one emitted');
      const plan = shared.shapePlan(opts.shape, ir);
      const st = beginRsShape(plan, opts.shape, ir.entry);
      setRsShape(st); SHAPE_RS = st;
      try {
        const ids = buildLexIdPlan(plan.ir);
        // The library first: it says which arms its sites finish from slots and which they build directly.
        const lib = emitRustLibrary(plan.ir, ids, shared, false);
        const fns = shared.shapeFamily({ ...plan, fns: rsPlanFns(plan.fns, (n) => rsIdent(snake(n))) });
        return dropUnreferencedRs(lib + rsShapeRuntime(st, fns));
      } finally { setRsShape(null); SHAPE_RS = null; }
    }
    RS_TOTAL = !!opts.recovery; TRAIL_VERIFY = opts.recovery === 'verify';
    try {
      const lib = emitRustLibrary(ir, buildLexIdPlan(ir), shared, !!opts.recovery);
      return dropUnreferencedRs(dropUncalledBackRs(lib + (opts.recovery ? rsLexIntoTotal(lib) + recoveryRegionRust(ir, shared, opts.recovery === 'verify') : '') + (opts.trivia ? triviaRegionRust(ir, shared, !!opts.recovery) : '') + (opts.checks ? checksRegionRust(ir, shared, opts.checks, !!opts.recovery) : '')));
    } finally { RS_TOTAL = false; TRAIL_VERIFY = false; }
  },
  emitRunner: (opts) => emitRunner(opts),
});

// The cursor family's `back` is called from many printers (an rd rule's failure path, the longest-match
// macro, mark's reset, the recognizers, the recovery region): it is kept when the assembled module
// calls it, as cursorGo decides it in the Go target. A grammar whose rules never undo calls it
// nowhere (richtokens: the old entry driver was its one caller there, and an uncalled method fails
// the gates' `-D unused`).
function dropUncalledBackRs(src: string): string {
  const def = new RegExp(`\\n    // Move the position back to sp[^\\n]*\\n    ${RS_INLINE.replace(/[[\]()]/g, '\\$&')}\\n    fn back\\(&mut self, sp: usize\\) \\{\\n[\\s\\S]*?\\n    \\}\\n`).exec(src);
  if (!def) throw new Error('rustTarget: the cursor family\'s back is not printed where expected');
  const rest = src.slice(0, def.index) + '\n' + src.slice(def.index + def[0].length);
  return /\.back\(/.test(rest) ? src : rest;
}
// The trivia region (EmitOptions.trivia): the skip tokens of a gap between two tokens, from the
// shared trivia walk (lex-family.ts TRIVIA_FN).
function triviaRegionRust(ir: ParserIR, shared: SharedAlgorithms, recovery = false): string {
  return `
/// The skip tokens (comments) the lexer reads between tokens; a trivia span's kind is an index here.
pub const TRIVIA_KINDS: &[&str] = &[${shared.triviaKinds(ir).map((k) => JSON.stringify(k)).join(', ')}];
${shared.lexTrivia(ir, recovery)}
/// The skip tokens of the gap [a, b) between two consecutive tokens of src (or before the first,
/// or after the last), as flat (start, end, kind) triples; offsets are UTF-8 bytes.
pub fn trivia(src: &str, a: usize, b: usize) -> Vec<isize> { lex_trivia(src, a as isize, b as isize) }
`;
}

function emitRustLibrary(ir: ParserIR, ids: LexIdPlan, shared: SharedAlgorithms, recovery: boolean): string {
    const ar = buildArenaIdPlan(ir, ids);
    PLACE = ir.guards !== undefined;
    SLASH_RS = ir.slash !== undefined; REC_MEMO_RS = recovery && shared.hasCut(ir); START_RS = hasSharedStart(ir); FAILS_RS = !callsOnly(ir);
    const shapeB = ir.sites?.entry?.multi === true;
    // EntryMeta: a row of the entry group, as a document made with validate gives them to Builder::validate_entries.
    const entryMetaStruct = entrySitesRs() ? `\n#[derive(Clone, Copy)]\n${rsCstPub()}struct EntryMeta { tok_start: u32, tok_end: u32, ext: u32, off: u32, end: u32, kid_count: u32 }\n` : '';
    const arenaIdTables = renderArenaIdTablesRust(recovery ? withReservedRules(ar) : ar);
    return `// GENERATED by parser-ir.ts (rustTarget) — parser library for grammar "${ir.grammarName}".
// Public API: tokenize(src) -> Result<Vec<Token>, SyntaxError> (the lexer alone; tokens borrow only src), ${SHAPE_RS ? 'parse_shape /\n// parse_shape_into (the typed AST; no CST and no document: emit the grammar without a shape for those)' : 'parse_with /\n// Doc (CST)'}. Compile as a library (rustc --crate-type lib) or include via \`mod\`.
// Stack: input nested deeper than ${ir.depth.limit} levels is rejected (\`unexpected nesting\`), so a parse needs at most
// 2 MB of stack in an optimised build and about 8 MB in a debug build (opt-level 0): a Linux main thread's usual
// size; a spawned thread that parses in a debug build needs \`std::thread::Builder::new().stack_size(8 << 20)\`.
// The names of rules are kept in function names, and the printer writes some parentheses, braces and assignments
// nothing needs; a program that calls a part of the module leaves the rest unused. These lints and no others
// (\`unknown_lints\`: for a compiler that does not have one of them yet).
#![allow(unknown_lints, non_snake_case, unused_parens, unused_braces, unused_variables, unused_assignments, unused_labels, unreachable_code, dead_code)]

// Slim hot-path token (16B): kind/text reconstructed via KIND_STR / src[off..end].
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
${rsCstPub()}struct Tok { off: u32, end: u32, kid: u16, lid: u16, nl: bool${ir.indent ? ', fl: u8' : ''} }
const _: () = assert!(std::mem::size_of::<Tok>() == 16);
/// Behind the last token (cursor-family.ts): every test of it fails.
const END_TOKEN: Tok = Tok { off: ${END_TOKEN.off}, end: ${END_TOKEN.end}, kid: ${END_TOKEN.kid}, lid: ${END_TOKEN.lid}, nl: ${END_TOKEN.nl}${ir.indent ? `, fl: ${END_TOKEN.fl}` : ''} };
/// A parser's tokens v and behind them, in its spare capacity, END_TOKENs up to ext: the longest list so far + 1.
/// INVARIANT: v's first init slots are initialized, init > v.len() (0: v is out) and never falls.
struct Toks { v: Vec<Tok>, init: usize, ext: usize }
impl std::ops::Deref for Toks { type Target = [Tok]; ${RS_INLINE} fn deref(&self) -> &[Tok] { &self.v } }
impl Toks {
    fn new(v: Vec<Tok>) -> Toks { let mut t = Toks::buffer(v); t.seal(); t }
    fn buffer(v: Vec<Tok>) -> Toks { Toks { v, init: 0, ext: 0 } }
    fn seal(&mut self) {
        let n = self.v.len();
        self.ext = self.ext.max(n + 1);
        self.v.reserve_exact(self.ext - n);
        for x in &mut self.v.spare_capacity_mut()[..self.ext - n] { x.write(END_TOKEN); }
        self.init = self.ext;
    }
    fn edit<R>(&mut self, f: impl FnOnce(&mut Vec<Tok>) -> R) -> R { let was = std::mem::take(&mut self.init); let r = f(&mut self.v); self.seal(); debug_assert!(self.init >= was); r }${ir.slash ? `
    fn set(&mut self, v: Vec<Tok>) -> Vec<Tok> { self.edit(|t| std::mem::replace(t, v)) }` : ''}
    fn take(&mut self) -> Vec<Tok> { self.init = 0; std::mem::take(&mut self.v) }
    /// The token at the parser's position: the one read of the list without a bounds check.
    /// SAFETY: i < init (above; cursor-family.ts, POSITION). Never a caller's number.
    ${RS_INLINE}
    fn at(&self, i: usize) -> Tok {
        debug_assert!(i < self.init);
        let t = unsafe { *self.v.as_ptr().add(i) };
        debug_assert!(i < self.v.len() || t == END_TOKEN);
        t
    }
}

${SHAPE_RS ? '' : `/// What a Builder outside this file reads of a token (its fields are the parser's own).
impl Tok {
    pub fn offset(&self) -> u32 { self.off }
    pub fn end(&self) -> u32 { self.end }
    /// The kind tokenize gives for it.
    pub fn kind(&self) -> &'static str { tok_kind(self) }
}
`}${SHAPE_RS ? '' : `
// Arena node: a flat record in \`nodes\`; children are a contiguous range in \`kids\`.
// Rule nodes only — leaf kids are negative i32 encodings in \`kids\` / \`scratch\`.
#[repr(C)]
#[derive(Clone, Copy)]
// It covers the tokens [tok_start, tok_end); where it begins and ends in the text follows from them (span_of). A node
// without a child covers no token: its kid_start is its offset.${VOIDS_RS ? ' void: its last leaf is such a node: it ends there,\n// not at its last token.' : ''}
struct Node { rule_id: u16,${VOIDS_RS ? ' void: bool,' : ''} kid_start: u32, kid_count: u32, tok_start: u32, tok_end: u32 }
const _: () = assert!(std::mem::size_of::<Node>() == 20);
`}${entryMetaStruct}
${rsLexFull('lex_into', recovery ? rsTotalParam(rsGoalParam(ir, rsSlashParam(ir, rsRecords(shared, ir, lexer(ir, ids, shared, true))))) : rsGoalParam(ir, rsSlashParam(ir, rsRecords(shared, ir, lexer(ir, ids, shared, false)))))}

${arenaIdTables}
const ARENA_COMPACT_K: usize = 4;

#[inline]
fn encode_leaf(tok_idx: u32, tt_id: u8) -> i32 {
    // (an index past 25 bits names another token: a text with that many is an error, too_many, asked again where a parse ends)
    debug_assert!((tt_id as u32) < 64);
    let packed = tok_idx | ((tt_id as u32) << 25);
    !(packed as i32)
}
#[inline]
fn decode_leaf(v: i32) -> (u32, u8) {
    debug_assert!(v < 0);
    let packed = (!v) as u32;
    (packed & ((1u32 << 25) - 1), (packed >> 25) as u8)
}
/// A leaf's end offset: an operator leaf at a '>' spans the composite read there (gt_op).
#[inline]
fn leaf_end(toks: &[Tok], ti: u32, tt: u8) -> u32 {
    let t = &toks[ti as usize];
    if tt == ${ttIdOf(ar, '$operator')} && ${rsLeadEq(ids, 't.lid')} { gt_op(toks, ti as usize).2 } else { t.end }
}

${emitParserMachine(ir, ids, ar, shapeB, shared, recovery).replace(KEPT_HERE, () => keptRuntimeRs(ir))}${hasRebind(ir) ? shared.rebindFamily(ir, 'free') : ''}

${SHAPE_RS ? '' : `// The tree at id of an arena as JSON (src/ir/arena-family.ts arJson: a loop, whatever the tree's depth).
fn write_json_arena(nodes: &[Node], kids: &[i32], toks: &[Tok], id: i32, out: &mut String) {
    JsonWalk { nodes, slim: &[], kids, toks, out, st: Vec::new() }.ar_json(id as isize);
}
/// x, y at slots t, t + 1 of a walk's stack (its top t: a pop leaves the length, wk_cut restores it).
${RS_INLINE}
fn wk_put2(st: &mut Vec<i32>, t: isize, x: isize, y: isize) {
    let t = t as usize;
    if t + 2 <= st.len() { st[t] = x as i32; st[t + 1] = y as i32; } else { st.truncate(t); st.extend_from_slice(&[x as i32, y as i32]); }
}
/// An arena as the JSON dump reads it, its stack its own (the dump makes a string: not a keystroke's path).
/// (slim: the nodes with the spans of a SlimBuilder's tree.)
struct JsonWalk<'a> { nodes: &'a [Node], slim: &'a [SlimNode], kids: &'a [i32], toks: &'a [Tok], out: &'a mut String, st: Vec<i32> }
impl JsonWalk<'_> {
${shared.walkFamily('json').split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
    ${RS_INLINE} fn ar_kid_start(&self, i: isize) -> isize { self.nodes[i as usize].kid_start as isize }
    ${RS_INLINE} fn ar_kid_count(&self, i: isize) -> isize { self.nodes[i as usize].kid_count as isize }
    ${RS_INLINE} fn ar_kid(&self, s: isize) -> isize { self.kids[s as usize] as isize }
    ${RS_INLINE} fn wk_len(&self) -> isize { self.st.len() as isize }
    ${RS_INLINE} fn wk_put(&mut self, t: isize, x: isize) { let t = t as usize; self.st.truncate(t); self.st.push(x as i32); }
    ${RS_INLINE} fn wk_put2(&mut self, t: isize, x: isize, y: isize) { wk_put2(&mut self.st, t, x, y) }
    ${RS_INLINE} fn wk_at(&self, t: isize) -> isize { self.st[t as usize] as isize }
    ${RS_INLINE} fn wk_cut(&mut self, base: isize) { self.st.truncate(base as usize); }
    fn js_open(&mut self, i: isize) { self.out.push_str(&format!("{{\\"rule\\":\\"{}\\",\\"children\\":[", RULE_NAMES[self.nodes[i as usize].rule_id as usize])); }
    fn js_leaf(&mut self, h: isize) {
        let (ti, tt) = decode_leaf(h as i32);
        self.out.push_str(&format!("{{\\"tokenType\\":\\"{}\\",\\"offset\\":{},\\"end\\":{}}}", TT_NAMES[tt as usize], self.toks[ti as usize].off, leaf_end(self.toks, ti, tt)));
    }
    ${RS_INLINE} fn js_comma(&mut self) { self.out.push(','); }
    fn js_close(&mut self, i: isize) {
        let (off, end) = match self.slim.get(i as usize) { Some(s) => (s.offset, s.end), None => SpanRead { nodes: self.nodes,${VOIDS_RS ? ' kids: self.kids,' : ''} toks: self.toks }.of(i as i32) };
        self.out.push_str(&format!("],\\"offset\\":{},\\"end\\":{}}}", off, end));
    }
}
fn write_json(p: &Parser, id: i32, out: &mut String) {
    write_json_arena(&p.b.nodes, &p.b.kids, &p.toks, id, out);
}
`}
/// A token of the public tokenizer: owned fields plus a text slice borrowed from the source.
pub struct Token<'a> { pub kind: &'static str, pub text: &'a str, pub off: usize, pub end: usize, pub nl: bool, pub kid: u16, pub lid: u16${ir.indent ? ', pub fl: u8' : ''} }
/// The lexer alone: a fresh Vec the caller owns (Rust keeps no globals, so nothing else is touched),
/// or the error of input the lexer cannot tokenize (its offset and message: "Unexpected character
/// at offset …", "Unterminated template literal at offset …").
pub fn tokenize<'a>(src: &'a str) -> Result<Vec<Token<'a>>, SyntaxError> {
    match lex_all(src) {
        (toks, None) => Ok(toks.into_iter().map(|t| Token { kind: tok_kind(&t), text: tok_text(src, &t), off: t.off as usize, end: t.end as usize, nl: t.nl, kid: t.kid, lid: t.lid${ir.indent ? ', fl: t.fl' : ''} }).collect()),
        (_, Some(e)) => Err(lex_error(src, e)),
    }
}
${SHAPE_RS ? '' : `// The CST over a fresh arena that lives in the returned Parser (serialize with write_json).
// Library callers use parse_with / Doc.
fn ${G('parse_in(src: &str, gw: u8)', 'parse(src: &str)')} -> Result<(Parser${rsLt() ? "<'_>" : ''}, i32), SyntaxError> {
    ${lexReadsGoal(ir) ? 'let mut toks = Vec::new();\n    let e = lex_into(src, &mut toks, &mut LexStacks { gw, ..LexStacks::default() })' : 'let (toks, e) = lex_all(src)'};
${ir.slash ? '' : '    if let Some(e) = e { return Err(lex_error(src, e)); }\n'}    let mut p = Parser::<_, true> { toks: Toks::new(toks), pos: 0, max_look: 0, peek_end: 0,${placeInitRs(ir)}${rsPrattInit(ir)}${rsParserInit('src', null, 'gw')} b: CstBuilder::default(), scratch: Vec::new() };${rsNeed('cfm') ? ' p.cfm_open();' : ''}${ir.calls ? ' p.cfm_may();' : ''}${ir.slash ? ' p.tr.lx_e = e;' : ''}
    let r = p.${rsRootCall(ir)}();
    let h = p.verdict(src, r)?;
    Ok((p, h))
}
`}${docEditBlockRust(ir, shared)}
${emitParseWithHelpers(ir)}
`;
}

// The emit option `recovery` (src/emit.ts): total parsing's entry, a region appended to the default
// module and touching none of it. parse_total runs the entry rule as parse_with does (parse_begin
// its setup); on a reject the recovery family decides the diagnostic from the position the entry
// stopped at and the tokens the parse examined.
// What the recovering parse of a document keeps of its rows (recovery-family.ts rowFns).
const recRowsRs = (ir: ParserIR): RecRows => (REC_ROWS_RS ? { iter: ENTRY_SITES_RS && entryIterOne(ir) } : null);
// The interpreter's engine (src/ir/recovery-family.ts engineFns) over the builder parse
// Parser: each a call of what its native functions do. Recov is a struct of its own that borrows
// the parser, so the default module's Parser is unchanged; the interpreter's methods are printed
// inside its impl. The native dispatch by id is a match over the plan's ids (ParserIR.forms says
// which functions exist in building form).
function recoveryEngineRust(ir: ParserIR, shared: SharedAlgorithms, verify: boolean): string {
  const ids = buildLexIdPlan(ir), ar = buildArenaIdPlan(ir, ids);
  const sw = (on: string, cases: [number, string][]) => `match ${on} {${cases.map(([k, c]) => ` ${k} => ${c},`).join('')} _ => panic!("recovery: no native function") }`;
  // The native dispatch (recovery-family.ts nativeCases): a match, or an associated const `name`
  // of Recov, a table of the functions of type `ty` (a hole: a closure that panics); `use` spells
  // the dispatch from the function f and its call with arguments a.
  const nc = nativeCases(ir, ar), decls: string[] = [];
  const P = "Parser<'a, B>", N = 'Option<Spanned<B::H>>';
  const disp = <X>(on: string, name: string, ty: string, cases: [number, X][], fn: (x: X) => string, use: (f: string, call: (a: string) => string) => string, hole = '|_| unreachable!()') => {
    const t = `Self::${name}[${on} as usize]`;
    const d = shorterDispatch(cases, fn, (cs) => sw(on, cs.map(([k, c]) => [k, use(c, (a) => `self.p.${c.slice('Parser::'.length)}(${a})`)])),
      (slots) => ({ body: use(t, (a) => `(${t})(self.p${a ? `, ${a}` : ''})`), decl: `    const ${name}: [${ty}; ${slots.length}] = [${slots.map((x) => x ?? hole).join(', ')}];\n` }));
    decls.push(d.decl);
    return d.body;
  };
  const dLook = disp('id', 'NT_LOOK', `fn(&mut ${P}) -> bool`, nc.look, (i) => `Parser::look_${i}`, (_, c) => c(''));
  const dRule = disp('r', 'NT_RULE', `fn(&mut ${P}) -> ${N}`, nc.rule, (r) => `Parser::parse_${r}`, (f) => `self.p.call_rule(${f})`);
  // Without a Pratt rule (a template) the interpreter never reaches en_bp (en_tpl): it panics naming its arguments.
  const dBp = !nc.bp.length ? 'panic!("recovery: no Pratt rule (rule {}, binding power {})", r, bp)' : disp('r', 'NT_BP', `fn(&mut ${P}, i64) -> ${N}`, nc.bp, (r) => `Parser::${r}_bp`, (_, c) => c('bp as i64'), '|_, _| unreachable!()');
  const dShared = disp('i', 'NT_SHARED', `fn(&mut ${P}) -> bool`, nc.shared, (i) => `Parser::sub_${i}`, (_, c) => c(''));
  const dTpl = !nc.tpl.length ? 'panic!("recovery: no template (hole {})", hole)' : disp('hole', 'NT_TPL', `fn(&mut ${P}) -> ${N}`, nc.tpl, (h) => `Parser::parse_${h}`, (f) => `self.p.match_template(${tplSitesRs(ir, nc.tpl, false)}, ${f})`);
  const op = ttIdOf(ar, '$operator');
  // A document's recovering parse calls a rule's recording form (a site callee's through its site: the old row
  // there adopted, or its row made), unless a re-bind is open; its row id by the rule's id (0: none).
  const recRid: [number, number][] = [];
  let recRule = '', recBp = '', recSh = '';
  if (REC_ROWS_RS) {
    const arms: string[] = [];
    for (const [k, name] of nc.rule) if (SITE_FORMS_RS.rules.has(name)) {
      const rid = rowIdOf(ir.sites!, name) ?? 0;
      if (rid > 0) recRid.push([k, rid]);
      arms.push(`${k} => return ${rid > 0 ? `self.p.site(|p| p.${rsLib('call_rule')}(Parser::sparse_${name}), ${rid}, false)` : SITE_PRATT_RS.has(name) ? onEditRs('self.p', `self.p.${rsLib('call_rule')}(Parser::parse_${name})`, `self.p.${rsLib('call_rule')}(Parser::sparse_${name})`) : `self.p.${rsLib('call_rule')}(Parser::sparse_${name})`},`);
    }
    // (an operator rule's and a shared step's recording forms, in an edit's parse: onEditRs)
    const onRec = (on: string, as: string[]): string => (as.length === 0 ? '' : `\n        if self.p.st.rec && self.p.st.held && self.p.st.rb == 0 { match ${on} { ${as.join(' ')} _ => {} } }`);
    recBp = onRec('r', nc.bp.filter(([, name]) => SITE_FORMS_RS.rules.has(name)).map(([k, name]) => `${k} => return match self.p.${name}_sbp(bp as i64) { Some(fr) => { if fr.present { self.p.scratch.push(fr.h); } true } None => false },`));
    recSh = onRec('i', nc.shared.filter(([, i]) => SITE_FORMS_RS.shared[i]).map(([k, i]) => `${k} => return self.p.${rsLib(`sub_${i}_s`)}(),`));
    if (arms.length) recRule = `\n        if self.p.st.rec && self.p.st.rb == 0 { match r { ${arms.join(' ')} _ => {} } }\n       `;
  }
  const iterBody = recRowsRs(ir)?.iter ? ENTRY_ITER_RS : '';
  if (recRowsRs(ir)?.iter && iterBody === '') throw new Error('recovery: the entry repetition\'s recording form was not printed before the interpreter\'s engine');
  return `${hasRebind(ir) ? '' : `impl<'a, B: Builder> Parser<'a, B> {
${markCellsRs()}}
`}/// The interpreter's state (recovery-family.ts ENGINE_FIELDS) over p, the plan's decoded table, the memo of
/// interpreted rule entries (ri_memo), and the binary operator it last read.
struct Recov<'r, 'a, B: Builder> { p: &'r mut Parser<'a, B>, marks: Vec<isize>, rm: Vec<isize>, mo: Vec<isize>, ${ir.container && !ir.container.back ? 'opens: Vec<isize>, ' : ''}tab_rt: &'static [isize], fin_off: isize, op_n: usize, op_end: u32, steps: isize, scanned: isize }
/// A fresh repair memory (recovery-family.ts RM_*): not recovering, no failure, no probe, no frame.
fn fresh_rm() -> Vec<isize> { let mut rm = vec![0isize; ${RM_DIAGS}]; rm[${RM_FAIL}] = -1; rm[${RM_PROBE}] = -1; rm[${RM_SP}] = -1; rm }
/// The plan's table, decoded once, at the first interpreted parse.
static TAB_RT: std::sync::OnceLock<Vec<isize>> = std::sync::OnceLock::new();
impl<'r, 'a, B: Builder> Recov<'r, 'a, B> {
    ${RS_INLINE}
    fn t_rt(&self, i: isize) -> isize { self.tab_rt[i as usize] }
${decls.join('')}${shared.recoveryFamily(ir, true, verify, recRowsRs(ir)).split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
    fn en_lit(&mut self, l: isize) -> bool { self.p.match_lit(l as u16) }
    fn en_tok(&mut self, k: isize) -> bool { self.p.match_tok(k as u16) }
    fn en_in_set(&self, k: isize, lid: isize, kid: isize) -> bool { let (k, l, c) = (k as usize, &TOKEN_SETS[lid as usize], &TOKEN_SETS[TOKEN_SET_KID + kid as usize]); (l[k >> 5] | c[k >> 5]) & (1 << (k & 31)) != 0 }
    fn en_look(&mut self, id: isize) -> bool { ${dLook} }
    fn en_rule(&mut self, r: isize) -> bool {${recRule} ${dRule} }
    fn en_bp(&mut self, r: isize, bp: isize) -> bool {${recBp}${nc.bp.length ? `
        let n: Option<Spanned<B::H>> = ${dBp};
        match n { Some(fr) => { if fr.present { self.p.scratch.push(fr.h); } true } None => false }` : ` ${dBp}`}
    }
    fn en_shared(&mut self, i: isize) -> bool {${recSh} ${dShared} }
    fn en_tpl(&mut self, hole: isize) -> bool {${nc.tpl.length ? `
        let n: Option<Spanned<B::H>> = ${dTpl};
        match n { Some(fr) => { if fr.present { self.p.scratch.push(fr.h); } true } None => false }` : ` ${dTpl}`}
    }
${tplCookedUsed(ir) ? `    fn en_tpl_ck(&mut self, hole: isize) -> bool {
        let n: Option<Spanned<B::H>> = ${disp('hole', 'NT_TPL_CK', `fn(&mut ${P}) -> ${N}`, nc.tpl.filter(([, h]) => tplCookedHoles(ir).includes(h)), (h) => `Parser::parse_${h}`, (f) => `self.p.match_template_ck(${tplSitesRs(ir, nc.tpl.filter(([, h]) => tplCookedHoles(ir).includes(h)), true)}, ${f})`)};
        match n { Some(fr) => { if fr.present { self.p.scratch.push(fr.h); } true } None => false }
    }
    fn en_tpl_esc(&self) -> isize {
        let t = match self.p.toks.get(self.p.pos) { Some(t) => *t, None => return -1 };
        self.p.tpl_esc(t.off, if t.kid == ${kidOf(ids, '$templateMiddle')} || t.kid == ${kidOf(ids, '$templateTail')} { ${tlen(ir.tpl!.interpClose)} } else { ${tlen(ir.tpl!.open)} })
    }
` : ''}${nc.pick.length ? `    fn en_pick(&mut self, r: isize) -> isize { match r { ${nc.pick.map(([k, r]) => `${k} => self.p.pick_${r}() as isize, `).join('')}_ => -2 } }
    fn en_pick_out(&mut self) { self.p.pk_depth -= 1; }
` : ''}    fn en_sh(&mut self) -> isize { self.p.scratch.len() as isize }
${REC_ROWS_RS ? `${iterBody === '' ? '' : `    fn en_iter_site(&mut self) -> bool { self.p.site(|p| ${iterBody.replace(/&mut Self\b/g, "&mut Parser<'a, B>")}, ${ENTRY_GID}, false) }
`}    fn en_run(&mut self, r: isize, set: isize, lim: isize) {
        let p = &mut *self.p;
        if !p.st.rec || !p.st.adopt || p.st.rb != 0 || p.pos >= p.toks.len() { return; }
        let rid0: isize = match r { ${recRid.map(([k, rid]) => `${k} => ${rid}, `).join('')}_ => 0 };
        if rid0 == 0 { return; }
        let key = rid0${SITE_WORD_RS ? ` | (p.ctx as isize) << ${SITE_WORD_SHIFT}` : ''};
        let (rows, prefix, suf, hint) = (p.st.oh.len() as isize, p.st.prefix, p.st.suf, p.st.r_hint as isize);
        let q = p.st.site_seek(rows, p.pos as isize, key, prefix, suf, hint);
        if q >= 0 { p.site_adopt(q as usize, key, true, lim, set); }
    }
` : ''}    fn en_drop(&mut self, c: isize, d: isize) { self.p.scratch.drain(c as usize..d as usize); }
    fn en_mo(&self, i: isize) -> isize { self.mo[i as usize] }
    fn en_mo_set(&mut self, i: isize, v: isize) { if i as usize == self.mo.len() { self.mo.push(v); } else { self.mo[i as usize] = v; } }
    fn en_mo_len(&self) -> isize { self.mo.len() as isize }
    fn en_mo_cut(&mut self, n: isize) { self.mo.truncate(n as usize); }
    fn en_mo_free(&mut self) { self.mo = Vec::new(); }
${verify ? '    fn en_mo_bad(&mut self) { panic!("recovery: a kept outcome of the rule memo differs from its rule interpreted again"); }\n    fn en_mo_kind(&mut self, _i: isize, _k: isize) {}\n    fn en_mo_hit(&mut self, _i: isize) {}\n' : ''}    fn en_fin(&mut self, r: isize, sb: isize, off: isize, tok: isize) {
        let n = self.p.finish(r as u16, sb as usize, off as usize, tok as usize);
        if n.present { self.p.scratch.push(n.h); }
        self.fin_off = if n.present { self.p.b.span_of(n.h, &self.p.toks).0 as isize } else { off };
    }
    fn en_op_lid(&mut self) -> isize { let t = self.p.peek(); let (lid, n, end) = self.p.op_read(t); self.op_n = n; self.op_end = end; lid as isize }
    fn en_leaf_op_n(&mut self) { let (n, end) = (self.op_n, self.op_end); let p = &mut *self.p; let t = p.toks[p.pos]; p.push_leaf(${op}, p.pos as u32, t.off, end); p.pos += n; }
    fn en_leaf_op(&mut self) { let p = &mut *self.p; let t = p.toks[p.pos]; p.push_leaf(${op}, p.pos as u32, t.off, t.end); p.pos += 1; }
    fn en_leaf_kid(&mut self) { let p = &mut *self.p; let t = p.toks[p.pos]; p.push_leaf(t.kid as u16, p.pos as u32, t.off, t.end); p.pos += 1; }
${ir.elements ? "    fn en_peek_lines(&self) -> bool { let t = self.p.toks[self.p.pos]; self.p.src.as_bytes()[t.off as usize..t.end as usize].contains(&b'\\n') }\n" : ''}    fn en_head_lid(&mut self, sb: isize) -> isize {
        let sb = sb as usize;
        if sb >= self.p.scratch.len() { return 0; }
        let f = ${rsSpanned('self.p.scratch[sb]', '0', 'true')};
        lid_of(self.p.head_leaf_text(&f).as_bytes()) as isize
    }
${ir.container ? `    fn en_mk(&mut self, op: isize) -> bool { match op { ${mkOpsOf(ir.container).map((o, i, ops) => `${i < ops.length - 1 ? MK_OPS.indexOf(o) : '_'} => self.p.${rsLib(`mk_${o}`)}()`).join(', ')} } }
${ir.container.back ? '' : `    fn en_mk_is(&self, a: isize, b: isize) -> bool { let (o, t) = (self.p.toks[a as usize], self.p.toks[b as usize]); ${shared.markupFn('same')}(self.p.src, o.off as isize, o.end as isize, t.off as isize, t.end as isize) }
`}` : ''}${hasRebind(ir) ? `    // The re-bind's capped operand, interpreted (rebind-family.ts).
${ir.slash ? `    fn ri_rb_capped(&mut self, led: isize, i: isize, d: isize) -> bool { let c = self.p.cap_open(i); let ok = self.ri_rb_step(led, 1, d); self.p.cap_close(c); ok }` : '    fn ri_rb_capped(&mut self, led: isize, i: isize, d: isize) -> bool { let mut tail = self.p.toks.edit(|v| v.split_off(i as usize)); let ok = self.ri_rb_step(led, 1, d); self.p.toks.edit(|v| v.append(&mut tail)); ok }'}
` : ''}}

${ir.slash ? `/// p's tokens and trail from a lex of src (a total one, or the strict one, whose error p then holds), its caches by
/// token index afresh.
fn lex_tr<'a, B: Builder>(p: &mut Parser<'a, B>, lex: &mut LexStacks, src: &str, total: bool) -> Option<LexErr> {
    lex.tr = p.tr.open();${lexReadsGoal(ir) ? ' lex.gw = p.gw;' : ''}
    let e = if total { p.toks.edit(|t| lex_into_t(src, t, lex)) } else { p.toks.edit(|t| lex_into(src, t, lex)) };
    std::mem::swap(&mut p.tr, &mut lex.tr);
    p.toks_new();${rsNeed('cfm') ? ' p.cfm_open();' : ''}
    if !total { p.tr.lx_e = e; }
    e
}
` : ''}/// The strict interpreter of the parse plan (the recovery family) from the entry rule, \`depth\`
/// rule levels interpreted and the native functions below: parse_with's root and verdict on every
/// input, and the interpreted steps it took.
pub fn parse_interpreted<'a, B: Builder + Default>(src: &'a str, b: &mut B, depth: isize) -> (Option<B::H>, usize) {
    let mut g = parse_begin::<_, true>(${rsLt() ? 'src, ' : ''}b${G(', 0')});
    let (p, lex) = (&mut g.p, &mut g.lex);
    ${ir.slash ? 'lex_tr(p, lex, src, false);   // (with slash forms the tokens before a lex error are parsed, as parse_with does)' : 'if p.toks.edit(|t| lex_into(src, t, lex)).is_some() { return (None, 0); }'}
    p.scratch.clear();
    let tab_rt: &'static [isize] = TAB_RT.get_or_init(|| unpack_ints(TABS_RT));
    let mut rv = Recov { p, marks: Vec::with_capacity(256), rm: fresh_rm(), mo: Vec::new(), ${ir.container && !ir.container.back ? 'opens: Vec::new(), ' : ''}tab_rt, fin_off: 0, op_n: 0, op_end: 0, steps: 0, scanned: 0 };
    let ok = rv.ri_rule(${ruleIdOf(ar, ir.entry)}, depth)${ir.slash ? ' && rv.p.lex_end()' : ''} && rv.p.pos == rv.p.toks.len();
    let steps = rv.steps as usize;
    if !ok { return (None, steps); }
    if rv.p.scratch.len() != 1 { panic!("the builder kept no node for the root rule of an accepted parse (a Builder must return one for the entry rule)"); }
    (Some(rv.p.scratch[0]), steps)
}`;
}

function recoveryRegionRust(ir: ParserIR, shared: SharedAlgorithms, verify: boolean): string {
  // (with slash forms: the total lex's list where the parse demanded one, b.toks then being the tree's)
  const mend = hasMend(ir), cut = shared.hasCut(ir), J = judgesRs(ir, shared), ownRs = ir.slash || mend || cut, gsRs = ir.slash ? 'self.tr.gs' : 'self.own';
  // (mended tokens that need no repair: the text's own say what is wrong, recover_toks. Where a tree is of the mending lex's tokens, the text's own list, which an edit relexes, is tr.gs, without slash forms own; so too where the strict parse
  // accepted a text whose raw body the total lex cut: whole)
  const own = mend && !ir.slash, ownPar = own ? ', own: &mut Option<Vec<Tok>>' : '', ownNone = mend ? `, true, None${own ? ', own' : ''}` : '';
  const totTkRs = ownRs ? `${gsRs}.as_ref().unwrap_or(&self.b.toks)` : 'self.b.toks';
  return `
// ---- recovery: the emit option { recovery: true }; generated from src/ir/recovery-family.ts (shared by the TS / Go / Rust targets) ----
#[derive(Clone, Copy)]
struct Diag { kind: isize, off: isize, end: isize, rel_off: isize, rel_end: isize, arg: isize${hasTagRepairs(ir) ? ', txt_off: isize, txt_end: isize' : ''} }
// The recovery interpreter's best longest-match candidate so far (recovery-family.ts BEST).
struct BestCand { pos: isize, off: isize, won: isize, form: isize, tail: bool, capped: bool, h0: isize, hb: isize, t0: isize }
// The words of a repair's message: a literal's text (by lid), a token kind's name, a rule's name.
// (the lexer's literal table _LIDS)
fn lit_text(x: isize) -> &'static str { _LIDS[x as usize] }
fn kind_text(x: isize) -> &'static str { KIND_STR[x as usize] }
fn rule_text(x: isize) -> &'static str { RULE_NAMES[x as usize] }
${shared.recoveryFamily(ir, false, verify)}
${shared.lexDiags(ir)}
// ---- the total relex (the total document's): generated from src/ir/relex-family.ts ----
${shared.relexTotal(ir, STAY_RS, PART_RS)}
${mend ? `${shared.mendFamily(ir)}
type Mended = ${ir.slash ? '(Vec<Tok>, Vec<isize>)' : 'Vec<Tok>'};
fn mended_of(src: &str, toks: &[Tok]${lexReadsGoal(ir) ? ', gw: isize' : ''}) -> Option<Mended> {
    if mend_ask(src, toks) { if let (t, true${ir.slash ? ', went' : ''}) = mend_toks(src${lexReadsGoal(ir) ? ', gw' : ''}${ir.slash ? ', None, true, &[]' : ''}) { return Some(${ir.slash ? '(t, went)' : 't'}); } }
    None
}
` : ''}${recoveryEngineRust(ir, shared, verify)}
/// A diagnostic: a span of the source (byte offsets), its message, and a related location.
#[derive(Debug, Clone, PartialEq)]
pub struct Diagnostic { pub offset: usize, pub end: usize, pub message: String, pub related: Option<Related> }
/// A diagnostic's related location.
#[derive(Debug, Clone, PartialEq)]
pub struct Related { pub offset: usize, pub end: usize, pub message: String }
#[cold]
fn diagnostic_of(src: &str, d: Diag) -> Diagnostic {
    let related = if d.rel_off >= 0 { Some(Related { offset: d.rel_off as usize, end: d.rel_end as usize, message: diag_related() }) } else { None };
    Diagnostic { offset: d.off as usize, end: d.end as usize, message: diag_message(src, d), related }
}
/// The lexer diagnostics of src lexed totally as toks, whose flagged tokens are flags (lex_flags): its
/// unterminated tokens and identifiers with an invalid escape (lex_diags).
fn lex_diagnostics(src: &str, toks: &[Tok], flags: &[isize]) -> Vec<Diagnostic> {
    let u = lex_diags(src, toks, flags);
    let mut out = Vec::new();
    let mut i = 0;
    while i + 3 < u.len() { out.push(diagnostic_of(src, Diag { kind: u[i + 3], off: u[i], end: u[i + 1], rel_off: -1, rel_end: -1, arg: u[i + 2]${hasTagRepairs(ir) ? ', txt_off: -1, txt_end: -1' : ''} })); i += 4; }
    out
}
${REC_ROWS_RS ? `/// validate, any table of a total document (a recovered tree's too): the rows in pre-order, a top row not before the
/// end of the one before it, a row's sub-rows (the rows after it) inside it, a one-handle row's node in the tree with
/// the row's span, and a node under one row only unless the other
/// row is open around it.
fn assert_rows(b: &CstBuilder, tb: &[i32], th: &[i32], root: i32, n: isize) {
    let tb = &rows_abs(tb, th.len(), n)[..];
    let mut in_tree = vec![false; b.nodes.len()];
    let mut stack = vec![root];
    while let Some(x) = stack.pop() {
        if x < 0 { continue; }
        in_tree[x as usize] = true;
        let nd = &b.nodes[x as usize];
        for i in 0..nd.kid_count as usize { stack.push(b.kids[nd.kid_start as usize + i]); }
    }
    let mut seen: std::collections::HashMap<i32, usize> = std::collections::HashMap::new();
    let mut open: Vec<usize> = Vec::new();
    let mut prev_end = 0i32;
    for i in 0..th.len() {
        let o = i * ${SITE_W};
        let t = &tb[o..o + ${SITE_W}];
        let (kind, size) = (t[5] & 3, t[3] as usize);
        while let Some(&q) = open.last() { if i >= q + tb[q * ${SITE_W} + 3] as usize { open.pop(); } else { break; } }
        assert!(t[0] < t[1] && t[2] >= t[1], "tokens row {}", i);
        assert!(size >= 1 && i + size <= th.len() && (kind == 1 || size == 1), "size row {}", i);
        if kind == 1 {
            let h = th[i];
            if h >= 0 { assert!(in_tree[h as usize], "row {}: its node is not in the tree", i); }
            if let Some(&j) = seen.get(&h) { assert!(open.contains(&j), "row {}: its node has a row already, not around it", i); }
            seen.insert(h, i);
        }
        if let Some(&q) = open.last() {
            let p = &tb[q * ${SITE_W}..q * ${SITE_W} + ${SITE_W}];
            assert!(t[0] >= p[0] && t[1] <= p[1] && t[2] <= p[2] && i + size <= q + p[3] as usize, "sub-row {} outside row {}", i, q);
        } else {
            assert!(t[0] >= prev_end, "top row {} before the end of the one before it", i);
            prev_end = t[1];
        }
        open.push(i);
    }
}
` : ''}/// A total document's alignment after an edit: tokens before and after, tokens relexed, top-level
/// entries reused, and (with set_validate) whether the tokens equal a fresh total lex's (stream_eq) and, where the recovering parse
/// reuses rows (a grammar with nested sites), the tree, diagnostics and strict error a fresh parse_total's (tree_eq;
/// None otherwise).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TotalAlign { pub old_n: usize, pub new_n: usize, pub relexed: usize, pub reused: usize, pub stream_eq: Option<bool>, pub tree_eq: Option<bool> }
/// An incremental document of any text, lexed totally (total parsing's lex) and parsed totally
/// (parse_total). Created from or edited into any text, its tokens and lexer diagnostics are a fresh
/// total lex's, and its tree (tree, cst_json), diagnostics (errors) and strict error (strict) are
/// parse_total's of its text. An edit relexes a window (relex-family.ts, its total relex) and parses
/// the document's own tokens: where the text before and after the edit parses strictly, as Doc does
/// (its reuse of the top-level entries the edit cannot affect); otherwise totally. A total lex stops
/// only at an invalid escape in a template: the document then holds no tokens and no tree, that
/// error (lex_error), and the next edit relexes the whole text.
pub struct TotalDoc {
    // as Doc's: the lexer state after each token of the total lex (those tokens: b.toks)
    text: String, toks: Vec<AlignMeta>,${shared.relexTakes(ir) ? ' look: Vec<isize>,' : ''}
    // the flagged tokens (lex_flags: an unknown character, or a token with a lexer diagnostic), kept by the relex
    flags: Vec<isize>,
    lex_err: Option<SyntaxError>, hard: Option<LexErr>, align: Option<TotalAlign>, validate: bool,${G(' gw: u8,')}
    // the tree in b: the strict parse's (root; no diagnostic, so the next edit may reuse it, as
    // Doc's), or else the total parse's (rtree)
    b: CstBuilder,${rsNeed('bm_at') ? ' bm: Vec<i32>, bm_log: Vec<u32>,' : ''}${cfmStays() ? ' cfm: CfmStore,' : ''}${ir.slash ? ' tr: Trail,' : mend || cut ? ' own: Option<Vec<Tok>>,' : ''}${sitesRs() ? ' st: Sites<i32>,' : ''} root: Option<i32>, baseline: usize, rtree: Option<i32>,
    errs: Vec<Diagnostic>, strict: Option<Diagnostic>,
    // the recovering parse's memo of rule entries (recovery-family.ts riMemo), kept for the next edit's
    mo: Vec<isize>,
    // soft: the total lex found an error it continued past; its strict error (strict_of) is computed when asked${ir.slash ? `; so is
    // that of a text whose strict run demanded a slash form` : ''}${/* (its rows' extents are indices of a token list that is gone) */ ''}
    soft: bool, soft_strict: Option<Diagnostic>,${PART_RS ? `
    // soft_strict is the parse's: the strict lex was not read to its end
    soft_more: bool,` : ''}${sitesRs() ? `
    // whether the reclaim rule's kept counts equalled the walk's at the last edit that moved them (validate)
    live_ok: bool,` : ''}${STAY_RS ? `
    // the tree is a broken text's that an edit may keep whole (Stay), and the edit before reparse left its tokens as the parse reads them (relex_held)
    stay: Option<Stay>, held: Option<(isize, isize)>,` : ''}${J ? `
    // parse()'s tree where it accepts a text the total lex cut a raw body of, its nodes in b behind this mark: the next edit goes on from the
    // total parse's before it
    whole: Option<(i32, (usize, usize))>,` : ''}
}
${STAY_RS ? `/// A broken text's tree none of whose parses demanded a slash form: its repairs (three ints each: repair_diag's), its lexer diagnostics
/// (lex_diags), and where the strict parse stopped (None: a soft text's, looked for at each edit).
struct Stay { rep: Vec<isize>, lx: Vec<isize>, no: Option<Diag>, voids: Option<Vec<u32>> }
` : ''}impl TotalDoc {
    pub fn new(text: String) -> TotalDoc {${G(` TotalDoc::new_goal(text, None) }
    /// new whose every parse, edits included, begins in \`goal\`.
    pub fn new_goal(text: String, goal: Option<Goal>) -> TotalDoc {`)}
        let (toks, tk, err${slResRs(ir, 'sl')}) = scan_meta_toks_total(&text${gwRs(ir, 'goal_word(goal)')});
        let lex_err = err.map(|e| lex_error(&text, e));
        let (toks, tk) = if lex_err.is_some() { (Vec::new(), Vec::new()) } else { (toks, tk) };
        let flags = ${shared.flagsFn(ir) ? `${shared.flagsFn(ir)}(&text, &toks, &tk, Vec::new(), -1, -1, tk.len() as isize)` : 'lex_flags(&text, &tk)'};
        let mut d = TotalDoc { text, toks,${STAY_RS ? ' stay: None, held: None,' : ''}${shared.relexTakes(ir) ? ' look: Vec::new(),' : ''} flags, lex_err, hard: err, align: None, validate: false,${G(' gw: goal_word(goal),')} b: CstBuilder { toks: tk, ..CstBuilder::default() },${rsNeed('bm_at') ? ' bm: Vec::new(), bm_log: Vec::new(),' : ''}${cfmStays() ? ' cfm: CfmStore::default(),' : ''}${ir.slash ? ` tr: ${hasSlashSkips(ir) ? 'sl' : 'Trail::default()'},` : mend || cut ? ' own: None,' : ''}${sitesRs() ? ' st: Sites::new(),' : ''} root: None, baseline: 0, rtree: None, errs: Vec::new(), strict: None, mo: Vec::new(), soft: false, soft_strict: None${PART_RS ? ', soft_more: false' : ''}${sitesRs() ? ', live_ok: true' : ''}${J ? ', whole: None' : ''} };
        d.reparse(None);${J ? '\n        d.judge();' : ''}
        d
    }
    pub fn set_validate(&mut self, v: bool) { self.validate = v; }
    pub fn text(&self) -> &str { &self.text }
    pub fn alignment(&self) -> Option<&TotalAlign> { self.align.as_ref() }
    /// The error the total lex of the current text stops at (None when there is none).
    pub fn lex_error(&self) -> Option<&SyntaxError> { self.lex_err.as_ref() }
    /// The document's tokens: a fresh Vec the caller owns.
    pub fn tokens(&self) -> Vec<Token<'_>> {
        self.b.toks.iter().map(|t| Token { kind: tok_kind(t), text: tok_text(&self.text, t), off: t.off as usize, end: t.end as usize, nl: t.nl, kid: t.kid, lid: t.lid${ir.indent ? ', fl: t.fl' : ''} }).collect()
    }
    pub fn lex_diagnostics(&self) -> Vec<Diagnostic> { ${ownRs ? `if ${gsRs}.is_some() { return lex_diagnostics(&self.text, &self.b.toks, &lex_flags(&self.text, &self.b.toks)); } ` : ''}lex_diagnostics(&self.text, &self.b.toks, &self.flags) }
    /// The document's tree: the builder that holds it and its root (None: no tree).
    pub fn tree(&self) -> Option<(&CstBuilder, i32)> { ${J ? 'self.whole.map(|w| w.0).or(self.root.or(self.rtree))' : 'self.root.or(self.rtree)'}.map(|h| (&self.b, h)) }
    /// The document's tree as CST JSON (None: no tree).
    pub fn cst_json(&self) -> Option<String> { self.tree().map(|(b, h)| cst_json_with(b, h)) }
    /// parse_total's diagnostics of the text: the lexer's and the repairs', in offset order.
    pub fn errors(&self) -> &[Diagnostic] { ${J ? 'if self.whole.is_some() { &[] } else { &self.errs }' : '&self.errs'} }
    /// parse_total's strict error of the text (None for a text that parses strictly).
    pub fn strict(&mut self) -> Option<&Diagnostic> {
        if ${ir.slash ? 'self.strict.is_some() || self.errs.is_empty() || self.hard.is_some()' : J ? '!self.soft || self.whole.is_some()' : cut ? '!self.soft || self.errs.is_empty()' : '!self.soft'} { return self.strict.as_ref(); }
        if self.soft_strict.is_none() {
            let text = self.text.clone();
            let mut cb = CstBuilder::default();
            let mut g = parse_begin::<_, true>(${rsLt() ? '&text, ' : ''}&mut cb${G(', self.gw')});
            ${ir.slash || cut ? 'self.soft_strict = strict_in(&mut g.p, &mut g.lex, &text).err();' : 'let d = strict_in(&mut g.p, &mut g.lex, &text);\n            self.soft_strict = Some(d);'}
        }${PART_RS ? `
        if self.soft_more {
            // (the strict lex did not end: a lexer error after what the parse read is parse()'s error)
            self.soft_more = false;
            if let Some(e) = relex_strict(&self.text, &self.toks, ${totTkRs}, self.flags.first().map_or(self.toks.len() as isize, |k| *k), self.text.len() as isize + 1${gwRs(ir, 'self.gw')}).3 { self.soft_strict = Some(lex_diag(&self.text, e)); }
        }` : ''}
        self.soft_strict.as_ref()
    }
    pub fn edit(&mut self, edits: &[Edit]) {
        let old_n = self.toks.len();
${shared.relexTakes(ir) ? `        // a malformed edit panics here, while the document still holds its lists (the relex takes them)
        check_edits(&self.text, edits);
` : ''}${J ? '        if let Some((_, ck)) = self.whole.take() { self.b.restore(ck); }\n' : ''}${rowToksRs() ? `        // (validate: the rows are checked over the tokens before the edit)
        let old_tk: Vec<Tok> = if self.validate { ${totTkRs}.clone() } else { Vec::new() };
` : ''}        let (text, toks, tk, ${shared.relexTakes(ir) ? 'look, ' : ''}flags, n, prefix, suffix, align_ok, err${STAY_RS ? ', held' : ''}) = ${shared.relexEditsTotal(ir, { ...(STAY_RS ? { stay: 'self.stay.is_some() && edits.len() == 1' } : {}), ...RS_RELEX_ARGS, tk: ownRs ? `match ${gsRs}.take() { Some(t) => t, None => std::mem::take(&mut self.b.toks) }` : 'std::mem::take(&mut self.b.toks)', tkRead: ownRs ? totTkRs : '&self.b.toks', flags: 'std::mem::take(&mut self.flags)' })};
        // the error a total lex stops at: no tokens (the text and tokens the relex returns are unspecified)
        let text = if err.is_some() { apply_edits(&self.text, edits) } else { text };
        self.toks = if err.is_some() { Vec::new() } else { toks };
        self.b.toks = if err.is_some() { Vec::new() } else { tk };${shared.relexTakes(ir) ? `
        self.look = if err.is_some() { Vec::new() } else { look };` : ''}
        self.flags = if err.is_some() { Vec::new() } else { flags };
        let old_text = std::mem::replace(&mut self.text, text);
        self.lex_err = err.map(|e| lex_error(&self.text, e));
        self.hard = err;
        let relexed = if err.is_some() { 0 } else { n as usize };
${STAY_RS ? `        self.held = if held.is_empty() { None } else { Some((held[0], held[1])) };
` : ''}        let reused = self.reparse(Some((&old_text, ${rowToksRs() ? '&old_tk, ' : ''}old_n, prefix, suffix)));
${J ? '        self.judge();\n' : ''}        let stream_eq = if !self.validate { None } else if self.lex_err.is_some() { Some(scan_meta_toks_total(&self.text${gwRs(ir, 'self.gw')}).2.is_some()) } else { Some(align_ok${sitesRs() ? ' && self.live_ok' : ''} && check_stream_eq_total(&self.text, &self.toks, ${ownRs ? totTkRs : `&${totTkRs}`}${gwRs(ir, 'self.gw')})
            // (align_ok also holds the kept flagged tokens' check against a fresh count; soft against the walks over every token)
            && self.soft == (${totTkRs}.iter().any(|t| t.kid == 0 && t.lid == 0) || !lex_diagnostics(&self.text, ${ownRs ? totTkRs : `&${totTkRs}`}, &lex_flags(&self.text, ${ownRs ? totTkRs : `&${totTkRs}`})).is_empty()${shared.flagsFn(ir) ? ` || !self.flags.is_empty()` : ''})) };
${REC_ROWS_RS ? `        // (the tree an edit reused rows for against a fresh parse_total's: tree, diagnostics, and the strict error
        // ${ir.slash ? 'too)' : "of a text that is not soft: a soft text's is computed when asked, from the text alone)"}
        let tree_eq = if !self.validate || self.lex_err.is_some() { None } else {
            let mut fb = CstBuilder::default();
            let (fh, ferrs, fstrict${G(', _')}) = ${G('parse_total_in(&self.text, &mut fb, self.gw)', 'parse_total(&self.text, &mut fb)')};
            Some(fh.map(|h| cst_json_with(&fb, h)) == self.cst_json() && ferrs == ${J ? 'self.errors()' : 'self.errs'} && ${ir.slash ? 'fstrict.as_ref() == self.strict()' : '(self.soft || fstrict == self.strict)'})
        };
` : ''}        self.align = Some(TotalAlign { old_n, new_n: self.toks.len(), relexed, reused, stream_eq, tree_eq${REC_ROWS_RS ? '' : ': None'} });
    }
${J ? `    /// parse()'s verdict of a text whose first token a strict lex does not know is a cut raw body, after the total parse, whose rows before
    /// that token the strict parse adopts: made again at each edit.
    fn judge(&mut self) {
        let k = match self.flags.first() { Some(k) if self.hard.is_none() => *k, _ => return };
        if ${shared.cutTest(ir)[1] ? '!' : ''}${snake(shared.cutTest(ir)[0])}(&self.text, ${totTkRs}, k) { return; }
        let (own, shown) = (self.own.take(), std::mem::take(&mut self.b.toks));
        let tk = own.as_ref().unwrap_or(&shown);
        let mut p = Parser::<_, true> { toks: Toks::new(Vec::new()), pos: 0, max_look: 0, peek_end: 0,${rsPrattInit(ir)}${rsParserInit('&self.text', 'self', 'self.gw')} b: std::mem::take(&mut self.b), scratch: Vec::new() };
        std::mem::swap(&mut p.st, &mut self.st);
        let (ck, n) = (p.b.checkpoint(), tk.len());
        let rows = if p.st.ok { Some((n, n, 0, 0)) } else { None };
        let r = strict_of_doc(&mut p, &self.text, &self.toks, k as usize, tk, rows);
        std::mem::swap(&mut p.st, &mut self.st);
        self.b = p.b; doc_keep_scratch(&mut self.b, p.scratch);${docBackRs()}
        match r {
            Ok((h, toks)) => { self.whole = Some((h, ck)); self.own = Some(own.unwrap_or(shown)); self.b.toks = toks; }
            Err((d, more)) => { self.soft_strict = Some(d); self.soft_more = more; self.own = own; self.b.toks = shown; }
        }
    }
` : ''}${ir.slash ? `    fn reparse(&mut self, old: Option<(&str, ${rowToksRs() ? '&[Tok], ' : ''}usize, usize, usize)>) -> usize {
        self.tr.lim = None;
        let n = self.reparse_run(old);
        let Some(e) = self.tr.lim else { return n };
        // (the tokens in the forms the parse demanded are too many: parse_total's answer. The lists are the text's first lex, for the next edit)
        self.root = None; self.rtree = None;${sitesRs() ? ' self.st.ok = false;' : ''}${REC_ROWS_RS ? ' self.st.rec_tree = false;' : ''}
        self.errs = hard_errs(&self.text, e${G(', self.gw')});
        self.strict = None; self.soft_strict = None; self.hard = Some(e);
        0
    }
` : ''}    /// Parses the document's tokens after the text old (its token count, the tokens kept at its start
    /// and at its end) changed into its text: the top-level entries it reused.
    fn ${ir.slash ? 'reparse_run' : 'reparse'}(&mut self, ${sitesRs() ? 'old' : '_old'}: Option<(&str, ${rowToksRs() ? '&[Tok], ' : ''}usize, usize, usize)>) -> usize {
        ${STAY_RS ? `let (kept, held) = (self.stay.take(), self.held.take());${ir.elements?.signature ? ' let was_sig = self.tr.sig;' : ''}\n        ` : ''}${sitesRs() ? `let old_root = self.root.take();${REC_ROWS_RS ? `
        // (or the recovered tree, whose table the document keeps: its rows are native parses of their tokens)
        let old_root = if old_root.is_none() && self.st.rec_tree { self.rtree } else { old_root };` : ''}${ir.slash ? `
        // (a demand left the table no rows: a parse afresh)
        let old_root = if self.st.ok { old_root } else { None };` : ''}
        self.live_ok = true;` : 'self.root = None;'}
        self.rtree = None; self.errs = Vec::new(); self.strict = None; self.soft = false; self.soft_strict = None;${PART_RS ? ' self.soft_more = false;' : ''}
        if let Some(e) = self.hard {
            // parse_total's: no root, and parse()'s error (the strict lex's)${REC_ROWS_RS ? `
            self.st.ok = false; self.st.rec_tree = false;` : ''}
            self.errs = hard_errs(&self.text, e${ir.slash || lexReadsGoal(ir) ? G(', self.gw') : ''});
            return 0;
        }
        let mut toks = std::mem::take(&mut self.b.toks);${mend ? `${REC_ROWS_RS ? '\n        let (mut mts, mut ask) = (None, false);   // (ask: asked for the mending lex; an edit may make it another)' : ''}${own ? '\n        let mut own: Option<Vec<Tok>> = None;' : ''}` : ''}
        let lexd = lex_diagnostics(&self.text, &toks, &self.flags);
        self.soft = !self.flags.is_empty() || !lexd.is_empty();
        ${REC_ROWS_RS ? '{' : 'if !self.soft {'}
            // the strict parse as Doc::edit runs it: the old tree's entries reused, or a fresh parse
${sitesRs() ? `            // reuse sites, as Doc::edit: the strict tree before the edit adopted from, in its builder
            // (an arena due for a reclaim is compacted first, its tree and table kept: Doc::edit's)
            let mut old_root = old_root;
            let mut edit: Option<(usize, usize, isize, isize)> = None;
            if let (Some(r), Some((old_text, ${rowToksRs() ? '_, ' : ''}old_n, prefix, suffix))) = (old_root, old) {
${REC_ROWS_RS ? `                // (a broken text's tree is often a small part of the accepted one's before it: compacted at half garbage, so that the text's
                // repair finds room instead of a larger arena)
` : ''}                self.live_ok = self.b.live_after(r, r, 0, self.validate);
                let keep = if self.b.should_reclaim(r, self.baseline)${REC_ROWS_RS ? ` || self.st.rec_tree${STAY_RS ? ' && held.is_none()' : ''} && self.b.nodes.len() > 2 * self.b.live.n` : ''} {
                    let th: &mut [i32] = if self.st.ok { &mut self.st.th } else { &mut [] };
                    match self.b.compact(r, &self.st.tb, th) { Some(nr) => { old_root = Some(nr); self.baseline = self.b.arena_len(); true } None => false }
                } else { true };
                if keep {
                    let new_n = self.toks.len();
                    edit = Some((prefix, new_n - suffix, new_n as isize - old_n as isize, self.text.len() as isize - old_text.len() as isize));
                }
            }
            ${rowToksRs() ? `let old_tk: &[Tok] = match old { Some((_, t, ..)) => t, None => &[] };
            ` : ''}${REC_ROWS_RS ? `if !self.st.rec_tree { ${rowCheckRs('self.b')} }` : rowCheckRs('self.b')}
            let mut p = Parser::<_, true> { toks: Toks::new(std::mem::take(&mut toks)), pos: 0, max_look: 0, peek_end: 0,${placeInitRs(ir)}${rsPrattInit(ir)}${rsParserInit('&self.text', 'self', 'self.gw')} b: if edit.is_some() { std::mem::take(&mut self.b) } else { CstBuilder::default() }, scratch: Vec::new() };${rsNeed('cfm') ? ' p.cfm_open();' : ''}
            if let (Some(_), Some(o)) = (edit, old_root) { p.b.edit_room(o, self.baseline); }
            let nb = p.b.arena_len();
            std::mem::swap(&mut p.st, &mut self.st);
${REC_ROWS_RS && ir.slash ? `            if self.soft {
                // parse()'s verdict first, as parse_total's: with slash forms it may accept; the text then keeps parse()'s tree, no strict error
                let tk = p.toks.take();
                match strict_of_doc(&mut p, &self.text, &self.toks, self.flags.first().map_or(tk.len(), |k| *k as usize), &tk, edit) {
                    Some((d, more)) => { self.soft_strict = Some(d); self.soft_more = more; }
                    None => {
                        let mut cb = CstBuilder::default();
                        let mut g = parse_begin::<_, true>(${rsLt() ? '&self.text, ' : ''}&mut cb${G(', self.gw')});
                        match strict_in(&mut g.p, &mut g.lex, &self.text) {
                            Ok(h) => {
                                let (toks, tr) = (g.p.toks.take(), std::mem::take(&mut g.p.tr));
                                drop(g);
                                std::mem::swap(&mut p.st, &mut self.st);
                                self.st.ok = false; self.st.rec_tree = false;
                                self.rtree = Some(h);${docBackRs()}
                                self.b = cb; self.b.toks = toks;
                                self.tr = tr; self.tr.gs = Some(tk);
                                return 0;
                            }
                            Err(d) => self.soft_strict = Some(d),
                        }
                    }
                }
                p.toks = Toks::new(tk); p.tr = p.tr.open(); p.toks_new();${rsNeed('cfm') ? ' p.cfm_open();' : ''}
                p.tr.tot = true;   // (total tokens: a demand lexes totally again)
            }
` : ''}            ${STAY_RS ? `if let (Some(mut kept), Some((a, b)), Some((_, _, _, bd)), Some(r)) = (kept, held, edit, old_root) {
                // The edit left the tokens as the parse reads them (every token's end at or before a stays, the others move by bd): the tree stays
                // (a node names its tokens, one without a child its place), its rows too, its diagnostics move, where the lexer's errors are the same too.
                let _ = a;
                let at = |p: isize| if p >= b { p + bd } else { p };
                let lx = lex_diags(&self.text, &p.toks, &self.flags);
                if p.st.ok && lx.len() == kept.lx.len() && lx.chunks(4).zip(kept.lx.chunks(4)).all(|(x, y)| x[0] == at(y[0]) && x[2] == y[2] && x[3] == y[3])${mend ? `
                    && (kept.rep.is_empty() || !mend_ask(&self.text, &p.toks.v))   // (a text that parses was not asked)
                ` : ' '}{
                    if bd != 0 {
                        p.st.ln = self.text.len() as isize;
                        // (the nodes without a child, which alone hold a place in the text: found at the first edit the tree is kept over)
                        let nodes = &mut p.b.nodes;
                        for i in kept.voids.get_or_insert_with(|| (0..nodes.len() as u32).filter(|i| nodes[*i as usize].kid_count == 0).collect()) {
                            let nd = &mut nodes[*i as usize];
                            nd.kid_start = at(nd.kid_start as isize) as u32;
                        }
                    }
                    for x in kept.rep.chunks_exact_mut(3) { if !(${repairAtToken('x[0]', 'x[2]')}) { x[1] = at(x[1]); } }
                    self.errs = total_errs(&self.text, &p.toks, &kept.rep, lexd);
                    if let Some(no) = &mut kept.no {
                        no.off = at(no.off); no.end = at(no.end);
                        if no.rel_off >= 0 { no.rel_off = at(no.rel_off); no.rel_end = at(no.rel_end); }
                        self.strict = Some(diagnostic_of(&self.text, *no));
                    }
                    kept.lx = lx;
                    let n = p.st.th.len();
                    std::mem::swap(&mut p.st, &mut self.st);
                    self.rtree = Some(r); self.stay = Some(kept);
                    self.b = p.b; doc_keep_scratch(&mut self.b, p.scratch);${docBackRs()} self.b.toks = p.toks.v;
                    if self.validate { assert_rows(&self.b, &self.st.tb, &self.st.th, r, self.st.n); }
                    return n;
                }
            }
            ` : ''}match edit { Some((prefix, suf, td, bd)) => p.st.begin(true, prefix, suf, td, bd, p.toks.len(), self.text.len()), None => p.st.begin(false, 0, 0, 0, 0, p.toks.len(), self.text.len()) }${REC_ROWS_RS ? `
            let ck = p.b.checkpoint();` : ''}
            ${hasSlashSkips(ir) ? `p.tr.sl_ok = old.is_none()${REC_ROWS_RS ? ' && !self.soft' : ''};   // (the opening lex records its slash tokens; an edit keeps no list${REC_ROWS_RS ? ", nor does a soft text's strict run" : ''})\n            ` : ''}${STAY_RS && ir.elements?.signature ? 'p.tr.sig = was_sig && edit.is_some();   // (a row adopted may be of a parse that asked)\n            ' : ''}let fr = p.sparse_${ir.entry}();${ir.slash ? '\n            let lexes = p.lex_end();' : ''}
            let entry_ok = fr.is_some();
            let root = match fr { Some(fr) if ${ir.slash ? 'lexes && ' : ''}p.pos == p.toks.len() && p.deep_at < 0 => Some(fr.root()), _ => None };${REC_ROWS_RS ? `${mend ? `
            if root.is_none() {
                let t = ${ir.slash ? 'p.tr.gs.as_ref().unwrap_or(&p.toks.v)' : '&p.toks.v'};
                ask = mend_ask(&self.text, t);
                if ask { mts = mended_of(&self.text, t${gwRs(ir, 'p.gw')}); }
            }` : ''}
            if root.is_none()${mend ? ' && mts.is_none()' : ''} {
                // The recovering parse records and adopts too, in this parser (its builder holds the old tree an
                // adopted row's node is in): its table starts again (the strict run's rows are not the tree's).
                let strict = if ${ir.slash ? 'p.tr.any || ' : ''}self.soft { None } else { Some(rejected(&p, &self.text, entry_ok)) };${STAY_RS ? '\n                let no = if self.soft { None } else { Some(rejected_at(&p, entry_ok)) };' : ''}${STAY_RS && ir.elements?.signature ? '\n                let sig = p.tr.sig;' : ''}
                p.b.restore(ck);
                p.st.tn = 0; p.st.r_hint = 0; p.st.rb = 0; p.st.rcv = true;
                let (h, errs, ${STAY_RS ? 'rep' : '_'}, _) = recover_toks(&mut p, &self.text, lexd, &mut self.mo${mend ? `, false, None${own ? ', &mut own' : ''}` : ''});
                // (the table is the rows of the tree; no row was counted where it was adopted: end counts them)
                p.st.rcv = false;
                if let (Some(_), Some(o), Some(r)) = (edit, old_root, h) { self.live_ok &= p.b.live_after(o, r, nb, self.validate); }
                let n = p.st.end(true);
                ${ir.slash ? 'if p.tr.any { p.st.ok = false; p.st.th.clear(); } p.st.rec_tree = p.st.ok;' : 'p.st.rec_tree = true;'}
                std::mem::swap(&mut p.st, &mut self.st);
                self.strict = strict; self.rtree = h; self.errs = errs;
                if edit.is_none() { self.baseline = p.b.arena_len(); }
                self.b = p.b; doc_keep_scratch(&mut self.b, p.scratch);${docBackRs()} self.b.toks = p.toks.v;
${STAY_RS ? `${ir.elements?.signature ? '                self.tr.sig |= sig;\n' : ''}                if self.st.ok${mend ? ' && !ask' : ''}${ir.elements?.signature ? ' && !self.tr.sig' : ''} { self.stay = Some(Stay { rep, lx: lex_diags(&self.text, &self.b.toks, &self.flags), no, voids: None }); }
` : ''}                if self.validate${ir.slash ? ' && self.st.ok' : ''} { if let Some(r) = h { assert_rows(&self.b, &self.st.tb, &self.st.th, r, self.st.n); } }
                return n;
            }` : ''}
            if let (Some(_), Some(o), Some(r)) = (edit, old_root, root) { self.live_ok &= p.b.live_after(o, r, nb, self.validate); }
            let n = p.st.end(root.is_some());${ir.slash ? '\n            if p.tr.any { p.st.ok = false; p.st.th.clear(); }' : ''}
            std::mem::swap(&mut p.st, &mut self.st);
${REC_ROWS_RS ? `${mend ? '            if root.is_some() {\n' : ''}            // (a text with lexer diagnostics only: the tree is held as a recovered one)
            ${ir.slash ? 'let lexd = if self.soft && p.tr.any { lex_diagnostics(&self.text, &p.toks, &lex_flags(&self.text, &p.toks)) } else { lexd };\n            ' : ''}if lexd.is_empty() { self.root = root; } else { self.rtree = root; self.errs = lexd; self.st.rec_tree = self.st.ok; }
            if edit.is_none() { self.baseline = p.b.arena_len(); }
            self.b = p.b; doc_keep_scratch(&mut self.b, p.scratch);${docBackRs()} self.b.toks = p.toks.v;
${STAY_RS ? `            if self.st.ok && !self.errs.is_empty()${ir.elements?.signature ? ' && !self.tr.sig' : ''} { self.stay = Some(Stay { rep: Vec::new(), lx: lex_diags(&self.text, &self.b.toks, &self.flags), no: None, voids: None }); }
` : ''}            if self.validate${ir.slash ? ' && self.st.ok' : ''} { if let Some(r) = root { assert_rows(&self.b, &self.st.tb, &self.st.th, r, self.st.n); } }
            return n;
${mend ? `            }
            self.st.rec_tree = false;
            if !(${ir.slash ? 'p.tr.any || ' : ''}self.soft) { self.strict = Some(rejected(&p, &self.text, entry_ok)); }
            ${rsNeed('bm_at') ? 'self.bm = p.bm; self.bm_log = p.bm_log; ' : ''}${cfmStays() ? 'self.cfm = p.cfm; ' : ''}${ir.slash ? 'toks = p.tr.gs.take().unwrap_or(p.toks.v); self.tr = p.tr;' : 'toks = p.toks.v;'}
` : ''}` : `            if root.is_some() {
                self.root = root; if edit.is_none() { self.baseline = p.b.arena_len(); }
                self.b = p.b; doc_keep_scratch(&mut self.b, p.scratch);${docBackRs()} self.b.toks = p.toks.v;
                return n;
            }
            ${ir.slash ? 'if !p.tr.any { self.strict = Some(rejected(&p, &self.text, entry_ok)); }' : 'self.strict = Some(rejected(&p, &self.text, entry_ok));'}
            ${rsNeed('bm_at') ? 'self.bm = p.bm; self.bm_log = p.bm_log; ' : ''}${cfmStays() ? 'self.cfm = p.cfm; ' : ''}${ir.slash ? 'toks = p.tr.gs.take().unwrap_or(p.toks.v); self.tr = p.tr;' : 'toks = p.toks.v;'}
`}` : `            let mut p = Parser::<_, true> { toks: Toks::new(std::mem::take(&mut toks)), pos: 0, max_look: 0, peek_end: 0,${placeInitRs(ir)}${rsPrattInit(ir)}${rsParserInit('&self.text', 'self', 'self.gw')} b: CstBuilder::default(), scratch: Vec::new() };${rsNeed('cfm') ? ' p.cfm_open();' : ''}
            ${hasSlashSkips(ir) ? 'p.tr.sl_ok = _old.is_none();   // (the opening lex records its slash tokens; an edit keeps no list)\n            ' : ''}let fr = p.parse_${ir.entry}();${ir.slash ? '\n            let lexes = p.lex_end();' : ''}
            let entry_ok = fr.is_some();
            if let Some(fr) = fr { if ${ir.slash ? 'lexes && ' : ''}p.pos == p.toks.len() && p.deep_at < 0 {
                self.root = Some(fr.root()); self.baseline = p.b.arena_len();
                self.b = p.b; doc_keep_scratch(&mut self.b, p.scratch);${docBackRs()} self.b.toks = p.toks.v;
                return 0;
            } }
            ${ir.slash ? 'if !p.tr.any { self.strict = Some(rejected(&p, &self.text, entry_ok)); }' : 'self.strict = Some(rejected(&p, &self.text, entry_ok));'}
            ${rsNeed('bm_at') ? 'self.bm = p.bm; self.bm_log = p.bm_log; ' : ''}${cfmStays() ? 'self.cfm = p.cfm; ' : ''}${ir.slash ? 'toks = p.tr.gs.take().unwrap_or(p.toks.v); self.tr = p.tr;' : 'toks = p.toks.v;'}
`}        }
${REC_ROWS_RS && !mend ? '' : `        // the recovery (${REC_ROWS_RS ? 'over the mended tokens' : "a soft text's strict run is here: it may accept"})
        let mut p = Parser::<_, true> { toks: Toks::new(toks), pos: 0, max_look: 0, peek_end: 0,${placeInitRs(ir)}${rsPrattInit(ir)}${rsParserInit('&self.text', 'self', 'self.gw')} b: CstBuilder::default(), scratch: Vec::new() };${rsNeed('cfm') ? ' p.cfm_open();' : ''}
${REC_ROWS_RS ? '' : `${ir.slash || cut ? `        if self.soft {
            // parse()'s verdict first, as parse_total's: a soft text it accepts keeps its tree, no strict error
            let tk = p.toks.take();
            match strict_in(&mut p, &mut LexStacks::default(), &self.text) {
                Ok(h) => {
                    self.rtree = Some(h);
                    self.b = p.b; doc_keep_scratch(&mut self.b, p.scratch);${docBackRs()} self.b.toks = p.toks.v;
                    ${gsRs} = Some(tk);
                    return 0;
                }
                Err(d) => { self.soft_strict = Some(d); p.toks.set(tk);${ir.slash ? ' p.tr = p.tr.open(); p.toks_new();' : rsToksNew(ir, 'p')}${rsNeed('cfm') ? ' p.cfm_open();' : ''} }
            }
        }
` : ''}`}        let (h, errs) = ${REC_ROWS_RS ? `{ let (h, errs, _, _) = recover_toks(&mut p, &self.text, lexd, &mut self.mo, true, mts${own ? ', &mut own' : ''}); (h, errs) }` : `if self.soft { let (h, errs, _, _) = total_toks(&mut p, &self.text, true, lexd, &mut self.mo${own ? ', &mut own' : ''}); (h, errs) } else { let (h, errs, _, _) = recover_toks(&mut p, &self.text, lexd, &mut self.mo${mend ? `, true, None${own ? ', &mut own' : ''}` : ''}); (h, errs) }`};
        self.rtree = h; self.errs = errs;
        self.b = p.b; doc_keep_scratch(&mut self.b, p.scratch);${docBackRs()} self.b.toks = p.toks.v;${own ? ' self.own = own;' : ''}
        0
`}    }
}
${PART_RS ? `/// A lexer error as parse()'s diagnostic.
fn lex_diag(src: &str, e: LexErr) -> Diagnostic {
    let le = lex_error(src, e);
    Diagnostic { offset: le.offset, end: std::cmp::max(e.end as usize, le.offset), message: le.message, related: None }
}
${J ? `/// parse() of a document's text: its root and tokens, or its error, and whether a lexer error after what was read would stand before that. The
/// tokens (tk) and rows (edit) before the first flagged one, k, are parse()'s too; the strict lexer goes on from there only as far as the
/// parse examines (relex_strict). p's table is put back, and its nodes where it rejects.
` : `/// parse()'s error of a document's text, of which its total lex found an error, and whether a lexer error after what was read would stand
/// before it; None: ask over the whole text (the parse demanded a slash form${cut ? ', or accepts' : ''}). Before the first token with an error (k) the total lex's
/// tokens (tk) are the strict one's: the strict lexer goes on from there only as far as the parse examines (relex_strict), and the parse
/// adopts the document's rows before k (edit: where it reuses the tree in p's builder), none after the edit. p's nodes and table are put back.
`}fn strict_of_doc<'a>(p: &mut Parser<'a, CstBuilder>, src: &str, metas: &[AlignMeta], k: usize, tk: &[Tok], edit: Option<(usize, usize, isize, isize)>) -> ${J ? 'Result<(i32, Vec<Tok>), (Diagnostic, bool)>' : 'Option<(Diagnostic, bool)>'} {
    let ck = p.b.checkpoint();
    let mut n = 64isize;
    loop {
        let (w, at, all, se) = relex_strict(src, metas, tk, k as isize, n${gwRs(ir, 'p.gw')});
        let mut toks = Vec::with_capacity(at as usize + w.len());
        toks.extend_from_slice(&tk[..at as usize]); toks.extend(w);
        let len = toks.len();
        p.toks = Toks::new(toks);${ir.slash ? ' p.tr = p.tr.open(); p.toks_new();' : rsToksNew(ir, 'p')}${rsNeed('cfm') ? ' p.cfm_open();' : ''}
        p.dep_reset();
${tplCookedUsed(ir) ? '        p.tf = -1;\n' : ''}        match edit {
            Some((prefix, suf, td, bd)) => { p.st.begin(true, prefix, suf, td, bd, tk.len(), src.len()); p.st.prefix = prefix.min(k).min(len) as isize; p.st.suf = 1 << 30; } // (len: the tokens may stop before k, and a row past them must not be adopted)
            None => p.st.begin(false, 0, 0, 0, 0, tk.len(), src.len()),
        }
        let fr = p.sparse_${ir.entry}();
        let far = p.look_end() as usize;
${ir.slash ? `        p.lex_end();
        let any = p.tr.any;
` : ''}        let accepted = fr.is_some() && p.pos == p.toks.len() && p.deep_at < 0;
${J ? `        if let (Some(fr), true, None) = (&fr, accepted && (all || far < len), se) { let h = fr.root(); p.st.hold(); return Ok((h, p.toks.take())); }
` : ''}        let d = match se { Some(e) => lex_diag(src, e), None => rejected(p, src, fr.is_some()) };
        p.b.restore(ck);
        p.st.hold();
        p.scratch.clear();
        p.pos = 0;
        p.look_reset();
        p.dep_reset();
${tplCookedUsed(ir) ? '        p.tf = -1;\n' : ''}        p.capped = false; p.form = 0; p.tail = false; p.ctx = ${G(`p.gw & ${GOAL_CTX_RS}`, '0')};
${ir.slash ? '        if any { return None; }\n' : ''}        if !all && far >= len { n *= 4; continue; }
${J ? '        return Err((d, !all));' : `        if accepted && se.is_none() { ${cut ? 'return None;' : 'panic!("parseTotal: a total lex found an error in a text the strict parse accepts");'} }
        return Some((d, !all));`}
    }
}
` : ''}
/// parse_with that also parses a rejected text: an accepted text gives parse_with's root and no
/// errors; a rejected one gives a tree all the same, with its repairs (recovery-family.ts):
/// \`$missing\` nodes (zero-width, no children) where a literal or token the parse required is
/// absent, \`$error\` nodes over tokens it skipped, and one diagnostic per repair, in order; and the
/// error of the strict parse (where it stopped: the interpreter's primary error, with the farthest
/// token it examined as its related location; None for an accepted text). A repair is placed where
/// the fix goes, which can lie before the place the strict parse noticed the error. A text the lexer
/// refuses, or one of more tokens than a tree can name, gives None and parse()'s error. It does not panic on input.
pub fn parse_total<'a, B: Builder + Default>(src: &'a str, b: &mut B) -> (Option<B::H>, Vec<Diagnostic>, Option<Diagnostic>) {${G(` parse_total_goal(src, b, None) }
/// parse_total of a parse that begins in \`goal\`.
pub fn parse_total_goal<'a, B: Builder + Default>(src: &'a str, b: &mut B, goal: Option<Goal>) -> (Option<B::H>, Vec<Diagnostic>, Option<Diagnostic>) {`)}
    let (h, errs, strict, _) = parse_total_${G('in(src, b, goal_word(goal))', 'work(src, b)')};
    (h, errs, strict)
}
/// The strict error of src, from the parser of the run that rejected it. The examined extent is the
/// furthest of every top-level entry's (look_end holds the last one's).
fn rejected<'a, B: Builder>(p: &Parser<'a, B>, src: &str, entry_ok: bool) -> Diagnostic {
${ir.slash ? `    if let Some(e) = p.tr.lx_e {   // (the text's lex error in the forms the run demanded)
        let le = lex_error(src, e);
        return Diagnostic { offset: le.offset, end: std::cmp::max(e.end as usize, le.offset), message: le.message, related: None };
    }
` : ''}    diagnostic_of(src, rejected_at(p, entry_ok))
}
fn rejected_at<'a, B: Builder>(p: &Parser<'a, B>, entry_ok: bool) -> Diag {
    let look = p.look_end();
    reject_diag(&p.toks, p.pos, entry_ok, look${tplCookedUsed(ir) ? ', p.tf, p.tq' : ''}, p.deep_at${ir.slash ? ', p.tr.conf' : ''})
}
/// parse()'s error of a text a total lex found an error in: the strict lex's, or the strict parse's
/// over its tokens (a strict parse that accepts would be a total lex that changed a valid text's
/// tokens: loud), run in p (its tokens are the strict lex's after it; the parse state is reset).
${ir.slash || cut ? `${ir.slash ? `/// (With slash forms parse() reads the tokens before a lex error, and the forms it demands may lex: Ok, its root.)` : '/// (A text whose raw body the total lex cut it may accept: a raw element that needs no end. Ok, its root.)'}
fn strict_in<'a, B: Builder>(p: &mut Parser<'a, B>, lex: &mut LexStacks, src: &str) -> Result<B::H, Diagnostic> {
${ir.slash ? '    lex_tr(p, lex, src, false);' : `    ${lexReadsGoal(ir) ? 'lex.gw = p.gw;\n    ' : ''}if let Some(e) = p.toks.edit(|t| lex_into(src, t, lex)) { return Err(lex_diag(src, e)); }${rsToksNew(ir, 'p')}${rsNeed('cfm') ? ' p.cfm_open();' : ''}`}
` : `fn strict_in<'a, B: Builder>(p: &mut Parser<'a, B>, lex: &mut LexStacks, src: &str) -> Diagnostic {
    ${lexReadsGoal(ir) ? 'lex.gw = p.gw;\n    ' : ''}if let Some(e) = p.toks.edit(|t| lex_into(src, t, lex)) {
        let end = if e.end > e.off { e.end as usize } else { e.off as usize };
        let le = lex_error(src, e);
        return Diagnostic { offset: le.offset, end, message: le.message, related: None };
    }
`}    p.scratch.clear();
    let ck = p.b.checkpoint();
    p.dep_reset();
${tplCookedUsed(ir) ? '    p.tf = -1;\n' : ''}    let fr = p.parse_${ir.entry}();
    ${ir.slash ? 'if p.lex_end() { if let Some(fr) = &fr { if p.pos == p.toks.len() && p.deep_at < 0 { return Ok(fr.root()); } } }' : cut ? 'if let Some(fr) = &fr { if p.pos == p.toks.len() && p.deep_at < 0 { return Ok(fr.root()); } }' : `if fr.is_some() && p.pos == p.toks.len() && p.deep_at < 0 { panic!("parseTotal: a total lex found an error in a text the strict parse accepts"); }`}
    let d = rejected(p, src, fr.is_some());
    p.b.restore(ck);
    p.scratch.clear();
    p.pos = 0;
    p.look_reset();
    p.capped = false; p.form = 0; p.tail = false; p.ctx = ${G(`p.gw & ${GOAL_CTX_RS}`, '0')};
    ${ir.slash || cut ? 'Err(d)' : 'd'}
}
/// parse_total and the work its recovery took: the steps it interpreted, the attempts it made, the
/// most attempts one scope took, the repair-memory records its window scans walked.
pub fn parse_total_work<'a, B: Builder + Default>(src: &'a str, b: &mut B) -> (Option<B::H>, Vec<Diagnostic>, Option<Diagnostic>, (usize, usize, usize, usize)) {${G(` parse_total_in(src, b, 0) }
fn parse_total_in<'a, B: Builder + Default>(src: &'a str, b: &mut B, gw: u8) -> (Option<B::H>, Vec<Diagnostic>, Option<Diagnostic>, (usize, usize, usize, usize)) {`)}
    let mut g = parse_begin::<_, true>(${rsLt() ? 'src, ' : ''}b${G(', gw')});
    let (p, lex) = (&mut g.p, &mut g.lex);
    let lex_err = ${ir.slash ? 'lex_tr(p, lex, src, true)' : 'p.toks.edit(|t| lex_into_t(src, t, lex))'};
${hardLexTest(!!ir.indent, 'e.kind', '==', true) === null ? '' : `    if let Some(e) = lex_err { if ${hardLexTest(!!ir.indent, 'e.kind', '==', true)} {
        // A lexer error a total lex does not continue past: no root, and parse()'s error.
        return (None, hard_errs(src, e${ir.slash || lexReadsGoal(ir) ? G(', gw') : ''}), None, (0, 0, 0, 0));
    } }
`}    // The lexer's diagnostics (an unterminated token; a character no token begins with is a token
    // the repairs skip), and parse()'s error (strict_in); then the total tokens again.
    let mut lexd: Vec<Diagnostic> = Vec::new();
    let mut strict_lex: Option<Diagnostic> = None;
    if lex_err.is_some() {
        lexd = lex_diagnostics(src, &p.toks, &lex_flags(src, &p.toks));
        ${ir.slash || cut ? `match strict_in(p, lex, src) { Ok(h) => return (Some(h), Vec::new(), None, (0, 0, 0, 0)), Err(d) => strict_lex = Some(d) }
        ${ir.slash ? 'lex_tr(p, lex, src, true);' : `p.toks.edit(|t| lex_into_t(src, t, lex));${rsToksNew(ir, 'p')}${rsNeed('cfm') ? ' p.cfm_open();' : ''}`}` : `strict_lex = Some(strict_in(p, lex, src));
        p.toks.edit(|t| lex_into_t(src, t, lex));${rsToksNew(ir, 'p')}${rsNeed('cfm') ? ' p.cfm_open();' : ''}`}
    }
    let (h, errs, strict, w) = total_toks(p, src, lex_err.is_some(), lexd, &mut Vec::new()${own ? ', &mut None' : ''});${ir.slash ? `
    // (its tokens, in the forms this parse demanded, are more than a tree can name: no root, and parse()'s error)
    if let Some(e) = p.tr.lim { return (None, hard_errs(src, e${G(', gw')}), None, w); }` : ''}
    (h, errs, strict_lex.or(strict), w)
}
/// parse_total's diagnostics of a text it gives no root for (e: why): parse()'s one error.
#[cold]
fn hard_errs(src: &str, e: LexErr${ir.slash || lexReadsGoal(ir) ? G(', gw: u8') : ''}) -> Vec<Diagnostic> {
${ir.slash ? `    // (the lexer's in the forms the parse demands, or where it stopped before that)
    let mut cb = CstBuilder::default();
    let mut g = parse_begin::<_, true>(${rsLt() ? 'src, ' : ''}&mut cb${G(', gw')});
    if let Err(d) = strict_in(&mut g.p, &mut g.lex, src) { return vec![d]; }
` : `    let e = ${lexReadsGoal(ir) ? 'lex_into(src, &mut Vec::new(), &mut LexStacks { gw, ..LexStacks::default() })' : 'lex_all(src).1'}.unwrap_or(e);
`}    let end = if e.end > e.off { e.end as usize } else { e.off as usize };
    let le = lex_error(src, e);
    vec![Diagnostic { offset: le.offset, end, message: le.message, related: None }]
}
/// parse_total over a total lex's tokens in p: soft, whether the lex found an error it continued
/// past (lexd, its diagnostics). The strict error of a soft text (strict_of) is the caller's: it
/// needs a strict lex.
fn total_toks<'a, B: Builder>(p: &mut Parser<'a, B>, src: &str, soft: bool, ${ir.slash ? 'mut ' : ''}lexd: Vec<Diagnostic>, mo: &mut Vec<isize>${ownPar}) -> (Option<B::H>, Vec<Diagnostic>, Option<Diagnostic>, (usize, usize, usize, usize)) {
    p.scratch.clear();
    let ck = p.b.checkpoint();
    p.dep_reset();
${tplCookedUsed(ir) ? '    p.tf = -1;\n' : ''}${ir.slash ? '    p.tr.tot = soft;   // (total tokens: a demand lexes totally again)\n' : ''}    let fr = p.parse_${ir.entry}();
${ir.slash ? `    let ok = p.lex_end();
` : ''}    if let Some(fr) = &fr { if ${ir.slash ? 'ok && ' : ''}p.pos == p.toks.len() && p.deep_at < 0 { ${ir.slash ? 'if soft && p.tr.any { lexd = lex_diagnostics(src, &p.toks, &lex_flags(src, &p.toks)); } ' : ''}return (Some(fr.root()), lexd, None, (0, 0, 0, 0)); } }
${ir.slash ? `    if !soft && p.tr.any {
        // The run began with the total lex's tokens and went on, from its first demand, with the strict lex's. For some texts (an element
        // that does not end) the two differ, and what it noted before is an index into the first: its error is a strict run's from the start.
        p.b.restore(ck);
        let t = p.tr.gs.take().unwrap_or_else(|| p.toks.take());
        p.pos = 0;
        p.look_reset();
        p.capped = false; p.form = 0; p.tail = false; p.ctx = ${G(`p.gw & ${GOAL_CTX_RS}`, '0')};
        let d = match strict_in(p, &mut LexStacks::default(), src) { Ok(h) => return (Some(h), Vec::new(), None, (0, 0, 0, 0)), Err(d) => d };
        p.tr.gs = Some(t);
        let (h, errs, _, w) = recover_toks(p, src, lexd, mo${ownNone});
        return (h, errs, Some(d), w);
    }
` : ''}    let strict = if soft { None } else { Some(rejected(p, src, fr.is_some())) };
    p.b.restore(ck);
    let (h, errs, _, w) = recover_toks(p, src, lexd, mo${ownNone});
    (h, errs, strict, w)
}
/// A recovering parse's diagnostics: its repairs (rep, three ints each: repair_diag's) and the lexer's (lexd), in offset order, the lexer's first
/// where both begin at one offset.
fn total_errs(src: &str, toks: &[Tok], rep: &[isize], lexd: Vec<Diagnostic>) -> Vec<Diagnostic> {
    let mut errs: Vec<Diagnostic> = rep.chunks_exact(3).map(|x| diagnostic_of(src, repair_diag(toks, x[0], x[1] as usize, x[2]))).collect();
    for d in lexd { let k = errs.iter().position(|x| x.offset >= d.offset).unwrap_or(errs.len()); errs.insert(k, d); }
    errs
}
/// The recovering parse of p's tokens (a new parser, or after a strict run, its builder restored); mo: the memo
/// list, cut here and given back (a document keeps it for its next parse, so the memo allocates once).
fn recover_toks<'a, B: Builder>(p: &mut Parser<'a, B>, src: &str, ${ir.slash ? 'mut ' : ''}lexd: Vec<Diagnostic>, mo: &mut Vec<isize>${mend ? `, mend: bool, mts: Option<Mended>${ownPar}` : ''}) -> (Option<B::H>, Vec<Diagnostic>, Vec<isize>, (usize, usize, usize, usize)) {
${mend ? `    if mend {
        let ts = ${ir.slash ? 'p.tr.gs.take().unwrap_or_else(|| p.toks.take())' : 'p.toks.take()'};
        if let Some(${ir.slash ? '(t, went)' : 't'}) = mts.or_else(|| mended_of(src, &ts${gwRs(ir, 'p.gw')})) {
            let ck = p.b.checkpoint();
            let d = lex_diagnostics(src, &t, &lex_flags(src, &t));
            ${ir.slash ? 'p.tr.md = true;\n            p.tr.went = went;\n            p.tr.gs = Some(t);' : `p.toks.edit(|l| *l = t);${rsToksNew(ir, 'p')}${rsNeed('cfm') ? ' p.cfm_open();' : ''}`}
            let r = recover_toks(p, src, d, mo, false, None${own ? ', own' : ''});${ir.slash ? '\n            p.tr.md = false;' : ''}
            if !r.1.is_empty()${ir.slash ? ' || p.tr.lim.is_some()' : ''} { ${ir.slash ? 'p.tr.gs' : '*own'} = Some(ts); return r; }
            p.b.restore(ck);
        }
        ${ir.slash ? 'p.tr.gs = Some(ts);' : `p.toks.edit(|l| *l = ts);${rsToksNew(ir, 'p')}${rsNeed('cfm') ? ' p.cfm_open();' : ''}`}
    }
` : ''}${ir.slash ? `    // (it demands slash forms as the strict run does, from the total lex's tokens again)
    if let Some(t) = p.tr.gs.take() { p.toks.set(t); p.toks_new();${rsNeed('cfm') ? ' p.cfm_open();' : ''}${hasSlashSkips(ir) ? ' p.tr.sl_ok = false;' : ''} }
    p.tr.any = false; p.tr.lx_e = None; p.tr.tot = true; p.kp_end();
` : ''}    p.scratch.clear();
    p.pos = 0;
    p.look_reset();
    p.dep_reset();
    p.capped = false; p.form = 0; p.tail = false; p.ctx = ${G(`p.gw & ${GOAL_CTX_RS}`, '0')};
    let tab_rt: &'static [isize] = TAB_RT.get_or_init(|| unpack_ints(TABS_RT));
    mo.clear();
    let mut rv = Recov { p, marks: Vec::with_capacity(256), rm: fresh_rm(), mo: std::mem::take(mo), ${ir.container && !ir.container.back ? 'opens: Vec::new(), ' : ''}tab_rt, fin_off: 0, op_n: 0, op_end: 0, steps: 0, scanned: 0 };
    ${endsLoops(ir) ? 'rv.p.repairs = true; rv.ri_total(); rv.p.repairs = false;' : 'rv.ri_total();'}
    *mo = std::mem::take(&mut rv.mo);
    if rv.p.scratch.len() != 1 { panic!("the builder kept no node for the root rule of a recovered parse (a Builder must return one for the entry rule)"); }
    let root = rv.p.scratch[0];${ir.slash ? `
    rv.p.kp_end(); rv.p.tr.lg.clear();
    rv.p.tr.lim = too_many(&rv.p.toks);
    if rv.p.tr.any { lexd = lex_diagnostics(src, &rv.p.toks, &lex_flags(src, &rv.p.toks)); }` : ''}
    let rep = rv.rm[${RM_DIAGS}..].to_vec();
    let errs = total_errs(src, &rv.p.toks, &rep, lexd);
    (Some(root), errs, rep, (rv.steps as usize, rv.rm[${RM_ATT}] as usize, rv.rm[${RM_AMAX}] as usize, rv.scanned as usize))
}
`;
}

// The runner's batch-total mode (emit option `recovery`): NUL-separated inputs in, one line per
// input out: [accepted, [[off, end, message, relOff, relEnd, relMessage], ...]] (relOff -1: none).
// batch-interp <depth>: [accepted, steps, CST JSON or ""] per input, by parse_interpreted.
const RS_BATCH_INTERP = `    if args.get(1).map(|a| a.as_str()) == Some("batch-interp") {
        fn js(s: &str, out: &mut String) {
            out.push('"');
            for c in s.chars() { match c { '"' => out.push_str("\\\\\\""), '\\\\' => out.push_str("\\\\\\\\"), c if (c as u32) < 0x20 => out.push_str(&format!("\\\\u{:04x}", c as u32)), c => out.push(c) } }
            out.push('"');
        }
        let depth: isize = args[2].parse().unwrap();
        let mut out = String::new();
        for s in src.split('\\0') {
            let mut b = CstBuilder::default();
            let (root, steps) = parse_interpreted(s, &mut b, depth);
            out.push_str(&format!("[{},{},", root.is_some(), steps));
            match root { Some(h) => js(&cst_json_with(&b, h), &mut out), None => out.push_str("\\"\\"") }
            out.push_str("]\\n");
        }
        print!("{}", out);
        return;
    }
`;
// batch-trivia (EmitOptions.trivia): NUL-separated inputs in, one line per input out — the trivia
// spans of every gap between tokens as one flat JSON array of (start, end, kind) byte triples, or
// "!" for a lexer error.
const RS_BATCH_TRIVIA = `    if args.get(1).map(|a| a.as_str()) == Some("batch-trivia") {
        let mut out = String::new();
        for s in src.split('\\0') {
            match tokenize(s) {
                Ok(toks) => {
                    let mut v: Vec<isize> = Vec::new();
                    let mut prev = 0usize;
                    for t in &toks { v.extend(trivia(s, prev, t.off)); prev = t.end; }
                    v.extend(trivia(s, prev, s.len()));
                    out.push('[');
                    out.push_str(&v.iter().map(|n| n.to_string()).collect::<Vec<_>>().join(","));
                    out.push_str("]\\n");
                }
                Err(_) => out.push_str("!\\n"),
            }
        }
        print!("{}", out);
        return;
    }
`;
// batch-total-edit: NUL-separated edit-session payloads ({init, batches}) in, one line per session
// out: the TotalDoc's state after creation and after each batch, a JSON array of {r: tokens relexed
// (-1 at creation), e: the offset of the error the total lex stops at (-1: none), t: the tokens as
// flat (off, end, kid, lid, nl 0/1) runs, d: the lexer diagnostics as [off, end, message], s: validation}.
const RS_BATCH_TOTAL_EDIT = `    if args.get(1).map(|a| a.as_str()) == Some("batch-total-edit") {
        fn js(s: &str, out: &mut String) {
            out.push('"');
            for c in s.chars() { match c { '"' => out.push_str("\\\\\\""), '\\\\' => out.push_str("\\\\\\\\"), c if (c as u32) < 0x20 => out.push_str(&format!("\\\\u{:04x}", c as u32)), c => out.push(c) } }
            out.push('"');
        }
        fn row(g: &Diagnostic, out: &mut String) {
            out.push_str(&format!("[{},{},", g.offset, g.end)); js(&g.message, out);
            match &g.related { Some(r) => { out.push_str(&format!(",{},{},", r.offset, r.end)); js(&r.message, out); } None => out.push_str(",-1,-1,\\"\\"") }
            out.push(']');
        }
        fn state(d: &mut TotalDoc, r: isize, s: bool, u: isize, out: &mut String) {
            let e = d.lex_error().map_or(-1, |e| e.offset as isize);
            out.push_str(&format!("{{\\"r\\":{},\\"e\\":{},\\"s\\":{},\\"t\\":[", r, e, s));
            for (i, k) in d.tokens().iter().enumerate() { if i > 0 { out.push(','); } out.push_str(&format!("{},{},{},{},{}", k.off, k.end, k.kid, k.lid, k.nl as u8)); }
            out.push_str("],\\"d\\":[");
            for (i, g) in d.lex_diagnostics().iter().enumerate() { if i > 0 { out.push(','); } out.push_str(&format!("[{},{},", g.offset, g.end)); js(&g.message, out); out.push(']'); }
            out.push_str("],\\"x\\":");
            match d.cst_json() { Some(j) => js(&j, out), None => out.push_str("null") }
            out.push_str(",\\"g\\":[");
            for (i, g) in d.errors().iter().enumerate() { if i > 0 { out.push(','); } row(g, out); }
            out.push_str("],\\"p\\":");
            match d.strict() { Some(g) => { let g = g.clone(); row(&g, out) } None => out.push_str("null") }
            out.push_str(&format!(",\\"u\\":{}}}", u));
        }
        let mut out = String::new();
        for s in src.split('\\0') {
            let (init, batches, _) = parse_edit_session(s).unwrap();
            let mut d = TotalDoc::new(init);
            d.set_validate(true);
            out.push('[');
            state(&mut d, -1, true, -1, &mut out);
            for batch in &batches {
                let edits: Vec<Edit> = batch.iter().map(|&(s, e, ref t)| Edit { start: s, end: e, text: t.clone() }).collect();
                try_edit(|| d.edit(&edits));
                let a = *d.alignment().unwrap();
                out.push(',');
                state(&mut d, a.relexed as isize, a.stream_eq.unwrap() && a.tree_eq != Some(false), a.reused as isize, &mut out);
            }
            out.push_str("]\\n");
        }
        print!("{}", out);
        return;
    }
`;
// Both modes for a grammar with goals: `batch-total <goal>`, and a payload's "goal" (as batch and edit-session).
function goalTotalRs(modes: string, goals: readonly string[]): string {
  const pascal = (s: string): string => s[0]!.toUpperCase() + s.slice(1);
  const named = (of: string): string => `match ${of} { None => None,${goals.map((n) => ` Some(${J(n)}) => Some(Goal::${pascal(n)}),`).join('')} Some(n) => panic!("unknown goal {}", n) }`;
  const r: [string, string][] = [
    ['== Some("batch-total") {\n', `$&        let gw = goal_word(${named('args.get(2).map(|a| a.as_str())')});\n`], ['parse_total_work(s, &mut b)', 'parse_total_in(s, &mut b, gw)'],
    ['let (init, batches, _) =', 'let (init, batches, goal) ='], ['TotalDoc::new(init)', `TotalDoc::new_goal(init, ${named('goal.as_deref()')})`],
  ];
  return r.reduce((t, [at, to]) => { if (t.split(at).length !== 2) throw new Error(`rust runner: no single "${at}"`); return t.replace(at, to); }, modes);
}
const RS_BATCH_TOTAL = `    if args.get(1).map(|a| a.as_str()) == Some("batch-total") {
        fn js(s: &str, out: &mut String) {
            out.push('"');
            for c in s.chars() { match c { '"' => out.push_str("\\\\\\""), '\\\\' => out.push_str("\\\\\\\\"), c if (c as u32) < 0x20 => out.push_str(&format!("\\\\u{:04x}", c as u32)), c => out.push(c) } }
            out.push('"');
        }
        let mut out = String::new();
        for s in src.split('\\0') {
            let mut b = CstBuilder::default();
            let (root, errs, strict, (steps, attempts, amax, scanned)) = parse_total_work(s, &mut b);
            out.push_str(if root.is_some() { "[true,[" } else { "[false,[" });
            for (i, e) in errs.iter().enumerate() {
                if i > 0 { out.push(','); }
                out.push_str(&format!("[{},{},", e.offset, e.end)); js(&e.message, &mut out);
                match &e.related { Some(r) => { out.push_str(&format!(",{},{},", r.offset, r.end)); js(&r.message, &mut out); } None => out.push_str(",-1,-1,\\"\\""), }
                out.push(']');
            }
            out.push_str("],");
            match root { Some(h) => js(&cst_json_with(&b, h), &mut out), None => out.push_str("\\"\\"") }
            out.push_str(&format!(",{},{},{},", steps, attempts, amax));
            match &strict {
                Some(e) => {
                    out.push_str(&format!("[{},{},", e.offset, e.end)); js(&e.message, &mut out);
                    match &e.related { Some(r) => { out.push_str(&format!(",{},{},", r.offset, r.end)); js(&r.message, &mut out); } None => out.push_str(",-1,-1,\\"\\""), }
                    out.push(']');
                }
                None => out.push_str("null"),
            }
            out.push_str(&format!(",{}]\\n", scanned));
        }
        print!("{}", out);
        return;
    }
`;
function emitRunner(opts: EmitOptions = {}): string {
  // the runner's goal plumbing, for a grammar with goals (EmitOptions.goals)
  const RG = (s: string, f = ''): string => (opts.goals ? s : f);
    return `
// CLI runner (harness only): stdin -> CST JSON. Appended to the parser
// library by the gate (same file/crate, so it calls \`parse\`/\`write_json\` directly); NOT part
// of the parser.
fn skip_ws(s: &[u8], mut i: usize) -> usize { while i < s.len() && (s[i] as char).is_whitespace() { i += 1; } i }
fn parse_str(s: &[u8], mut i: usize) -> Option<(String, usize)> {
    if s.get(i)? != &b'"' { return None; }
    i += 1;
    let mut out = String::new();
    while i < s.len() {
        match s[i] {
            b'"' => return Some((out, i + 1)),
            b'\\\\' => { i += 1; if i >= s.len() { return None; }
                out.push(match s[i] { b'n' => '\\n', b'r' => '\\r', b't' => '\\t', b'"' => '"', b'\\\\' => '\\\\', b'/' => '/', c => c as char });
                i += 1; }
            // Decode UTF-8 properly: byte-as-char Latin-1 corrupted multi-byte (e.g. é → Ã©)
            // and made edit offsets disagree with go/ts JSON parsers.
            c if c < 0x80 => { out.push(c as char); i += 1; }
            _ => {
                let w = match s[i] { 0xC0..=0xDF => 2, 0xE0..=0xEF => 3, 0xF0..=0xF7 => 4, _ => return None };
                if i + w > s.len() { return None; }
                let ch = std::str::from_utf8(&s[i..i + w]).ok()?.chars().next()?;
                out.push(ch); i += w;
            }
        }
    }
    None
}
fn parse_num(s: &[u8], mut i: usize) -> Option<(usize, usize)> {
    let start = i;
    while i < s.len() && s[i].is_ascii_digit() { i += 1; }
    if i == start { return None; }
    s[start..i].iter().fold(Some(0usize), |a, &d| a.and_then(|n| n.checked_mul(10).and_then(|m| m.checked_add((d - b'0') as usize))))
        .map(|n| (n, i))
}
fn parse_triple(s: &[u8], mut i: usize) -> Option<((usize, usize, String), usize)> {
    if s.get(i)? != &b'[' { return None; }
    i = skip_ws(s, i + 1);
    let (a, mut i) = parse_num(s, i)?;
    i = skip_ws(s, i); if s.get(i)? != &b',' { return None; }
    i = skip_ws(s, i + 1);
    let (b, mut i) = parse_num(s, i)?;
    i = skip_ws(s, i); if s.get(i)? != &b',' { return None; }
    i = skip_ws(s, i + 1);
    let (t, mut i) = parse_str(s, i)?;
    i = skip_ws(s, i); if s.get(i)? != &b']' { return None; }
    Some(((a, b, t), i + 1))
}
fn parse_batch(s: &[u8], mut i: usize) -> Option<(Vec<(usize, usize, String)>, usize)> {
    if s.get(i)? != &b'[' { return None; }
    i = skip_ws(s, i + 1);
    let mut batch = Vec::new();
    if s.get(i)? == &b']' { return Some((batch, i + 1)); }
    loop {
        let (t, ni) = parse_triple(s, i)?;
        batch.push(t);
        i = skip_ws(s, ni);
        if s.get(i)? == &b']' { return Some((batch, i + 1)); }
        if s.get(i)? != &b',' { return None; }
        i = skip_ws(s, i + 1);
    }
}
fn parse_edit_session(s: &str) -> Option<(String, Vec<Vec<(usize, usize, String)>>, Option<String>)> {
    let b = s.as_bytes();
    let mut i = skip_ws(b, 0);
    if b.get(i)? != &b'{' { return None; }
    i = skip_ws(b, i + 1);
    let mut init = None;
    let mut batches = None;
    let mut goal = None;
    loop {
        let (key, ni) = parse_str(b, i)?;
        i = skip_ws(b, ni);
        if b.get(i)? != &b':' { return None; }
        i = skip_ws(b, i + 1);
        if key == "init" {
            let (v, ni) = parse_str(b, i)?;
            init = Some(v);
            i = skip_ws(b, ni);
        } else if key == "goal" {
            let (v, ni) = parse_str(b, i)?;
            goal = Some(v);
            i = skip_ws(b, ni);
        } else if key == "batches" {
            if b.get(i)? != &b'[' { return None; }
            i = skip_ws(b, i + 1);
            let mut bs = Vec::new();
            if b.get(i)? == &b']' { batches = Some(bs); i += 1; }
            else {
                loop {
                    let (batch, ni) = parse_batch(b, i)?;
                    bs.push(batch);
                    i = skip_ws(b, ni);
                    if b.get(i)? == &b']' { batches = Some(bs); i += 1; break; }
                    if b.get(i)? != &b',' { return None; }
                    i = skip_ws(b, i + 1);
                }
            }
        } else { return None; }
        if b.get(i)? == &b'}' { break; }
        if b.get(i)? != &b',' { return None; }
        i = skip_ws(b, i + 1);
    }
    Some((init?, batches?, goal))
}

// One edit-session payload ({init, batches}): the alignment JSON (None when it has none) and the
// CST JSON (None when the edited Doc rejects). A payload that does not decode panics.
fn edit_session(src: &str, fast: bool) -> (Option<String>, Option<String>) {
    let (doc, align) = edit_session_doc(src, fast);
    (align, doc.cst_json())
}
// A document's edit; a malformed edit (edit_range's panic) is rejected and the session goes on, any
// other panic propagates.
fn try_edit(edit: impl FnOnce()) {
    if let Err(p) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(edit)) {
        if !p.downcast_ref::<String>().is_some_and(|m| m.starts_with("edit: ")) { std::panic::resume_unwind(p); }
    }
}
// A document may be sent to another thread and read from several (its answers worked out when asked included).
const _: fn() = || { fn both<T: Send + Sync>() {} both::<Doc>(); };
// The edited Doc of a payload and its alignment JSON.
fn edit_session_doc(src: &str, fast: bool) -> (Doc, Option<String>) {
    let (init, batches, goal) = parse_edit_session(src).unwrap();${RG(`
    // a payload's "goal": the document's goal, kept through every edit
    let goal = goal.map(|n| match n.as_str() {${(opts.goals ?? []).map((n) => ` ${J(n)} => Goal::${n[0]!.toUpperCase()}${n.slice(1)},`).join('')} n => panic!("unknown goal {}", n) });
    let fresh = |s: String| -> Doc { if goal.is_none() { Doc::new(s) } else { Doc::new_with_goal(s, CstBuilder::default(), goal) } };`, `
    let _ = goal;
    let fresh = |s: String| -> Doc { Doc::new(s) };`)}
    let mut doc = fresh(init);
    if !fast { doc.set_validate(true); }
    for batch in &batches {
        let edits: Vec<Edit> = batch.iter().map(|&(s, e, ref t)| Edit { start: s, end: e, text: t.clone() }).collect();
        try_edit(|| doc.edit(&edits));
    }
    // (asked here for the first time: nothing is, between the edits)
    if !fast { assert_eq!(doc.lex_error(), fresh(doc.text().to_string()).lex_error(), "the document's lex_error, a new document's"); }
    let align = doc.alignment().map(|a| match (a.stream_eq, a.tree_eq) {
        (Some(eq), Some(te)) => format!("{{\\"oldN\\":{},\\"newN\\":{},\\"prefix\\":{},\\"suffix\\":{},\\"relexed\\":{},\\"reused\\":{},\\"streamEq\\":{},\\"treeEq\\":{}}}", a.old_n, a.new_n, a.prefix, a.suffix, a.relexed, a.reused, eq, te),
        (Some(eq), None) => format!("{{\\"oldN\\":{},\\"newN\\":{},\\"prefix\\":{},\\"suffix\\":{},\\"relexed\\":{},\\"reused\\":{},\\"streamEq\\":{}}}", a.old_n, a.new_n, a.prefix, a.suffix, a.relexed, a.reused, eq),
        (None, Some(te)) => format!("{{\\"oldN\\":{},\\"newN\\":{},\\"prefix\\":{},\\"suffix\\":{},\\"relexed\\":{},\\"reused\\":{},\\"treeEq\\":{}}}", a.old_n, a.new_n, a.prefix, a.suffix, a.relexed, a.reused, te),
        (None, None) => format!("{{\\"oldN\\":{},\\"newN\\":{},\\"prefix\\":{},\\"suffix\\":{},\\"relexed\\":{},\\"reused\\":{}}}", a.old_n, a.new_n, a.prefix, a.suffix, a.relexed, a.reused),
    });
    (doc, align)
}

fn main() {
    use std::io::Read;
    let mut src = String::new();
    std::io::stdin().read_to_string(&mut src).unwrap();
    let args: Vec<String> = std::env::args().collect();
    if args.len() > 1 && (args[1] == "edit-session" || args[1] == "edit-session-fast") {
        // the alignment is written before the CST is: a panic while writing the CST still reports it
        let (doc, align) = edit_session_doc(&src, args[1] == "edit-session-fast");
        if let Some(a) = align { eprintln!("{}", a); }
        match doc.cst_json() {
            Some(out) => print!("{}", out),
            None => { eprintln!("parse error"); std::process::exit(1); }
        }
        return;
    }
    // batch-edit-session(-fast): NUL-separated edit-session payloads in, one line per session out:
    // its alignment JSON (empty when it has none), a tab, then its CST JSON, or "-" when the edited
    // Doc rejects; "!" for a session that panicked (the caller re-runs that one alone). One process
    // start for a whole set of sessions.
    if args.len() > 1 && (args[1] == "batch-edit-session" || args[1] == "batch-edit-session-fast") {
        std::panic::set_hook(Box::new(|_| {}));
        let fast = args[1] == "batch-edit-session-fast";
        let mut out = String::new();
        for s in src.split('\\0') {
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| edit_session(s, fast))) {
                Ok((align, cst)) => {
                    out.push_str(align.as_deref().unwrap_or(""));
                    out.push('\\t');
                    out.push_str(cst.as_deref().unwrap_or("-"));
                }
                Err(_) => out.push('!'),
            }
            out.push('\\n');
        }
        print!("{}", out);
        return;
    }
${opts.recovery ? (opts.goals ? goalTotalRs(RS_BATCH_TOTAL + RS_BATCH_TOTAL_EDIT, opts.goals) : RS_BATCH_TOTAL + RS_BATCH_TOTAL_EDIT) + RS_BATCH_INTERP : ''}${opts.trivia ? RS_BATCH_TRIVIA : ''}${rsBatchCheck(opts)}    // batch: NUL-separated inputs in, one line per input out — the CST JSON, or "!" and the
    // message of the error. One process start for a whole corpus.
    if args.get(1).map(|a| a.as_str()) == Some("batch") {${RG(`
        // batch <goal>: every input parsed in that goal
        let gw = match args.get(2).map(|a| a.as_str()) { None => 0,${(opts.goals ?? []).map((n) => ` Some(${J(n)}) => goal_word(Some(Goal::${n[0]!.toUpperCase()}${n.slice(1)})),`).join('')} Some(n) => panic!("unknown goal {}", n) };`)}
        let mut out = String::new();
        for s in src.split('\\0') {
            match ${RG('parse_in(s, gw)', 'parse(s)')} {
                Ok((p, root)) => write_json(&p, root, &mut out),
                Err(e) => { out.push('!'); out.push_str(&e.message.replace('\\n', " ")); }
            }
            out.push('\\n');
        }
        print!("{}", out);
        return;
    }
${opts.entries ? `    // batch-entry <rule>: as batch, each input parsed as that rule, by parse_with_entry.
    if args.get(1).map(|a| a.as_str()) == Some("batch-entry") {
        let e = match args[2].as_str() {${opts.entries.map((n) => ` ${J(n)} => Entry::${n[0]!.toUpperCase()}${n.slice(1)},`).join('')} n => panic!("unknown entry {}", n) };
        let mut out = String::new();
        let mut cb = CstBuilder::new();
        for s in src.split('\\0') {
            match parse_with_entry(s, &mut cb, e${RG(', None')}) {
                Ok(root) => out.push_str(&cst_json_with(&cb, root)),
                Err(e) => { out.push('!'); out.push_str(&e.message.replace('\\n', " ")); }
            }
            out.push('\\n');
        }
        print!("{}", out);
        return;
    }
` : ''}    // batch-doc: as batch, but each input is typed into an empty Doc (one edit), so the whole text
    // is parsed from tokens the Doc rebuilds from its metadata — the CST JSON, or "-" when that
    // Doc rejects (a lexer error included).
    if args.get(1).map(|a| a.as_str()) == Some("batch-doc") {
        std::panic::set_hook(Box::new(|_| {}));
        let mut out = String::new();
        for s in src.split('\\0') {
            let line = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let mut doc: Doc<CstBuilder> = Doc::new(String::new());
                doc.edit(&[Edit { start: 0, end: 0, text: s.to_string() }]);
                doc.cst_json()
            }));
            match line { Ok(Some(l)) => out.push_str(&l), _ => out.push('-') }
            out.push('\\n');
        }
        print!("{}", out);
        return;
    }
    // batch-tokens: NUL-separated inputs in, one line per input out — the token stream as a JSON
    // array of [kind, text, newline-before, lid], or "!" and the message for a lexer error.
    if args.get(1).map(|a| a.as_str()) == Some("batch-tokens") {
        std::panic::set_hook(Box::new(|_| {}));
        let js = |t: &str, out: &mut String| {
            out.push('"');
            for ch in t.chars() {
                match ch {
                    '"' => out.push_str("\\\\\\""),
                    '\\\\' => out.push_str("\\\\\\\\"),
                    c if (c as u32) < 0x20 => out.push_str(&format!("\\\\u{:04x}", c as u32)),
                    c => out.push(c),
                }
            }
            out.push('"');
        };
        let mut out = String::new();
        for s in src.split('\\0') {
            match tokenize(s) {
                Ok(toks) => {
                    out.push('[');
                    for (i, t) in toks.iter().enumerate() {
                        if i > 0 { out.push(','); }
                        out.push('['); js(t.kind, &mut out); out.push(','); js(t.text, &mut out); out.push_str(if t.nl { ",true," } else { ",false," }); out.push_str(&t.lid.to_string()); out.push(']');
                    }
                    out.push(']');
                }
                Err(e) => { out.push('!'); out.push_str(&e.message.replace('\\n', " ")); }
            }
            out.push('\\n');
        }
        print!("{}", out);
        return;
    }
    if args.get(1).map(|a| a.as_str()) == Some("tok-spans") {
        match ${RG('parse_in(&src, 0)', 'parse(&src)')} {
            Ok((p, root)) => {
                let nd = &p.b.nodes[root as usize];
                for i in 0..nd.kid_count {
                    let kv = p.b.kids[nd.kid_start as usize + i as usize];
                    if kv < 0 {
                        let (ti, tt) = decode_leaf(kv);
                        println!("{}\t{}\t{}", TT_NAMES[tt as usize], ti, ti + 1);
                    } else {
                        let k = &p.b.nodes[kv as usize];
                        println!("{}\t{}\t{}", RULE_NAMES[k.rule_id as usize], k.tok_start, k.tok_end);
                    }
                }
                println!("total\t0\t{}", p.pos);
            }
            Err(e) => { eprintln!("{}", e); std::process::exit(1); }
        }
        return;
    }
    match ${RG('parse_in(&src, 0)', 'parse(&src)')} {
        Ok((p, root)) => { let mut out = String::new(); write_json(&p, root, &mut out); print!("{}", out); }
        Err(e) => { eprintln!("{}", e); std::process::exit(1); }
    }
}
`;
}

// A prefix operator's level cap (parser-ir prefixCapTest): the lookup's match kept only below it.
function preCapRs(r: PrattRule): string { const c = prefixCapTest(r, 'min_bp', 'p.0'); return c === '' ? '' : `.filter(|${c.includes('p.0') ? 'p' : '_'}| ${c})`; }
