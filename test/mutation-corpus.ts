// A seeded MUTATION corpus: valid inputs with ONE token deleted, inserted or replaced (by a
// literal of the grammar), at seeded positions. The tokens are the oracle lexer's. Each mutant
// is a near miss of a valid text: most are rejected, at the place the edit broke, which is what
// total parsing's diagnostics (and later its repairs) are measured on. Deterministic, and per
// input: an input's mutants are a function of the seed, its own text and tokens and the grammar's
// literals alone, so a row added to (or removed from) a list adds (removes) that row's mutants and
// leaves every other input's mutants as they were.
import type { Grammar } from '../src/grammar/types.ts';

// xorshift32: a small seeded generator, the same sequence on every machine.
// FNV-1a over UTF-16 units, and a 32-bit finaliser (murmur3's) to spread it.
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}
function mix(h: number): number {
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

/** The literals the grammar's rules name, sorted. */
export function grammarLiterals(grammar: Grammar): string[] {
  const out = new Set<string>();
  const walk = (e: unknown): void => {
    if (!e || typeof e !== 'object') return;
    const x = e as { type?: string; value?: unknown };
    if (x.type === 'literal' && typeof x.value === 'string' && x.value.length) out.add(x.value);
    for (const v of Object.values(e)) { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') walk(v); }
  };
  for (const r of Object.values(grammar.rules)) walk(r);
  return [...out].sort();
}

/** `perInput` mutants of each input the lexer accepts (an input it refuses gives none, and so does a grammar without literals). */
export function mutationCorpus(grammar: Grammar, tokenize: (s: string) => { offset: number; text: string }[], inputs: string[], perInput: number, seed: number): string[] {
  return mutationEdits(grammar, tokenize, inputs, perInput, seed).map((m) => m.src);
}
/** A mutant and its edit: the input it came from, whose text [at, at + del) became the `ins`
 *  characters of the mutant at `at` (the inserted or replacing literal; a deletion inserts none). */
export type Mutant = { src: string; orig: string; at: number; del: number; ins: number };
// Per input its own stream, seeded by its text. The literal of an insertion or replacement is the
// one of highest weight mix(key ^ hash(literal)) for the mutant's key (rendezvous hashing), not an
// index into the sorted list: a literal added to the grammar changes only the picks it wins.
export function mutationEdits(grammar: Grammar, tokenize: (s: string) => { offset: number; text: string }[], inputs: string[], perInput: number, seed: number): Mutant[] {
  const lits = grammarLiterals(grammar), litHash = lits.map(fnv1a);
  const pick = (key: number): string => {
    let best = 0, bestW = -1;
    for (let j = 0; j < lits.length; j++) { const w = mix(key ^ litHash[j]!); if (w > bestW) bestW = w, best = j; }
    return lits[best]!;
  };
  const out: Mutant[] = [];
  if (lits.length === 0) return out;
  for (const src of inputs) {
    let toks: { offset: number; text: string }[];
    try { toks = tokenize(src); } catch { continue; }
    if (toks.length === 0) continue;
    const R = rng(mix((seed ^ fnv1a(src)) >>> 0));
    for (let k = 0; k < perInput; k++) {
      const t = toks[Math.floor(R() * toks.length)]!, op = Math.floor(R() * 3), lit = pick(Math.floor(R() * 4294967296));
      const a = t.offset, b = t.offset + t.text.length;
      out.push(op === 0 ? { src: src.slice(0, a) + src.slice(b), orig: src, at: a, del: b - a, ins: 0 }
        : op === 1 ? { src: `${src.slice(0, a)}${lit} ${src.slice(a)}`, orig: src, at: a, del: 0, ins: lit.length }
        : { src: src.slice(0, a) + lit + src.slice(b), orig: src, at: a, del: b - a, ins: lit.length });
    }
  }
  return out;
}
