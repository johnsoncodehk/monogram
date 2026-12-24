// Fixture: an identifier token whose own pattern is ASCII beside another token that can begin beyond ASCII (`Text`,
// anything but white space and `;`). A name goes on beyond ASCII in its own match, so `aé` is one Name, never a Name and a
// Text; `é` alone, which the Name's pattern does not begin, is a Text (it is declared, so it is asked before the
// Unicode fallback). `in` with a tail beyond ASCII is a name, not the word.
import { token, rule, defineGrammar, seq, noneOf, range, oneOf, star, plus, many } from '../../src/api.ts';

const Name = token(seq(range('a', 'z'), star(oneOf(range('a', 'z'), range('0', '9')))), { identifier: true });
const Text = token(plus(noneOf(' ', '\t', '\n', '\r', '\f', '\v', ';')));

const Stmt = rule(() => [[Name, 'in', Name, ';'], [Name, Text, ';'], [Text, ';'], [Name, ';']]);
const Program = rule(() => [[many(Stmt)]]);

export default defineGrammar({ name: 'twowords', tokens: { Name, Text }, rules: { Stmt, Program }, entry: Program });
