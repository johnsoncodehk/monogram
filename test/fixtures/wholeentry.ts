// A token-stream grammar whose entry rule is the whole scope of total parsing (no top-level
// element: it begins with a sequence, not a repetition) and is not nullable: a repair before its
// first token has no caller to hold it (recovery-family.ts riRdIn, the extra token before a rule).
import { token, rule, defineGrammar, many, opt, plus, range } from '../../src/api.ts';

const Word = token(plus(range('a', 'z')), { scope: 'variable.other' });
const Item = rule(() => [['(', Word, ')'], ['(', Word, ':', Word, ')'], Word]);
// Two alternatives that begin alike (a longest match): after an extra first token the second may
// beat the first (`:a = b c`), and its node holds the `$error` once.
const Doc = rule(() => [[Word, ':', opt(Item), many(',', Word, ':', opt(Item))], [Word, '=', Word, many(Word)]]);

export default defineGrammar({ name: 'wholeentry', scopeName: 'source.wholeentry', tokens: { Word }, prec: [], rules: { Item, Doc } });
