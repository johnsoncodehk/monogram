// A line comment whose prefix is 4 UTF-16 units and 8 UTF-8 bytes. `//※` alone is three tokens, and the lexer read the
// place after them for the prefix's last character: a relex that counts the prefix in the wrong units keeps `/` when that
// character is typed (test/portable-edits.ts WIDE_EDITS).
import { token, rule, defineGrammar, many, plus, range, seq, star, noneOf } from '../../src/api.ts';

const Word = token(plus(range('a', 'z')), { identifier: true, scope: 'variable.other' });
const Line = token(seq('//※※', star(noneOf('\n'))), { skip: true, scope: 'comment.line' });
const Item = rule(() => [[Word], ['/'], ['※'], [';']]);
const Doc = rule(() => [[many(Item)]]);

export default defineGrammar({ name: 'widecomment', scopeName: 'source.widecomment', tokens: { Word, Line }, prec: [], rules: { Item, Doc }, entry: Doc });
