// The error of a text the grammar does not derive, as every emitted parse() gives it: one function for all targets, and the words
// it shares with total parsing's diagnostics.
import { DEPTH_LIMIT } from './parser-ir.ts';
import { SLASH_CONFLICT } from '../grammar/grammar-analysis.ts';
import type { Expr, Fn, Stmt, TokInt } from './algo-ir.ts';

/** What a tree of a target with a leaf word holds at most: tokens (the word's token field is 25 bits: encodeLeaf) and bytes of text (an
 * offset is a signed 32-bit integer in a document's lists). A text with more is a lexer error of its own kind, at the first token or
 * byte past them, for a total lex too (no tree could name it). */
export const LEAF_TOKS = 33554432, E_FULL = 13;
export const TEXT_BYTES = 2147483647, E_LONG = 14;
// No error of a text: a window of a document's relex that stopped before the text ends (relex-family.ts THE CUT). No message names it.
export const E_CUT = 15;
export const LIMIT_ERRORS = [
  { kind: E_FULL, head: 'Too many tokens at offset ', tail: `: a tree holds ${LEAF_TOKS} at most` },
  { kind: E_LONG, head: 'Text too long at offset ', tail: `: a tree holds ${TEXT_BYTES} bytes at most` },
] as const;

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
   token count: after the last token), else -1. `place` (ParserIR.guards): pos is the error's place, and rest says whether the
   tokens before it are a whole text; without it, tokens before pos always are. */
export function rejectFn(slash: boolean, place = false): Fn {
  const off = (e: Expr): Stmt => ({ k: 'set', name: 'off', e }), says = (e: Expr): Stmt => ({ k: 'return', es: [x('off'), e] });
  const unexpected = (after: string): Stmt => says({ k: 'cat', parts: [S("unexpected '"), { k: 'substr', s: x('src'), a: x('off'), b: ti(at('toks', 'i'), 'end') }, S(`'${after}`)] });
  return {
    name: 'rejectAt', doc: '', ret: ['int', 'str'],
    params: [{ name: 'src', ty: 'str' }, { name: 'toks', ty: 'toks' }, { name: 'pos', ty: 'idx' }, { name: 'deep', ty: 'int' }, ...(slash ? [{ name: 'conf', ty: 'int' as const }] : []), ...(place ? [{ name: 'rest', ty: 'bool' as const }] : [])],
    body: [
      { k: 'let', name: 'i', ty: 'int', init: x('pos') }, { k: 'let', name: 'off', ty: 'int', init: I(0) },
      { k: 'if', c: bin('ge')('deep', I(0)), then: [{ k: 'set', name: 'i', e: x('deep') }] },
      { k: 'if', c: bin('lt')('i', len('toks')), then: [off(ti(at('toks', 'i'), 'off'))], else: [{ k: 'if', c: bin('gt')(len('toks'), I(0)), then: [off(ti(last('toks'), 'end'))] }, ...(place ? [{ k: 'if', c: bin('lt')('deep', I(0)), then: [off(len('src'))] } as Stmt] : [])] },
      ...(slash ? [{ k: 'if', c: bin('eq')('conf', I(1)), then: [says(S(SLASH_CONFLICT))] } as Stmt] : []),
      { k: 'if', c: bin('ge')('deep', I(0)), then: [says(S(rejectDeep()))] },
      { k: 'if', c: bin('ge')('i', len('toks')), then: [says(S(REJECT_END))] },
      { k: 'if', c: place ? bin('and')('rest', bin('gt')('i', I(0))) : bin('gt')('i', I(0)), then: [unexpected(' after successful parse')] },
      unexpected(''),
    ],
  };
}
