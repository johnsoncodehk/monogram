// ENGINE ARMS: the places where a rule's engine finishes a node, numbered once for the grammar.
//
// The parser decides which arm of a rule it takes; whoever reads a node by its arm (a shape's
// construct plans, src/shape/shape-plan.ts; a grammar's checks, the emit option `checks`) reads that
// decision through this one numbering. An rd rule's engine arm i is its alternative i; a Pratt rule
// has one per NUD arm, led and postfix token, one for its binary operators and one for its postfix
// ones. Several engine arms may name one grammar arm (the prefix form, printed once more per level cap).
import { buildLexIdPlan, type ParserIR, type RuleIR } from './parser-ir.ts';

/** One engine arm: the rule, the engine's key for it, the grammar arm (NO_ARM: none maps it). */
export type EngineArm = { id: number; rule: string; key: string; arm: string };
/** The grammar arm of a site no parse reaches (the operator sites of a rule without operators). */
export const NO_ARM = '(no arm)';

/** The engine's key for each accept site of a rule: rd `alt<i>`; Pratt `nud<i>`, `led<i>`,
 * `post<i>` (postfix token i), `bin`, `postop`. */
export function armKeys(r: RuleIR): { key: string; arm: string }[] {
  if (r.kind === 'rd') return r.alts.map((_, i) => ({ key: `alt${i}`, arm: r.altNames[i]! }));
  const out: { key: string; arm: string }[] = [];
  r.nudOrder.forEach((_, i) => out.push({ key: `nud${i}`, arm: r.nudNames[i]! }));
  r.leds.forEach((_, i) => out.push({ key: `led${i}`, arm: r.ledNames[i]! }));
  r.postfixToks.forEach((_, i) => out.push({ key: `post${i}`, arm: r.postfixTokNames[i]! }));
  // The operator sites are printed for every Pratt rule; one without operator arms (a left-recursive
  // rule) never reaches them: no arm (NO_ARM), a plan that is never run.
  out.push({ key: 'bin', arm: r.opNames?.binary ?? NO_ARM }); out.push({ key: 'postop', arm: r.opNames?.postfix ?? NO_ARM });
  return out;
}

/** Every engine arm of the grammar, in the rules' order (an arm's id is its place), and the id of
 * the engine arm `key` of `rule`. */
export function engineArms(ir: Pick<ParserIR, 'rules'>): { arms: EngineArm[]; idOf(rule: string, key: string): number } {
  const arms = ir.rules.flatMap((r) => armKeys(r).map(({ key, arm }) => ({ rule: r.name, key, arm }))).map((a, id) => ({ id, ...a }));
  const ids = new Map(arms.map((a) => [`${a.rule}|${a.key}`, a.id]));
  return { arms, idOf: (rule, key) => { const id = ids.get(`${rule}|${key}`); if (id === undefined) throw new Error(`no engine arm ${rule} ${key}`); return id; } };
}

// ── The arm a node carries (emit option `checks`) ──
// 0 is no arm: a template's node, total parsing's repair nodes, and the scope's entry wrapped over the
// tokens a repair left. The others are engine arms, numbered from 1 with holes: the token arms of a
// Pratt rule stand in a block of their own, each at its token's kind, so that such an arm is a constant
// plus the kind of the token at hand (leaf). The token arms of a rule are printed as ONE body their
// kinds share; a constant per arm would print it once per kind, which costs the Go parser more than
// the arm itself (the NUD function grows past the size over which Go inlines nothing).
//
// The Go and Rust engines and the recovery family hand a node's rule over as an integer. With the
// option that integer is the node's WORD, rule | arm << 16, in the same argument (no argument more at
// a finish, and the node's two 16-bit fields are stored from it). TypeScript names a rule by its
// text, so there the arm is an argument of its own.
export const ARM_SHIFT = 16;
/** The arms of a module emitted with `checks`: the arm a site stores, and what each arm is. */
export type NodeArms = {
  /** The arm of the site `key` (armKeys) of `rule`. */
  of(rule: string, key: string): number;
  /** The node word of the site `key` of `rule`, whose rule id is `rid`. */
  word(rule: string, key: string, rid: number): number;
  /** Per token arm of a Pratt rule (site `key`): what to add to the token's kind id for its arm; null: a constant (of). */
  leaf(rule: string, key: string): number | null;
  /** Per arm (0, and a number no arm has: rule ''): its rule and grammar arm. */
  names: { rule: string; arm: string }[];
};
export function nodeArms(ir: ParserIR): NodeArms {
  const { arms } = engineArms(ir), { kids } = buildLexIdPlan(ir);
  const at = new Map<string, number>(), leafAt = new Map<string, number>();
  let next = 1;
  for (const r of ir.rules) {
    if (r.kind !== 'pratt') continue;
    const toks = r.nudOrder.flatMap((a, i) => (a.kind === 'tok' ? [{ key: `nud${i}`, kid: kids.indexOf(r.nudToks[a.index]!) }] : []));
    // (a kind with two arms, or none of its own, tells no arm: such a rule's are constants)
    if (toks.length < 2 || toks.some((t) => t.kid <= 0) || new Set(toks.map((t) => t.kid)).size < toks.length) continue;
    for (const { key, kid } of toks) { at.set(`${r.name}|${key}`, next + kid); leafAt.set(`${r.name}|${key}`, next); }
    next += kids.length;
  }
  for (const { rule, key } of arms) if (!at.has(`${rule}|${key}`)) at.set(`${rule}|${key}`, next++);
  if (next > 1 << 15) throw new Error(`checks: ${next} arm numbers do not fit a node's word (a signed 32-bit table cell: 15 bits)`);
  const names = Array.from({ length: next }, () => ({ rule: '', arm: NO_ARM }));
  for (const { rule, key, arm } of arms) names[at.get(`${rule}|${key}`)!] = { rule, arm };
  const of = (rule: string, key: string): number => { const a = at.get(`${rule}|${key}`); if (a === undefined) throw new Error(`no engine arm ${rule} ${key}`); return a; };
  return { of, word: (rule, key, rid) => rid + of(rule, key) * 2 ** ARM_SHIFT, leaf: (rule, key) => leafAt.get(`${rule}|${key}`) ?? null, names };
}
/** The word of `rid`'s node at a site, or (no arms: the option off) the rule id alone. */
export const nodeWord = (arms: NodeArms | null, rule: string, key: string, rid: number): number => (arms ? arms.word(rule, key, rid) : rid);
/** At a token arm's site: the word less its token's kind (kind << ARM_SHIFT is to be added), or null where it is a constant (nodeWord). */
export const leafWord = (arms: NodeArms | null, rule: string, key: string, rid: number): number | null => { const l = arms?.leaf(rule, key) ?? null; return l === null ? null : rid + l * 2 ** ARM_SHIFT; };
