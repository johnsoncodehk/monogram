/* Cursor family (algo-TS: the subset is described in src/algo-ts.ts): the parser cursor's run-time
   helpers, authored once and printed as engine methods of every target over the cursor's fields.
   Compiled by `npm run gen` into cursor.algo.gen.ts; cursor-family.ts instantiates it. */
import { type bool, type idx, type int, type lid, type tok, type toks } from './algo-ts-prelude.ts';

/* Generation-time input. `slash`: the grammar has slash forms (ParserIR.slash: a regex token and
   punctuation literals that begin as it does), whose tokens the parser may read in another form
   than the lexer's (a relex): a skip may not rest on a stretch that holds one (slashIn).
   `end`: the target keeps an end token behind the list (cursor-family.ts END_TOKEN), so the token at
   pos is read without asking whether there is one.
   `place`: the grammar's errors name their exact place (ParserIR.guards, place.algo.ts). `still`: back asks first
   whether the position moved at all (Go: fewer instructions). `moved`: it asks that only of a position that is the
   furthest (TypeScript: fewer blocks, and none more than without `place` in a document, whose furthest position
   nothing passes). Neither in Rust, where both cost more. */
declare const $: { slash: bool; end: bool; place: bool; still: bool; moved: bool };

/* The engine's fields (each target keeps them under these names): the position, the token list,
   and the look extent: peekEnd one past the latest peek, maxLook the furthest token peeked before
   the last move back. */
declare let pos: idx;
declare let toks: toks;
declare let peekEnd: idx;
declare let maxLook: idx;
/* With `$.place`: the furthest position held before a move back that gave tokens up, and in a run for the place
   of an error more than 0 (place.algo.ts). */
declare let far: idx;
declare let placing: int;
/* Set by a commit point the running arm reaches with its `ahead` next (cutAt); the arm's cut
   candidate (parser-ir.ts PrattRule.nudCut) clears it before the arm, reads it after, and puts back
   the one it found (an arm inside the arm has its own). */
declare let cutHit: bool;
/* The stretch between the two slash tokens around the last range slashIn asked about (slashSeek):
   none lies strictly between slLo and slHi (0 and the end of the stream where none is on that side).
   Each engine entry that sets the token list sets both to 0, a stretch no range fits in. */
declare let slLo: idx;
declare let slHi: idx;
/* How many tokens slashSeek has read looking for a slash itself, since slLo and slHi were last set to 0 (set to 0 with them). */
declare let slRan: idx;

// Move the position back to sp (sp <= pos), first folding the abandoned stretch's furthest peek into maxLook.
// @inline @method
export function back(sp: idx): void {
  if ($.place) {
    if ($.still) {
      if (pos === sp) return;
    }
    if ($.moved) {
      if (pos > far && pos !== sp) far = pos;
    } else {
      if (pos > far) far = pos;
    }
  }
  if (peekEnd > maxLook) maxLook = peekEnd;
  pos = sp;
}

// back where nothing was given up.
// @inline @method
export function unread(sp: idx): void {
  if (peekEnd > maxLook) maxLook = peekEnd;
  pos = sp;
}

// A target check behind n literals refused: nobody took them.
// @method
export function untake(n: int): bool {
  unread(pos - n);
  return false;
}

// One past the furthest token the current entry examined.
// @inline @method @reads
export function lookEnd(): idx {
  if (peekEnd > maxLook) return peekEnd;
  return maxLook;
}

// Start recording an entry's extent.
// @inline @method
export function lookReset(): void {
  maxLook = 0;
  peekEnd = 0;
}

/* Each target's, where `$.end`: the token at pos, past the last one the end token. */
// @method @reads
export declare function here(): tok;

/* The recognize forms' token tests (ParserIR.forms): the next token's literal id / kind against
   the argument, a peek, and past it on a match; nothing built. */
// @inline @method
export function matchLitR(lid: lid): bool {
  let i: idx = pos;
  peekEnd = i + 1;
  if ($.end) {
    if (here().lid !== lid) return false;
  } else {
    if (i >= toks.length || toks[i].lid !== lid) return false;
  }
  pos = i + 1;
  return true;
}

// @inline @method
export function matchTokR(kid: lid): bool {
  let i: idx = pos;
  peekEnd = i + 1;
  if ($.end) {
    if (here().kid !== kid) return false;
  } else {
    if (i >= toks.length || toks[i].kid !== kid) return false;
  }
  pos = i + 1;
  return true;
}

/* The `adjacent` step (RuleExpr 'adjacent'): whether the next token begins exactly where the token
   before it ended, nothing (no white space, no comment) between them; a peek. With no token before
   (the first) or none after (the end of the input) nothing is adjacent. */
// @inline @method
export function adjacent(): bool {
  let i: idx = pos;
  peekEnd = i + 1;
  if (i === 0 || i >= toks.length) return false;
  return toks[i].off === toks[i - 1].end;
}

/* The bracket check of a longest-match candidate (parser-ir.ts BRACKET CHECK). The token stream is
   the lexer's, read by the parser as it is: every token with the open bracket's literal id is one
   an `open` step consumes, every one with the close's a `close` step consumes, so a stretch of
   tokens a closed step list consumes holds as many of each, never more closes than opens before. */

/* Each target's: whether token i is in ParserIR.tokenSets[set]. */
// @method
export declare function followIn(set: int, i: idx): bool;

/* The matches found, kept over one token stream (each target keeps the cells; where it keeps them from
   one parse to the next, its parse entries clear the ones the last parse wrote: bmOpen). A recovering
   parse runs one candidate at one bracket many times over (each attempt, each native-first call), and
   a scan over a bracket's span finds every pair inside it, so no span is scanned twice. A cell per
   token: 0 not known, m + 1 the open bracket there closes at token m, -1 no token of the stream closes
   it, and while a scan runs -(j + 3) an open still unclosed inside the unclosed open j (-2: inside
   none). A match is a fact of the tokens up to it, so it holds for every read of the stream and of a
   prefix of it (the mixfix re-bind's capped stream), which reads a match at or past its end as none.
   A -1 is a fact of the stream's length: it holds while toks is no longer than every stream a -1 was
   written over (bmNoneOk; bmNoneSet before writing one). An answer from a cell is the answer the scan
   gives, so what a caller records from it (follow's look extent) is what it records from the scan. */
// @method @reads
export declare function bmAt(i: idx): int;
// @method
export declare function bmPut(i: idx, v: int): void;
// @method @reads
export declare function bmNoneOk(): bool;
// @method
export declare function bmNoneSet(): void;

// The scan from the open bracket at pos (literal id `open`, no answer in its cell) over the tokens
// below lim: the token that closes it, or lim when none below lim does. Every pair it passes is kept,
// a pair already kept is stepped over whole, and the opens left unclosed where the scan reaches the
// end of the stream are kept as closed by none (an open inside one that nothing closes: the same).
// The opens not closed yet are a chain through their cells, each holding -(the one below + 3); the
// chain ends at pos, whose cell is not written until its answer (read as a link, 0 or -1 gives a
// negative `up`, below every index). It returns at the close it finds, so the loop's bound is tested only
// where the scan stops without one, reading no token there: at lim, or at the end of the stream (a
// caller whose answer depends on that records it: follow's extent).
// @method
export function bmScan(open: lid, close: lid, lim: idx): idx {
  let top: int = pos;
  let i: idx = pos + 1;
  while (i < lim) {
    let l: lid = toks[i].lid;
    let next: idx = i + 1;
    if (l === open) {
      let v: int = bmAt(i);
      if (v > 0) {
        next = lim;
        if (v - 1 < lim) next = v;
      } else {
        if (v === 0 - 1 && bmNoneOk()) {
          next = lim;
        } else {
          bmPut(i, 0 - top - 3);
          top = i;
        }
      }
    } else {
      if (l === close) {
        let up: int = 0 - bmAt(top) - 3;
        bmPut(top, i + 1);
        if (top === pos) return i;
        top = up;
      }
    }
    i = next;
  }
  let none: int = 0;
  if (lim === toks.length) {
    none = 0 - 1;
    bmNoneSet();
  }
  while (top >= 0) {
    let up2: int = 0 - bmAt(top) - 3;
    bmPut(top, none);
    top = up2;
  }
  return lim;
}

// The index of the token that closes the bracket at pos (its literal id `open` there): the first
// later token where the count of `open` and `close` ids returns to zero; the token count when none does.
// @method
export function closeAt(open: lid, close: lid): idx {
  let v: int = bmAt(pos);
  if (v > 0) {
    if (v - 1 < toks.length) return v - 1;
    return toks.length;
  }
  if ($.place) {
    if (v < 0 && bmNoneOk()) return toks.length;
  } else {
    if (v === 0 - 1 && bmNoneOk()) return toks.length;
  }
  return bmScan(open, close, toks.length);
}

// Each target's: whether the tokens stop before the text ends (relex-family.ts THE CUT): what closes nothing here may be closed past them.
// @method @reads
export declare function cutEnd(): bool;

// In a run for the place of an error, a bracket that nothing closes: whether to run its candidate (place.algo.ts).
// @method
export declare function opened(): bool;

// The follow step `follow(open, close, set)` before an `open` step whose closed contents and `close`
// step are followed by steps that must begin with a token of tokenSets[set]: false when the token
// after the closing bracket is not one, so the candidate, which cannot match there, is not run.
// It reads the tokens up to the one after the close (to the end when none closes), and they go
// into the look extent as a peek's do, whatever it answers. Not at an `open` token: true (the
// `open` step decides).
/* With slash forms, false only where no slash token lies inside the brackets (to the end when
   none closes): one there may be read in its other form by the candidate (a regex that hides a
   bracket, a division that ends one), and a candidate that reads one may compete for it (a
   conflict), so a skip would answer for a run the engines do not agree on (slashIn). */
/* @inline: kept out of line by Rust's optimiser once its slash check was added. Measured against
   master both ways (profile runs 50641203138 inlined, 50642796767 not): inlined, typescript.js -0.02%
   / jsx-corpus.tsx +0.12% / jsx-corpus.jsx +0.14%; not, +0.04% / +0.16% / +0.12%. */
// @inline @method
export function follow(open: lid, close: lid, set: int): bool {
  let i: idx = pos;
  if (i >= toks.length) return true;
  if (toks[i].lid !== open) return true;
  i = closeAt(open, close);
  let e: idx = i + 1;
  if (i < toks.length) {
    i = i + 1;
    e = i + 1;
  } else {
    if ($.slash) {
      if (cutEnd()) return true;
    }
    if ($.place) {
      if (placing > 0) return opened();
    }
  }
  if (e > maxLook) maxLook = e;
  /* (i: one past the close, or the end when none closes; the close itself is no slash token) */
  if ($.slash) {
    if (i < toks.length && followIn(set, i)) return true;
    return slashIn(pos, i);
  } else {
    if (i < toks.length) return followIn(set, i);
    return false;
  }
}

// RULE (2)'s test: whether the bracket at pos (`open` there) closes at a token m with m + 1 < end.
// A scan reads only tokens below end: where the best so far ends at `end`, all of them examined. So a
// bracket that closes at end - 1 (the best is the bracketed candidate itself, the usual case) is found
// and kept, and the next bounded arm at the same bracket asks its cell. Its answer, false where the
// scan reaches the end of the stream, does not depend on what follows (false runs the arm, which the
// skip never changes the result of): nothing to record.
/* With slash forms, true only where no slash token lies inside the brackets either (slashIn): the
   skipped candidate would end before the best, and a loser that read a slash there in another form
   than the best did is a conflict the engines must all see. */
// @method
export function closesBefore(open: lid, close: lid, end: idx): bool {
  let v: int = bmAt(pos);
  if ($.slash) {
    if (v > 0) return v < end && !slashIn(pos, v - 1);
    if (v === 0 - 1 && bmNoneOk()) return false;
    let m: idx = bmScan(open, close, end);
    return m + 1 < end && !slashIn(pos, m);
  } else {
    if (v > 0) return v < end;
    if ($.place) {
      if (v < 0 && bmNoneOk()) return false;
    } else {
      if (v === 0 - 1 && bmNoneOk()) return false;
    }
    return bmScan(open, close, end) + 1 < end;
  }
}

/* The stream's slash tokens (the regex token's and the slash literals'): token k's index, in order
   (each target keeps the list the lexer recorded: its regex scan and its slash literals' lines), and
   how many. */
// @method @reads
export declare function slAt(k: int): idx;
// @method @reads
export declare function slLen(): int;
/* Whether that list is there without making it: the lexer's, for the text's first parse. An edit's parse has none, nor has one after a
   slash was lexed again. */
// @method @reads
export declare function slHas(): bool;
// Whether token i is a slash token: one that the list has.
// @method @reads
export declare function slashTok(i: idx): bool;

// Whether a slash token lies strictly between tokens a and b (no call while they fit the stretch).
// @inline @method
export function slashIn(a: idx, b: idx): bool {
  if (a >= slLo && b <= slHi) return false;
  return slashSeek(a, b);
}

/* The first slash token of tokens i to lim, or lim. What it reads is counted (slRan). */
// @method
export function slashFrom(i: idx, lim: idx): idx {
  let j: idx = i;
  while (j < lim && !slashTok(j)) j = j + 1;
  slRan = slRan + j - i;
  return j;
}

/* slashIn where the range leaves the stretch: the stretch around a (the first slash token past a, by
   halving the list) becomes the cursor's. Without a list it reads on from a to the first slash token or to b, and over the
   tokens of the stretch at once, so brackets inside each other are read once, whichever asks first: making the list reads every
   token of the text, which was a quarter to two thirds of an edit. What it reads itself is counted, since a parse can still go
   back to brackets it has left: past half of the tokens the next question makes the list. So all of it is at most that half, one
   range and the list, whatever the order of the questions. */
/* @rare: kept out of line so the bracket checks, which are inlined into the parse, stay their size
   (measured inlined: Rust's checker.ts +0.28% instructions, almost all in the callers' inlining). */
// @method @rare
export function slashSeek(a: idx, b: idx): bool {
  if (slRan <= toks.length >> 1 && !slHas()) {
    let lo: idx = slLo;
    let i: idx = slHi;
    if (a < lo || a >= slHi) {
      slLo = a;
      i = a + 1;
      if (i <= lo && lo < b && lo < slHi) {
        i = slashFrom(i, lo + 1);
        if (i <= lo) {
          slHi = i;
          return true;
        }
        i = slHi;
      }
    }
    if (i < b) i = slashFrom(i, b);
    slHi = i;
    return i < b;
  }
  let l: int = 0;
  let h: int = slLen();
  while (l < h) {
    let m: int = (l + h) >> 1;
    if (slAt(m) <= a) l = m + 1;
    else h = m;
  }
  slLo = 0;
  if (l > 0) slLo = slAt(l - 1);
  slHi = toks.length;
  if (l < slLen()) slHi = slAt(l);
  return slHi < b;
}

/* Whether tokens i and j are the same text (each target's own equality: length, then content). */
// @method @reads
export declare function mkText(i: idx, j: idx): bool;

/* Whether the name that ends at the token before the position (an end tag's) is the name whose last token is i (its
   start tag's), token by token, back to the token before each: `close` before the end tag's, `open` before the other. */
// @method @reads
export function mkNames(i: idx, open: lid, close: lid): bool {
  let a: idx = i;
  let b: idx = pos - 1;
  while (toks[b].kid !== close) {
    if (!mkText(a, b)) return false;
    a = a - 1;
    b = b - 1;
  }
  return toks[a].lid === open;
}

/* A commit point (parser-ir.ts Step 'cut'): zero-width and always true; where its test held (b) the
   running arm has reached it with its `ahead` next, so it is the choice (cutHit). */
// @inline @method
export function cutAt(b: bool): bool {
  if (b) cutHit = true;
  return true;
}
