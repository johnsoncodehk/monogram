/* Cursor family (algo-TS: the subset is described in src/algo-ts.ts): the parser cursor's run-time
   helpers, authored once and printed as engine methods of every target over the cursor's fields.
   Compiled by `npm run gen` into cursor.algo.gen.ts; cursor-family.ts instantiates it. */
import { type bool, type idx, type int, type lid, type toks } from './algo-ts-prelude.ts';

/* The engine's fields (each target keeps them under these names): the position, the token list,
   and the look extent: peekEnd one past the latest peek, maxLook the furthest token peeked before
   the last move back. */
declare let pos: idx;
declare let toks: toks;
declare let peekEnd: idx;
declare let maxLook: idx;

// Move the position back to sp (sp <= pos), first folding the abandoned stretch's furthest peek into maxLook.
// @inline @method
export function back(sp: idx): void {
  if (peekEnd > maxLook) maxLook = peekEnd;
  pos = sp;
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

/* The recognize forms' token tests (ParserIR.forms): the next token's literal id / kind against
   the argument, a peek, and past it on a match; nothing built. */
// @inline @method
export function matchLitR(lid: lid): bool {
  let i: idx = pos;
  peekEnd = i + 1;
  if (i >= toks.length || toks[i].lid !== lid) return false;
  pos = i + 1;
  return true;
}

// @inline @method
export function matchTokR(kid: lid): bool {
  let i: idx = pos;
  peekEnd = i + 1;
  if (i >= toks.length || toks[i].kid !== kid) return false;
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

// The index of the token that closes the bracket at pos (its literal id `open` there): the first
// later token where the count of `open` and `close` ids returns to zero; the token count when none does.
// @method
export function closeAt(open: lid, close: lid): idx {
  let i: idx = pos + 1;
  let depth: int = 1;
  while (i < toks.length) {
    let l: lid = toks[i].lid;
    if (l === open) {
      depth = depth + 1;
    } else {
      if (l === close) {
        depth = depth - 1;
        if (depth === 0) return i;
      }
    }
    i = i + 1;
  }
  return i;
}

// The follow step `follow(open, close, set)` before an `open` step whose closed contents and `close`
// step are followed by steps that must begin with a token of tokenSets[set]: false when the token
// after the closing bracket is not one, so the candidate, which cannot match there, is not run.
// It reads the tokens up to the one after the close (to the end when none closes), and they go
// into the look extent as a peek's do, whatever it answers. Not at an `open` token: true (the
// `open` step decides).
// @method
export function follow(open: lid, close: lid, set: int): bool {
  let i: idx = pos;
  if (i >= toks.length) return true;
  if (toks[i].lid !== open) return true;
  i = closeAt(open, close);
  let e: idx = i + 1;
  if (i < toks.length) {
    i = i + 1;
    e = i + 1;
  }
  if (e > maxLook) maxLook = e;
  if (i < toks.length) return followIn(set, i);
  return false;
}

// RULE (2)'s test: whether the bracket at pos (`open` there) closes at a token m with m + 1 < end.
// It reads only tokens below end - 1: where the best so far ends at `end`, all of them examined.
// @method
export function closesBefore(open: lid, close: lid, end: idx): bool {
  let i: idx = pos + 1;
  let depth: int = 1;
  while (i + 1 < end) {
    let l: lid = toks[i].lid;
    if (l === open) {
      depth = depth + 1;
    } else {
      if (l === close) {
        depth = depth - 1;
        if (depth === 0) return true;
      }
    }
    i = i + 1;
  }
  return false;
}
