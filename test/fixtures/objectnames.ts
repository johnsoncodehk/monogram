// A language whose keywords, tokens or rules are called `constructor`, `toString`, `__proto__`: names every JavaScript object answers to.
// test/object-names.ts compares its highlighters with those of the same language under invented names; the parsers of its default form,
// keywords and rules so called, are in test/portable-cases.ts.
import { token, rule, defineGrammar, left, right, op, seq, oneOf, range, star, plus, noneOf, many, opt, sep } from '../../src/api.ts';
import type { Grammar } from '../../src/grammar/types.ts';

export const NAMES = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', '__proto__'];
export const invented = (n: string): string => n === '__proto__' ? '__protp__' : n.slice(0, -1) + String.fromCharCode(n.charCodeAt(n.length - 1) + 1);

/** `n`: the name that stands for each of NAMES. As a keyword each is used in every place a table is asked about; `kind` says what else has the names. */
export function language(n: (name: string) => string, kind: 'keywords' | 'tokens' | 'rules'): Grammar {
  const [construct, toStr, value, own, proto, dunder] = NAMES.map(n) as [string, string, string, string, string, string];
  const letter = oneOf(range('a', 'z'), range('A', 'Z'), '_'), named = (plain: string, name: string): string => kind === 'tokens' ? name[0]!.toUpperCase() + name.slice(1) : plain;
  const Ident = token(seq(letter, star(oneOf(range('a', 'z'), range('A', 'Z'), range('0', '9'), '_'))), { identifier: true, scope: 'variable.other.readwrite' });
  const Num = token(plus(range('0', '9')), { scope: 'constant.numeric' });
  const Str = token(seq('"', star(noneOf('"')), '"'), { string: true, scope: 'string.quoted.double' });
  const Mark = token(seq('@', plus(range('a', 'z'))), { scope: 'entity.name.function.decorator' });
  const Type = rule(($) => [
    Ident, [construct, $], [toStr], ['(', $, ')'], [value, '<', $, '>'], [Ident, '<', sep($, ','), '>'], ['{', many(Ident, ':', $, ';'), '}'],
    [$, '|', $], [$, dunder, $], [$, '[', ']'],
  ], { type: true, prec: [left('|'), left(dunder), right(construct)] });
  const Expr = rule(($) => [
    Ident, Num, Str, ['(', $, ')'], [toStr, $], [proto, '(', sep($, ','), ')'], [$, '(', sep($, ','), ')'], [$, '.', Ident], [$, op, $], [$, value, Type],
  ]);
  const Param = rule(() => [[Ident, opt(':', Type)]]);
  const Block = rule(() => [['{', many(Stmt), '}']]);
  const Stmt = rule(() => [
    [own, Ident, opt(':', Type), '=', Expr, ';'], [dunder, Ident, '=', Type, ';'], [construct, '(', Expr, ')', Block],
    [many(Mark), proto, Ident, '(', sep(Param, ','), ')', opt(':', Type), Block], [toStr, opt(Expr), ';'], [Expr, ';'],
  ]);
  const Program = rule(() => [many(Stmt)]);
  return defineGrammar({
    name: 'objectnames', scopeName: 'source.objectnames',
    tokens: { Ident, [named('Num', construct)]: Num, [named('Str', toStr)]: Str, [named('Mark', value)]: Mark },
    prec: [left('+', '-'), left('*'), left(value)],
    scopes: { 'keyword.operator.expression': [construct, value], 'support.type.primitive': [toStr], 'storage.type': [own, dunder], 'storage.type.function': [proto], 'keyword.control': [toStr, construct] },
    rules: kind === 'rules' ? { [construct]: Type, [toStr]: Expr, [value]: Block, [own]: Stmt, Param, Program } : { Type, Expr, Block, Stmt, Param, Program },
  } as unknown as Parameters<typeof defineGrammar>[0]) as unknown as Grammar;
}

export default language((name) => name, 'rules');
