/* Cursor family (algo-TS: the subset is described in src/algo-ts.ts): the parser cursor's run-time
   helpers, authored once and printed as engine methods of every target over the cursor's fields.
   Compiled by `npm run gen` into cursor.algo.gen.ts; cursor-family.ts instantiates it. */
import { type bool, type idx, type lid, type toks } from './algo-ts-prelude.ts';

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
