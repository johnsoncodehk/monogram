// ── TOKEN PATHS: a candidate refused by the tokens after its second ──
// Two candidates of a longest-match list can begin with the same two tokens and part at the third or
// fourth: after `<` and a name, TypeScript's arrow function with type parameters goes on with `,`,
// `=`, `extends`, or `>` and `(`, and no JSX element does. Tried in turn, the arrow reads its type
// parameters at every element. A PATH is what the tokens after the first of every match of one
// candidate can be, up to the token that parts it from the list's other candidate there: a tree of
// token-set tests. No match of the candidate begins with a token string outside the tree, so there
// the candidate is refused before its frame.
//
// It is read from the candidates' own steps: a state is a position in the step lists being run (a
// stack), and the states after a token are every position a match can stand at once it has taken
// it. Every zero-width test is taken to hold, so the tree admits every token string a match can
// begin with, and some no match does (which are then tried, as before). Where the candidate's own
// steps are not followed (a Pratt rule, its end, a commit point: an arm past its commit point fails
// the list, so an attempt that can reach one is never refused) every token admits it; so does a word it reads
// both as itself and as a name (`const` before a type parameter). There is no path where the two
// are not parted: where both go on past PATH_TOKENS tokens, where the other's steps are not
// followed, or at a token whose form or extent its reader decides (`opaque`).
import type { Step, TokenSet, RuleIR } from './parser-ir.ts';

/** One token of a path: `at` tokens after the candidate's first. A token in `accept` admits the
 *  candidate; one in a `deep` entry's `when` (null: every token the guard's second set leaves here)
 *  goes on with its `then`; any other, or none, refuses it. `accept` is tested first. */
export type PathNode<S = TokenSet> = { at: number; accept: S | null; deep: { when: S | null; then: PathNode<S> }[] };
// How many tokens a path reads: the first, which the list's dispatch tests, and three after it.
export const PATH_TOKENS = 4;
const STATE_LIMIT = 4096;

type State = { id: number; steps: readonly Step[]; i: number; next: State | null };
type Next = { any: boolean; by: Map<string, Set<State>> };   // by: 'l' + a literal's text, 'k' + a kind
const LIT = 'l', KIND = 'k';

export type PathFacts = {
  rules: ReadonlyMap<string, RuleIR>;
  kindsOf: (lit: string) => ReadonlySet<string>;
  opaque: (key: { lit: string } | { kind: string }) => boolean;   // a token no path steps over (a slash form, a template, a composed operator)
};
export function tokenPaths(F: PathFacts) {
  let ids = 0;
  const states = new Map<string, State>();
  const listIds = new Map<readonly Step[], number>();
  const bodies = new Map<Step, Step[]>();
  const state = (steps: readonly Step[], i: number, next: State | null): State => {
    let l = listIds.get(steps);
    if (l === undefined) listIds.set(steps, l = listIds.size);
    const key = `${l}:${i}:${next?.id ?? -1}`;
    let s = states.get(key);
    if (s === undefined) states.set(key, s = { id: ids++, steps, i, next });
    return s;
  };
  const bodyOf = (s: Step, make: () => Step[]): Step[] => { let b = bodies.get(s); if (b === undefined) bodies.set(s, b = make()); return b; };
  // What can follow at a set of states: the tokens, each with the states after it.
  const nextOf = (from: Iterable<State>): Next => {
    const out: Next = { any: false, by: new Map() };
    const seen = new Set<State>(), work = [...from];
    const take = (key: string, to: State) => { const x = out.by.get(key); if (x) x.add(to); else out.by.set(key, new Set([to])); };
    while (work.length) {
      const st = work.pop()!;
      if (seen.has(st)) continue;
      seen.add(st);
      if (seen.size > STATE_LIMIT) return { any: true, by: new Map() };
      if (st.i >= st.steps.length) { if (st.next === null) return { any: true, by: new Map() }; work.push(st.next); continue; }
      const s = st.steps[st.i]!, after = state(st.steps, st.i + 1, st.next);
      switch (s.t) {
        case 'lit': take(LIT + s.value, after); break;
        case 'altlit': for (const o of s.opts) take(LIT + o.value, after); break;
        case 'tok': take(KIND + s.name, after); break;
        case 'rule': {
          const r = F.rules.get(s.name);
          if (r?.kind !== 'rd') return { any: true, by: new Map() };
          for (const a of r.alts) work.push(state(a, 0, after));
          break;
        }
        case 'ruleBp': case 'cut': return { any: true, by: new Map() };
        case 'alt': for (const b of s.branches) work.push(state(b, 0, after)); break;
        case 'star': work.push(after, state(bodyOf(s, () => [s.step]), 0, st)); break;
        case 'opt': work.push(after, state(s.steps, 0, after)); break;
        // (an element after a delimiter may be missing: the engines take a trailing one)
        case 'sep': work.push(after, state(bodyOf(s, () => [s.elem, { t: 'star', step: { t: 'seq', steps: [{ t: 'lit', value: s.delim, ttype: '$punct' }, { t: 'opt', steps: [s.elem] }] } }]), 0, after)); break;
        case 'seq': case 'ctx': case 'mk': work.push(state(s.steps, 0, after)); break;
        default: work.push(after);   // zero-width
      }
    }
    return out;
  };
  const join = (...xs: (ReadonlySet<State> | undefined)[]): Set<State> => new Set(xs.flatMap((x) => (x ? [...x] : [])));
  // The states after a token of a class: a literal is read by its text and by each kind it can have.
  const atLit = (n: Next, l: string): Set<State> => join(n.by.get(LIT + l), ...[...F.kindsOf(l)].map((k) => n.by.get(KIND + k)));
  const atKind = (n: Next, k: string): Set<State> => join(n.by.get(KIND + k), ...[...n.by].flatMap(([key, x]) => (key.startsWith(LIT) && F.kindsOf(key.slice(1)).has(k) ? [x] : [])));
  // The tree at token `at`, the candidate at `mine` and the other at `theirs`: 'all' where every token
  // admits the candidate (the other is refuted, or what the candidate goes on with is not followed),
  // null where the two are not parted.
  const tree = (at: number, mine: Set<State>, theirs: Set<State>): PathNode | 'all' | null => {
    if (theirs.size === 0) return 'all';
    if (at >= PATH_TOKENS) return null;
    const a = nextOf(mine);
    if (a.any) return 'all';
    const b = nextOf(theirs);
    if (b.any) return null;
    const accept: TokenSet = { lits: [], toks: [] };
    const deep = new Map<string, { when: TokenSet; then: PathNode }>();
    const add = (where: keyof TokenSet, x: string, both: boolean, my: Set<State>, their: Set<State>): boolean => {
      const t = both ? 'all' : F.opaque(where === 'lits' ? { lit: x } : { kind: x }) ? null : tree(at + 1, my, their);
      if (t === null) return false;
      if (t === 'all') { accept[where].push(x); return true; }
      const k = JSON.stringify(t), e = deep.get(k) ?? { when: { lits: [], toks: [] }, then: t };
      e.when[where].push(x); deep.set(k, e);
      return true;
    };
    for (const key of a.by.keys()) {
      const x = key.slice(1);
      if (key.startsWith(KIND)) { if (!add('toks', x, false, a.by.get(key)!, atKind(b, x))) return null; continue; }
      const both = [...F.kindsOf(x)].some((k) => a.by.has(KIND + k));
      if (!add('lits', x, both, atLit(a, x), atLit(b, x))) return null;
    }
    return { at, accept: accept.lits.length + accept.toks.length ? accept : null, deep: [...deep.values()] };
  };
  /** The path of a candidate (its steps) against the other candidate of its list at a first token (a
   *  literal's text), or null: they are not parted by it, or their first two tokens part them. */
  return (steps: readonly Step[], other: readonly Step[], first: string): PathNode | null => {
    const a = nextOf([state(steps, 0, null)]), b = nextOf([state(other, 0, null)]);
    if (a.any || b.any) return null;
    const t = tree(1, atLit(a, first), atLit(b, first));
    return t === null || t === 'all' || t.deep.length === 0 ? null : t;
  };
}

// ── LOOKAHEADS REFUSED BY TWO TOKENS ──
// A lookahead of several steps mostly fails, and mostly at the second token: a type member's `not(…)`
// (typescript.ts notTypeMemberStart) runs over its modifiers and name to find the `:` or `(` that says
// it is one. Where the first token is in one set and the one after it in another, no match of the body
// begins with the two, so the body need not be run.
//
// It is read as the paths are, with one difference: an `ahead` test holds the token after it, so a state
// carries the tests that token has to pass, and a token class that fails one goes no further. The classes
// are the grammar's literals, each once per kind it can lex as, and its kinds (a token of the kind that
// is no literal), so a test of a class has one answer, and an `opt` or `star` of one token is taken where
// it matches and only there, as the engines take it. Every other zero-width test is taken to hold.
// It is asked where a match can begin with a name (what code mostly has there): `second` is what cannot
// follow the name, `first` every token that cannot be followed by one of those either.
export type LookPair<S = TokenSet> = { first: S; second: S };
export function lookRefusals(F: PathFacts & { sets: readonly TokenSet[]; lits: readonly string[]; kinds: readonly string[]; name: string | undefined }): (body: readonly Step[]) => LookPair | null {
  type At = { steps: readonly Step[]; i: number; next: At | null };
  type Class = { lit: string | null; kind: string | null };
  // (a literal only a set names is a class too: an `ahead` test tells it from the other tokens of its kind)
  const all = [...new Set([...F.lits, ...F.sets.flatMap((s) => s.lits)])];
  const plain = (l: string): boolean => !F.opaque({ lit: l }) && ![...F.kindsOf(l)].some((k) => F.opaque({ kind: k }));
  const unread = new Set(all.filter((l) => !plain(l)).flatMap((l) => [...F.kindsOf(l)]));   // the kinds a literal that is no class can lex as
  const lits: Class[] = all.filter(plain).flatMap((lit): Class[] => (F.kindsOf(lit).size ? [...F.kindsOf(lit)].map((kind) => ({ lit, kind })) : [{ lit, kind: null }]));
  const classes: Class[] = [...lits, ...F.kinds.filter((k) => !F.opaque({ kind: k })).map((kind) => ({ lit: null, kind }))];
  const within = (t: TokenSet, c: Class): boolean => (c.lit !== null && t.lits.includes(c.lit)) || (c.kind !== null && t.toks.includes(c.kind));
  // Whether a step list is one token of class c: null where it is not a list of one token's match. (The
  // engines match a literal by its id and a kind by its id, whatever the context: the answer is certain.)
  const one = (steps: readonly Step[], c: Class): boolean | null => {
    if (steps.length !== 1) return null;
    const s = steps[0]!;
    switch (s.t) {
      case 'lit': return c.lit === s.value;
      case 'altlit': return s.opts.some((o) => o.value === c.lit);
      case 'tok': return s.hole !== undefined ? null : c.kind === s.name;
      case 'alt': { const xs = s.branches.map((b) => one(b, c)); return xs.includes(null) ? null : xs.includes(true); }
      default: return null;
    }
  };
  // The states after a token of class c, or null: a match can go on whatever the token is.
  const after = (from: readonly At[], sets: readonly TokenSet[], c: Class): At[] | null => {
    const out: At[] = [], seen = new Map<string, true>(), ids = new Map<object, number>();
    const id = (o: object): number => { let x = ids.get(o); if (x === undefined) ids.set(o, x = ids.size); return x; };
    const key = (a: At | null): string => (a === null ? '' : `${id(a.steps)}:${a.i};${key(a.next)}`);
    const work = [...from];
    while (work.length) {
      const a = work.pop()!, k = key(a);
      if (seen.has(k)) continue;
      seen.set(k, true);
      if (seen.size > STATE_LIMIT) return null;
      if (a.i >= a.steps.length) { if (a.next === null) return null; work.push(a.next); continue; }
      const s = a.steps[a.i]!, then: At = { steps: a.steps, i: a.i + 1, next: a.next };
      switch (s.t) {
        case 'lit': if (c.lit === s.value) out.push(then); break;
        case 'altlit': if (s.opts.some((o) => o.value === c.lit)) out.push(then); break;
        case 'tok': if (s.hole !== undefined) return null; if (c.kind === s.name) out.push(then); break;
        case 'ahead': if (within(sets[s.set]!, c) === s.is) work.push(then); break;
        case 'alt': for (const b of s.branches) work.push({ steps: b, i: 0, next: then }); break;
        case 'star': { const b = starOf(s), x = one(b, c); if (x !== true) work.push(then); if (x !== false) work.push({ steps: b, i: 0, next: a }); break; }
        case 'opt': { const x = one(s.steps, c); if (x !== true) work.push(then); if (x !== false) work.push({ steps: s.steps, i: 0, next: then }); break; }
        case 'seq': case 'ctx': case 'mk': work.push({ steps: s.steps, i: 0, next: then }); break;
        case 'rule': { const r = F.rules.get(s.name); if (r?.kind !== 'rd') return null; for (const b of r.alts) work.push({ steps: b, i: 0, next: then }); break; }
        case 'ruleBp': case 'cut': case 'sep': return null;
        default: work.push(then);   // zero-width
      }
    }
    return out;
  };
  const stars = new Map<Step, Step[]>();
  const starOf = (s: Step & { t: 'star' }): Step[] => { let b = stars.get(s); if (b === undefined) stars.set(s, b = [s.step]); return b; };
  // A set of classes as a token set: a kind stands for every literal it can carry, so it is in only with all of them.
  const closed = (has: ReadonlySet<Class>): TokenSet => {
    const whole = (l: string): boolean => lits.every((x) => x.lit !== l || has.has(x));
    const toks = classes.filter((c) => c.lit === null && has.has(c) && !unread.has(c.kind!) && lits.every((l) => l.kind !== c.kind || has.has(l))).map((c) => c.kind!);
    return { lits: [...new Set(lits.filter((l) => !(l.kind !== null && toks.includes(l.kind)) && whole(l.lit!)).map((l) => l.lit!))], toks };
  };
  return (body) => {
    const sets = F.sets, name = classes.find((c) => c.lit === null && c.kind === F.name);
    // The classes of a second token no match goes on with, after a first one of class a; null: unknown, 'alone': no match begins with a.
    const refused = (a: Class): Set<Class> | 'alone' | null => {
      const at = after([{ steps: body, i: 0, next: null }], sets, a);
      if (at === null || at.length === 0) return at === null ? null : 'alone';
      return new Set(classes.filter((b) => { const x = after(at, sets, b); return x !== null && x.length === 0; }));
    };
    const no = name === undefined ? null : refused(name);
    if (no === null || no === 'alone' || no.size === 0) return null;
    const first = closed(new Set(classes.filter((a) => { const x = refused(a); return x === 'alone' || (x !== null && [...no].every((b) => x.has(b))); })));
    const second = closed(no);
    return first.toks.includes(F.name!) && second.lits.length + second.toks.length > 0 ? { first, second } : null;
  };
}
