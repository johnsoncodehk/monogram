// The error of a text the grammar does not derive, as every emitted parse() gives it: one function for all targets, and the words
// it shares with total parsing's diagnostics.
import { DEPTH_LIMIT } from './parser-ir.ts';
import { SLASH_CONFLICT } from '../grammar/grammar-analysis.ts';
import type { Expr, Fn, Stmt, TokInt } from './algo-ir.ts';

type Ex = Expr | string;
const x = (e: Ex): Expr => (typeof e === 'string' ? { k: 'var', name: e } : e);
const I = (v: number): Expr => ({ k: 'int', v }), S = (v: string): Expr => ({ k: 'str', v });
const bin = (op: Extract<Expr, { k: 'bin' }>['op']) => (a: Ex, b: Ex): Expr => ({ k: 'bin', op, a: x(a), b: x(b) });
const len = (e: Ex): Expr => ({ k: 'len', e: x(e) }), at = (list: Ex, i: Ex): Expr => ({ k: 'at', list: x(list), i: x(i) });
const last = (list: Ex): Expr => at(list, bin('sub')(len(list), I(1))), ti = (t: Ex, f: TokInt): Expr => ({ k: 'tokInt', t: x(t), f });

// The words the recovery's diagnostics (recovery-family.ts diagMessage) say too.
export const REJECT_END = 'unexpected end of input', rejectDeep = (): string => `unexpected nesting: deeper than ${DEPTH_LIMIT} levels`; // (a function: parser-ir.ts imports back here)
/* rejectAt: where a parse of toks that stopped at pos rejected src, and why: the interpreter's primary error, which a target puts
   `Parse error at offset N: ` before. deep: the token the nesting limit was passed at, or whose slash two forms claim (conf 1; the
   token count: after the last token), else -1. */
export function rejectFn(slash: boolean): Fn {
  const off = (e: Expr): Stmt => ({ k: 'set', name: 'off', e }), says = (e: Expr): Stmt => ({ k: 'return', es: [x('off'), e] });
  const unexpected = (after: string): Stmt => says({ k: 'cat', parts: [S("unexpected '"), { k: 'substr', s: x('src'), a: x('off'), b: ti(at('toks', 'i'), 'end') }, S(`'${after}`)] });
  return {
    name: 'rejectAt', doc: '', ret: ['int', 'str'],
    params: [{ name: 'src', ty: 'str' }, { name: 'toks', ty: 'toks' }, { name: 'pos', ty: 'idx' }, { name: 'deep', ty: 'int' }, ...(slash ? [{ name: 'conf', ty: 'int' as const }] : [])],
    body: [
      { k: 'let', name: 'i', ty: 'int', init: x('pos') }, { k: 'let', name: 'off', ty: 'int', init: I(0) },
      { k: 'if', c: bin('ge')('deep', I(0)), then: [{ k: 'set', name: 'i', e: x('deep') }] },
      { k: 'if', c: bin('lt')('i', len('toks')), then: [off(ti(at('toks', 'i'), 'off'))], else: [{ k: 'if', c: bin('gt')(len('toks'), I(0)), then: [off(ti(last('toks'), 'end'))] }] },
      ...(slash ? [{ k: 'if', c: bin('eq')('conf', I(1)), then: [says(S(SLASH_CONFLICT))] } as Stmt] : []),
      { k: 'if', c: bin('ge')('deep', I(0)), then: [says(S(rejectDeep()))] },
      { k: 'if', c: bin('ge')('i', len('toks')), then: [says(S(REJECT_END))] },
      { k: 'if', c: bin('gt')('i', I(0)), then: [unexpected(' after successful parse')] },
      unexpected(''),
    ],
  };
}
