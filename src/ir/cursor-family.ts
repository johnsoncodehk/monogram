// Cursor family: the parser cursor's run-time helpers (the position moved back, the look extent,
// the recognize forms' token tests, the bracket check's scan), authored once in cursor.algo.ts (algo-TS) and printed as
// engine methods over the cursor's fields (algo-ir EngineField). This module instantiates it.

import { type Fn, type Lowering, printFns } from './algo-ir.ts';
import * as CU from './cursor.algo.gen.ts';
import { kidOf, type LexIdPlan, lidOf, type ParserIR, prattOpRow, tokenSetBits } from './parser-ir.ts';

/* THE END TOKEN. A target with one (Rust, Go) keeps it behind the last token of the list its parser reads, outside the list's
   length, so the token at the position is read without asking whether there is one: every test of it fails as it fails for "no
   token". It has no kind and no literal (0, 0: rows of every id table, members of no set), and it begins on a new line with every flag
   set, so `sameLine` and the flag steps, which hold for a token WITHOUT the flag, do not hold for it. A total lex's unknown character
   has the ids (0, 0) too, so the end is never told by them: what asks for the end compares the position with the list's length.

   What holds the position at it (POSITION): pos starts at 0 and is moved
   - past a token that matched, which is never the end token (checkEndToken), or past the tokens gt_op read inside the list;
   - back to a position it had in this parse (a mark, a candidate's best, a kept run's end, the re-bind's start);
   - to the place of a token in a list lexed again (trail.algo.ts mapIdx: at most its length);
   - to the end of an adopted row, a number out of another parse's table: clamped to the list's length by the target.
   Recovery alone may set it further, to see whether the token after the next is a missing one's (riMkKid): it reads the kind there with
   the test for the end (enPeekKid) and sets the position back.
   A list lexed again may be shorter than a position held from before, so end tokens stand up to the LONGEST list this parse has had, and
   they are put back at every change of the list. Only the token at pos is read this way: a token further on is read as before. */
export const END_TOKEN = { off: 0, end: 0, kid: 0, lid: 0, nl: true, fl: 255 } as const;

// Whether the end token matches nothing of this grammar, asked at emission: no literal and no kind that a step, a set or an operator
// row accepts has its ids. (tokenSetBits refuses a set with id 0 itself. The rows are read without the slash demand's group, which
// prattOpRow gives a token of no literal: its arm asks for the regex kind before it demands.)
export function checkEndToken(ir: ParserIR, ids: LexIdPlan): void {
  const b = tokenSetBits(ids, ir.tokenSets);
  const row = (r: number): number[] => b.words.slice(r * b.width, (r + 1) * b.width);
  if ([...row(END_TOKEN.lid), ...row(b.kidBase + END_TOKEN.kid)].some((w) => w !== 0)) throw new Error('portable: a token set holds the end token');
  if (ids.lids[END_TOKEN.lid] !== '') throw new Error(`portable: the literal ${JSON.stringify(ids.lids[END_TOKEN.lid])} has the end token's id`);
  for (const r of ir.rules) if (r.kind === 'pratt' && (prattOpRow(r, ids).rows[END_TOKEN.lid] ?? 0) !== 0) throw new Error(`portable: ${r.name}: an operator row for the end token`);
}

/* WHAT A SLASH TOKEN IS (cursor.algo.ts slashTok): the one definition, which the lexers record by and the parsers find by. The token
   itself (its kind or its literal), for some the tokens before it (nearest first; at least three stand there), and `guess`: a parameter
   list can begin in it (lex-family.ts EL_GUESS_FN). They are the tokens a demand may give another reading: the regex token, the slash
   literals, and what follows a tag's end, which trail.algo.ts recode and retag may read again, as code or as an element's text. */
type TokId = { f: 'kid' | 'lid'; id: number };
export type SlashTok = { at: TokId; before: TokId[]; guess: boolean };
export function slashToks(ir: ParserIR, ids: LexIdPlan): SlashTok[] {
  const kid = (k: string): TokId => ({ f: 'kid', id: kidOf(ids, k) }), lid = (l: string): TokId => ({ f: 'lid', id: lidOf(ids, l) });
  const el = ir.elements, one = (at: TokId): SlashTok => ({ at, before: [], guess: false });
  return [one(kid(ir.slash!.regex)), ...ir.slash!.lits.map((l) => one(lid(l))), ...(el?.signature ? [
    { at: kid(el.text!), before: [lid(el.tagClose)], guess: true },
    { at: lid(el.signature.open), before: [lid(el.tagClose), kid(ir.identToken!), lid(el.tagOpen)], guess: false },
  ] : [])];
}
// Its test as a target's text. `tok(k, f)`: field f of the token k before the asked one (0: that one); `eq`: the target's equality;
// `room`: three tokens stand before it; `guess`: the call. beforeTest: the part about the tokens before it alone, which a lexer asks.
export type SlashTokText = { tok: (k: number, f: 'kid' | 'lid') => string; eq: string; room: string; guess: string };
export const beforeTest = (t: SlashTok, x: Omit<SlashTokText, 'guess'>): string => [x.room, ...t.before.map((b, k) => `${x.tok(k + 1, b.f)} ${x.eq} ${b.id}`)].join(' && ');
export const slashTokTest = (ir: ParserIR, ids: LexIdPlan, x: SlashTokText): string => slashToks(ir, ids).map((t) =>
  [`${x.tok(0, t.at.f)} ${x.eq} ${t.at.id}`, ...(t.before.length > 0 ? [beforeTest(t, x)] : []), ...(t.guess ? [x.guess] : [])].join(' && ')).join(' || ');

// `slash`: the grammar has slash forms (ParserIR.slash): the bracket checks ask slashIn before a skip. `end`: the target keeps END_TOKEN.
const cursorFns = (slash: boolean, end: boolean, place: boolean, ask: 'still' | 'moved' | 'none'): Fn[] => [CU.back({ place, still: ask === 'still', moved: ask === 'moved' }), ...(place ? [CU.unread(), CU.untake(), CU.opened()] : []), CU.lookEnd(), CU.lookReset(), ...(end ? [CU.here()] : []), CU.matchLitR({ end }), CU.matchTokR({ end }), CU.adjacent(), CU.followIn(), CU.bmAt(), CU.bmPut(), CU.bmNoneOk(), CU.bmNoneSet(), CU.bmScan(), CU.closeAt({ place }), { ...CU.follow({ slash, place }), inline: slash }, CU.closesBefore({ slash, place }), ...(slash ? [CU.cutEnd(), CU.slAt(), CU.slLen(), CU.slHas(), CU.slashTok(), CU.slashIn(), CU.slashFrom(), CU.slashSeek()] : []), CU.mkText(), CU.mkNames(), CU.cutAt()];

// The family's methods `only` admits (a target prints the helpers its plan calls).
export function emitCursorFamily(L: Lowering, only: (name: string) => boolean, slash: boolean, end: boolean, place = false, ask: 'still' | 'moved' | 'none' = 'still'): string {
  return printFns(L, cursorFns(slash, end, place, ask), [], [], [], (f) => only(f.name), false, CU.ENGINE_FIELDS);
}
