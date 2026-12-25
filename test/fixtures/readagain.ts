// Nests read again where that is easy to miss (src/ir/kept-calls.ts). `a(a(a(b)))`: the arm with the `!` reads the whole nest and gives it up, the other arm
// ends before the nest, and what CALLS the rule reads it again. `^ a a a a`: the same, one token at a time.
import { alt, defineGrammar, many, opt, plus, range, rule, token } from '../../src/api.ts';

const Id = token(plus(range('a', 'z')), { identifier: true });
const Open = rule(() => [[Id, '(', Call, ')', '!'], [Id, '(']]);
const Call = rule(() => [[Open, Call, ')'], [Id]]);
const Word = rule(() => [[Id, Line, '!'], [Id]]);
const Line = rule(() => [[Word, opt(Line)]]);
const File = rule(() => [[many(alt(Call, ['^', Line]), ';')]]);

export default defineGrammar({ name: 'readagain', scopeName: 'source.readagain', tokens: { Id }, rules: { Open, Call, Word, Line, File }, entry: File });
