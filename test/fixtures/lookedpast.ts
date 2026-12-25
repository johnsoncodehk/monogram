// A name with calls in it is looked at, further than it ends, and then read. Its end is kept (parser-ir.ts markPicks), and with it how far
// the reading came: in `a = b(c;` it ends behind `b`, and the mistake is at the `;` (candmemo-family.ts keepsReach).
import { alt, defineGrammar, many, not, plus, range, rule, token } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Target: any = rule(() => [[Id, many(alt(['.', Id], ['(', Stmt, ')']))]]);
const Assign = rule(() => [[Target, '=', not(not([Target, '('])), Target, '(', ';']]);
const Empty = rule(() => [[Target, '=', '!']]);
const Stmt: any = rule(() => [Assign, Empty]);
const Program = rule(() => [[many(Stmt)]]);

export default defineGrammar({ name: 'lookedpast', scopeName: 'source.lookedpast', tokens: { Id }, prec: [], rules: { Target, Assign, Empty, Stmt, Program }, entry: Program });
