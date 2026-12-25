// The emit layer's core: the `Target` interface and `emitParser`, with no target attached. Each
// target's module (target-ts.ts, target-go.ts, target-rust.ts) imports only this,
// so a consumer that uses one target loads one target: the test runner (test/gate-deps.ts) reads
// a gate's inputs from its imports, and a gate of one target must not depend on the others.
// src/emit.ts is the public surface: this module and every target.
import type { Grammar } from '../grammar/types.ts';
import type { Shape } from '../shape/shape2-eval.ts';
import type { Checks } from '../shape/checks.ts';

// What a portable target emits beyond the default module. `recovery`: total parsing's entry
// `parseTotal` (docs/TARGETS.md "Errors and tokens"); without it the module has no such symbol and
// is byte-identical to the default emission.
// `trivia`: the skip tokens (comments) between tokens, `trivia(src, a, b)` over a gap [a, b) and
// the kind names (src/ir/lex-family.ts TRIVIA_FN); without it the module has no such symbol.
// `shape`: a parser that builds the shape's values instead of the CST (src/shape/shape-plan.ts; S1: the
// TypeScript target only, its synthesized-only terms); the shape must be defined on `grammar`.
// `recovery: 'verify'` (the gates' emission): as `true`, and every outcome total parsing's measure
// memo reads back is interpreted again and compared, a difference thrown (recovery-family.ts riMoCheck), and every re-lex of a slash is checked to have
// left the tokens before it as they were (trail.algo.ts `verify`).
// openRows (a gate's only, the TypeScript target's): a document's opening makes the rows below operator rules too, which else the
// first edit there makes; the total and the strict document then hold the same rows (test/portable-edits.ts, the typing trace).
// `checks`: a grammar's static semantics (src/checks.ts `defineChecks`), as an entry `check` over a parsed tree: the
// diagnostics the reference evaluator `checkTree` gives (src/ir/check.algo.ts); the checks must be defined on `grammar`.
// goals (a runner's only): the grammar's goal names (Grammar.goals), for the runner's `batch <goal>` mode.
// slash (a runner's only): the grammar has slash forms, so the Go runner parses through the library's parseText.
// lexGoal (a runner's only): the lexer reads the goal (parser-ir.ts lexReadsGoal), so the Go runner lexes in it.
export interface EmitOptions { recovery?: boolean | 'verify'; openRows?: boolean; trivia?: boolean; shape?: Shape; checks?: Checks; entries?: readonly string[]; goals?: readonly string[]; slash?: boolean; lexGoal?: boolean }

export interface Target {
  name: string;
  ext: string;                                    // emitted file extension (no dot)
  emitParser(grammar: Grammar, opts?: EmitOptions): string;   // the module: lexer + parser library, no I/O
  // A CLI harness (stdin → CST JSON) the verification gates APPEND to the library to make it
  // executable (Go: a separate runner.go). Not part of the parser.
  // With `opts.recovery` the runner also has the mode `batch-total` (the module must be emitted
  // with the same option).
  emitRunner?(opts?: EmitOptions): string;
}

// Every option's name (the type says when one is missing). A misspelled one would emit a parser without what it asked for.
const EMIT_OPTIONS: Record<keyof EmitOptions, true> = { recovery: true, openRows: true, trivia: true, shape: true, checks: true, entries: true, goals: true, slash: true, lexGoal: true };
export function checkEmitOptions(opts: EmitOptions): void {
  for (const key of Object.keys(opts)) {
    if (!Object.hasOwn(EMIT_OPTIONS, key)) throw new Error(`emitParser: unknown option '${key}' (known: recovery, trivia, shape, checks, entries)`);
  }
}

export function emitParser(grammar: Grammar, target: Target, opts: EmitOptions = {}): string {
  return target.emitParser(grammar, opts);
}

