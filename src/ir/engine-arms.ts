// ENGINE ARMS: the places where a rule's engine finishes a node, numbered once for the grammar.
//
// The parser decides which arm of a rule it takes; whoever reads a node by its arm (a shape's
// construct plans, src/shape/shape-plan.ts; a grammar's checks, the emit option `checks`) reads that
// decision through this one numbering. An rd rule's engine arm i is its alternative i; a Pratt rule
// has one per NUD arm, led and postfix token, one for its binary operators and one for its postfix
// ones. Several engine arms may name one grammar arm (the prefix form, printed once more per level cap).
import type { ParserIR, RuleIR } from './parser-ir.ts';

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
// A node's arm is its engine arm's id + 1; 0 is no arm: a template's node, total parsing's repair
// nodes, and the scope's entry wrapped over the tokens a repair left.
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
  /** Per arm (0: none): its rule and grammar arm. */
  names: { rule: string; arm: string }[];
};
export function nodeArms(ir: Pick<ParserIR, 'rules'>): NodeArms {
  const { arms, idOf } = engineArms(ir);
  if (arms.length >= 1 << 15) throw new Error(`checks: ${arms.length} engine arms do not fit a node's word (a signed 32-bit table cell: 15 bits)`);
  const of = (rule: string, key: string): number => idOf(rule, key) + 1;
  return { of, word: (rule, key, rid) => rid + of(rule, key) * 2 ** ARM_SHIFT, names: [{ rule: '', arm: NO_ARM }, ...arms.map(({ rule, arm }) => ({ rule, arm }))] };
}
/** The word of `rid`'s node at a site, or (no arms: the option off) the rule id alone. */
export const nodeWord = (arms: NodeArms | null, rule: string, key: string, rid: number): number => (arms ? arms.word(rule, key, rid) : rid);
