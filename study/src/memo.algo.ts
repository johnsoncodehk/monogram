/* The memo run time (b3f279be; today memoRuntimeTs 28 / memoHelpersGo 38 / memoMethodsRs 40 lines).
   The cells stay 32-bit in every target, so they are externs (mm*); $.n kept rules, $.w cells each. */
// @method @reads
declare function mmSame(): bool;
// @method
declare function mmTake(): void;
// @method
declare function mmClear(): void;
// @method @reads
declare function mmLen(): int;
// @method
declare function mmGrow(n: int): void;
// @method @reads
declare function mm(i: int): int;
// @method
declare function mmSet(i: int, v: int): void;

class Memo {
  pos: idx;
  toks: toks;
  peekEnd: idx;
  maxLook: idx;
  ctx: int;
  pkEpoch: int;
  pkDepth: int;

  // pickIn: a live frame begins; the outermost one (or one over another token list) begins an epoch.
  pickIn(): void {
    if (this.pkDepth === 0 || !mmSame()) {
      mmTake();
      this.pkEpoch = this.pkEpoch + 1;
      if (this.pkEpoch === 2147483647) {
        mmClear();
        this.pkEpoch = 1;
      }
    }
    this.pkDepth = this.pkDepth + 1;
  }
  // memoAt: the cell of kept rule k at the position, or -1 where nothing is kept (no live frame, another token list).
  memoAt(k: int): int {
    if (this.pkDepth === 0 || !mmSame()) return -1;
    let at: int = (this.pos * $.n + k) * $.w;
    if (at >= mmLen()) mmGrow((this.toks.length + 1) * $.n * $.w);
    return at;
  }
  // memoHit: the kept end at cell at, as its run left the position and the look extent.
  memoHit(at: int): bool {
    let l: int = mm(at + 2);
    if (l > this.maxLook) this.maxLook = l;
    this.peekEnd = mm(at + 3);
    if (mm(at + 1) < 0) return false;
    this.pos = mm(at + 1);
    return true;
  }
  // memoPut: keep the run just made at cell at (ml: the extent folded before it).
  memoPut(at: int, ok: bool, ml: int): void {
    let e: int = -1;
    if (ok) e = this.pos;
    mmSet(at, this.pkEpoch);
    mmSet(at + 1, e);
    mmSet(at + 2, this.maxLook);
    mmSet(at + 3, this.peekEnd);
    if ($.ctx) mmSet(at + 4, this.ctx);
    if (ml > this.maxLook) this.maxLook = ml;
  }
}
