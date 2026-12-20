// CHECKS: a grammar's static semantics ("It is a Syntax Error if …", ECMA-262's early errors) as plain
// data over the grammar's names, evaluated over a finished CST. The parser accepts the productions;
// what the productions accept and the language still forbids is a CST consumer's job
// (docs/CORRECTNESS.md), and this is that consumer, declared once per grammar (`javascript.checks.ts`).
//
// A checks spec (src/shape/shape2-schema.ts `ChecksSpec`) is written in the attribute calculus of a
// shape (shape v2): synthesized attributes computed from a node's subtree, inherited attributes a
// parent hands its children (an autocopy one, `copy: true`, passes to every child without an
// equation), and per (rule, arm) a list of checks, each a bool term that raises a diagnostic when it
// holds. It is loaded once against its grammar (`defineChecks`: every name and type is checked
// there, as `defineShape` does) and evaluated by `checkTree`.
//
// `checkTree` is the REFERENCE evaluator: over the interpreter's CST, small and obviously correct,
// not fast. It reads each node through the arm the parser took (`parse(text, { arms: true })`
// records it on the node: decided once, by the parser); a tree without arms is refused.
import type { CstNode } from '../interpreter/interpreter.ts';
import type { Grammar } from '../grammar/types.ts';
import { evaluator, loadSpec, type Shape } from './shape2-eval.ts';
import type { Check, ChecksSpec } from './shape2-schema.ts';

/** A checks spec checked against its grammar. */
export type Checks = { spec: ChecksSpec; shape: Shape };
/** One diagnostic: the check's id and message, and the span it names. */
export type Diagnostic = { id: string; message: string; offset: number; end: number };

export function defineChecks<const R extends string>(grammar: Grammar & { rules: readonly { name: R }[] }, spec: ChecksSpec<NoInfer<R>>): Checks;
export function defineChecks(grammar: Grammar, spec: ChecksSpec): Checks {
  const shape = loadSpec(grammar, { name: spec.name, rules: {}, synthesized: spec.synthesized, inherited: spec.inherited }, spec.checks as Record<string, Record<string, Check[]>>);
  return { spec, shape };
}

/** Every diagnostic of `checks` on the tree `root` of `src`, in document order (a node's own before
 * its descendants'). `root` must carry its arms (`parse(src, { arms: true })`). */
export function checkTree(checks: Checks, root: CstNode, src: string): Diagnostic[] {
  const ev = evaluator(checks.shape, root, src);
  const table = checks.spec.checks as Record<string, Record<string, Check[]> | undefined>;
  const out: Diagnostic[] = [];
  const visit = (n: CstNode): void => {
    if (n.rule !== '$template') {
      if (n.arm === undefined) throw new Error(`checks: the ${n.rule} node at ${n.offset}..${n.end} carries no arm: parse with { arms: true }`);
      for (const ch of table[n.rule]?.[n.arm] ?? []) {
        if (ev.at(n, ch.when) !== true) continue;
        const sp = ch.at === undefined ? { start: n.offset, end: n.end } : ev.span(n, ch.at);
        if (!sp) throw new Error(`checks: ${ch.id} holds on ${n.rule}.${n.arm} at ${n.offset}..${n.end}, but its child ${ch.at} is absent there`);
        out.push({ id: ch.id, message: ch.message, offset: sp.start, end: sp.end });
      }
    }
    for (const k of n.children) if ('children' in k) visit(k);
  };
  visit(root);
  return out;
}
