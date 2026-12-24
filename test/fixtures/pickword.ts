// Two alternatives that begin with the same rule at an identifier, and a third that begins with a word (src/ir/parser-ir.ts markPicks): the
// word is an identifier too, so `if (a) b = c` is read as a call `if(a)` when the third is forgotten.
import { alt, defineGrammar, many, plus, range, rule, token } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Target: any = rule(() => [[Id, many(alt(['.', Id], ['(', Stmt, ')']))]]);
const Assign = rule(() => [[Target, '=', Target]]);
const Call = rule(() => [[Target]]);
const Stmt: any = rule(() => [Assign, Call, ['if', '(', Stmt, ')', Stmt]]);
const Program = rule(() => [[many(Stmt)]]);

export default defineGrammar({ name: 'pickword', scopeName: 'source.pickword', tokens: { Id }, prec: [], rules: { Target, Assign, Call, Stmt, Program }, entry: Program });
