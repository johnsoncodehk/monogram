/* Room family (algo-TS: the subset is described in src/algo-ts.ts): how large a full list of a parse is
   made (the tokens, the nodes, the kid lists), authored once and printed for the targets whose lists the
   parse grows itself (Go and Rust; a TypeScript array is the engine's to grow). Compiled by `npm run gen`
   into room.algo.gen.ts; room-family.ts instantiates it.

   How many elements a parse makes is known only when it ends, but at any place in the input it is known
   how many it made for the part it has read. A list that doubles holds up to twice what it needs, and
   what it held before is copied and touched once more in all; the rest of the input at the density read
   so far is what a list still needs, within about a tenth. */
import { type int } from './algo-ts-prelude.ts';

/* The new capacity of a full list of `have` elements, made while `done` of the input's `total` units were
   read (bytes for the tokens, tokens for the nodes; total 0 where that is not known: doubled). It is at
   most `most` times as large, and where the rest asks for more, too little is read to tell: doubled. The
   tokens take 2 (a dense start before a long comment costs what doubling does); how many nodes a token
   makes is steadier, and the nodes and kids take 8: they are copied less often.
   A list under 1024 elements doubles: over so few the density still moves, a guess below the need costs
   one more copy, and what doubling leaves over is a few kilobytes.
   The rest needs have * r / d elements, r the units left and d those read. It is summed one binary digit
   of r / d at a time: an int of a 32-bit target does not hold the product. */
// @cold
export function roomFor(have: int, done: int, total: int, most: int): int {
  if (have < 1024) {
    if (have < 4) return 8;
    return have + have;
  }
  let r: int = total - done;
  if (r < 0) return have + have;
  // room for an eighth more than the density says, and for at least an eighth of the list
  r = r + (r >> 3);
  let n: int = 0;
  while (r >= done) {
    most = most - 1;
    if (most < 2) return have + have;
    r = r - done;
    n = n + have;
  }
  let part: int = have >> 1;
  while (part > 0) {
    r = r + r;
    if (r >= done) {
      r = r - done;
      n = n + part;
    }
    part = part >> 1;
  }
  if (n < have >> 3) n = have >> 3;
  return have + n;
}

/* The arena of a document that keeps its old tree (Go and Rust: `editRoom`). roomFor cannot size these lists: they hold
   the whole old tree from the start of the parse, which it takes for what was made of the tokens read, so an edit in the
   middle of the text doubles them. Here the end is known: the arena is compacted when one of its two lists is longer than
   its limit (`shouldReclaim`), and what edits appended so far tells which list gets there first. */

// How many more elements a list of have, live of them in the tree, takes until the arena is compacted: up to max, or up to where the
// arena's other list (have2, live2) reaches its own max2, both growing as they did so far. At first (less than an eighth appended) that
// is not known: a quarter of the tree.
// @cold
export function editRoomFor(have: int, live: int, max: int, have2: int, live2: int, max2: int): int {
  let left: int = max - have;
  if (left < 0) left = 0;
  let a: int = have - live;
  if (a < live >> 3) {
    if (live >> 2 < left) left = live >> 2;
    return left;
  }
  let b: int = have2 - live2;
  if (b <= 0) return left;
  // a * (max2 - have2) / b, summed as in roomFor
  let r: int = max2 - have2;
  let n: int = 0;
  while (r >= b && n < left) {
    r = r - b;
    n = n + a;
  }
  let part: int = a >> 1;
  while (part > 0 && r > 0) {
    r = r + r;
    if (r >= b) {
      r = r - b;
      n = n + part;
    }
    part = part >> 1;
  }
  n = n + (n >> 3);
  if (n < left) left = n;
  return left;
}
