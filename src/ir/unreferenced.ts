// An emitted module keeps only the top-level declarations something reaches. A printer writes its
// runtime library (helpers, tables, constants) as text, whole; which of it a grammar's rules call is
// known only once the rules are printed, so the one place that decides it is the printed module
// itself: a declaration is kept when a kept piece names it, starting from the roots (what the
// language's scanner says is not a declaration, or is exported). What nothing reaches is not
// printed (the user's compiler would otherwise report it: tsc's noUnusedLocals, rustc's dead_code).
// Each language splits its text into pieces and says what a piece declares (js-unreferenced.ts,
// rs-unreferenced.ts); the reachability is this one.

export interface Piece { text: string; names: string[]; refs: Set<string>; root: boolean }

// The pieces reached from the roots, in their order.
export function keepReached<P extends Piece>(pieces: P[]): P[] {
  const byName = new Map<string, P[]>();
  for (const s of pieces) for (const nm of s.names) { const l = byName.get(nm); if (l) l.push(s); else byName.set(nm, [s]); }
  const kept = new Set<P>();
  const work: P[] = [];
  const keep = (s: P): void => { if (!kept.has(s)) { kept.add(s); work.push(s); } };
  for (const s of pieces) if (s.root) keep(s);
  while (work.length > 0) {
    const s = work.pop()!;
    for (const r of s.refs) for (const d of byName.get(r) ?? []) if (d !== s) keep(d);
  }
  return pieces.filter((s) => kept.has(s));
}
