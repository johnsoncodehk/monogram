// The parser cursor's run-time helpers (algo-TS; same Fns as unify-m/cursor-probe's cursor-family.ts).
class Cursor {
  pos: idx;
  toks: toks;
  peekEnd: idx;
  maxLook: idx;

  // Move the position back to sp (sp <= pos), first folding the abandoned stretch's furthest peek into maxLook.
  // @inline
  back(sp: idx): void {
    if (this.peekEnd > this.maxLook) this.maxLook = this.peekEnd;
    this.pos = sp;
  }
  // One past the furthest token the current entry examined.
  // @inline @reads
  lookEnd(): idx {
    if (this.peekEnd > this.maxLook) return this.peekEnd;
    return this.maxLook;
  }
  // Start recording an entry's extent.
  // @inline
  lookReset(): void {
    this.maxLook = 0;
    this.peekEnd = 0;
  }
  // @inline
  matchLitR(lid: lid): bool {
    let i: idx = this.pos;
    this.peekEnd = i + 1;
    if (i >= this.toks.length || this.toks[i].lid !== lid) return false;
    this.pos = i + 1;
    return true;
  }
  // @inline
  matchTokR(kid: lid): bool {
    let i: idx = this.pos;
    this.peekEnd = i + 1;
    if (i >= this.toks.length || this.toks[i].kid !== kid) return false;
    this.pos = i + 1;
    return true;
  }
}
