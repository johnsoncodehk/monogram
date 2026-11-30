// Cursor family: the parser cursor's run-time helpers that every target spelled by hand (the
// position moved back, the look extent, the recognize forms' token tests), authored once and
// printed as engine methods over the cursor's fields (algo-ir EngineField): its position, its
// token list, and the look extent (max_look: the furthest token peeked before the last move back;
// peek_end: one past the latest peek).

import { type EngineField, type Expr, type Fn, type Lowering, type Stmt, type TokInt, printFns } from '../src/ir/algo-ir.ts';

const v = (name: string): Expr => ({ k: 'var', name });
const n = (k: number): Expr => ({ k: 'int', v: k });
const g = (f: string): Expr => ({ k: 'eng', f });
const put = (f: string, e: Expr): Stmt => ({ k: 'setEng', f, e });
const bin = (op: (Expr & { k: 'bin' })['op'], a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b });
const ret = (e: Expr): Stmt => ({ k: 'return', es: [e] });

export const CURSOR_FIELDS: EngineField[] = [{ name: 'pos', ty: 'idx' }, { name: 'toks', ty: 'toks' }, { name: 'peekEnd', ty: 'idx' }, { name: 'maxLook', ty: 'idx' }];

const fold: Stmt = { k: 'if', c: bin('gt', g('peekEnd'), g('maxLook')), then: [put('maxLook', g('peekEnd'))] };
const method = (name: string, doc: string, params: [string, 'idx' | 'lid'][], ret: ('idx' | 'bool')[], body: Stmt[], reads = false): Fn =>
  ({ name, doc, params: params.map(([pn, ty]) => ({ name: pn, ty })), ret, body, inline: true, method: true, ...(reads ? { reads } : {}) });
// The recognize form's test of the next token's field f against x: a peek, and past it on a match.
const tokTest = (name: string, x: string, f: TokInt): Fn => method(name, '', [[x, 'lid']], ['bool'], [
  { k: 'let', name: 'i', ty: 'idx', init: g('pos') },
  put('peekEnd', bin('add', v('i'), n(1))),
  { k: 'if', c: bin('or', bin('ge', v('i'), { k: 'len', e: g('toks') }), bin('ne', { k: 'tokInt', t: { k: 'at', list: g('toks'), i: v('i') }, f }, v(x))), then: [ret({ k: 'bool', v: false })] },
  put('pos', bin('add', v('i'), n(1))),
  ret({ k: 'bool', v: true }),
]);

export const CURSOR_FNS: Fn[] = [
  method('back', 'Move the position back to sp (sp <= pos), first folding the abandoned stretch\'s furthest peek into maxLook.', [['sp', 'idx']], [], [fold, put('pos', v('sp'))]),
  method('lookEnd', 'One past the furthest token the current entry examined.', [], ['idx'], [{ k: 'if', c: bin('gt', g('peekEnd'), g('maxLook')), then: [ret(g('peekEnd'))] }, ret(g('maxLook'))], true),
  method('lookReset', 'Start recording an entry\'s extent.', [], [], [put('maxLook', n(0)), put('peekEnd', n(0))]),
  tokTest('matchLitR', 'lid', 'lid'),
  tokTest('matchTokR', 'kid', 'kid'),
];

// The family's methods `only` admits (a target prints the helpers its plan calls).
export function emitCursorFamily(L: Lowering, only: (name: string) => boolean): string {
  return printFns(L, CURSOR_FNS, [], [], [], (f) => only(f.name), false, CURSOR_FIELDS);
}
