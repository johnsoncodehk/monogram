// What a generated module (`src/ir/*.algo.gen.ts`, written by src/algo-ts.ts) calls when it is
// instantiated: the generation-time constructs whose value depends on its inputs, and the
// side table that lets a printer error name the source line. Imported on the emit path; it
// imports nothing that reads sources.
import { AUTHORED_AT, type Expr, type Fn, type Stmt } from './algo-ir.ts';

// Names a caller gives the instance in place of the source's (an instance of a template under
// other names: the recovery interpreter's rbScan is riRbScan).
export type Rename = Partial<Record<string, string>>;

// `$anyEq(x, $.list)`: x === a || x === b || … over the list's values, left to right; false for none.
export function anyEq(x: Expr, list: readonly number[]): Expr {
  if (list.length === 0) return { k: 'bool', v: false };
  return list.map((v): Expr => ({ k: 'bin', op: 'eq', a: x, b: { k: 'int', v } })).reduce((a, b) => ({ k: 'bin', op: 'or', a, b }));
}

// Records where a node was authored: `at(line, col, node)` returns the node.
export function authoredIn(file: string): <T extends Fn | Stmt>(line: number, col: number, node: T) => T {
  return (line, col, node) => (AUTHORED_AT.set(node, `${file}:${line}:${col}: `), node);
}
