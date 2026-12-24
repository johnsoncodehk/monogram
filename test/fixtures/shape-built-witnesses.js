// Witnesses for the ESTree built board (test/shape2-oracle.ts runBuilt): what the packages it reads never write. They hold
// `yield` 290 times and never one without an operand, so nothing compared a bare `yield` after another expression: it took
// that expression's last item for its own operand (shape-plan.ts Pos.conds). Each optional here is once there and once not.
// (That a plan finds its children whatever its arm leaves is shown without texts: src/shape/slot-proof.ts.)
function* bare() { (a, b); yield; [c, d]; yield e; f(g, yield); yield* h; x = { k: yield, m: yield n }; (o, p); return yield; }
function* nested() { f(a, b); yield yield; `${yield}${yield c}`; for (const q of [r, s]) yield; }
