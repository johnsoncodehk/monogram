// An indent grammar whose rule has two alternatives that begin with the engine-emitted Indent
// token (a longest-match frame) beside one whose every scanned kind commits: the frame must stay
// for the kinds the lexer's indent machine emits (parser-ir.ts frameDispatch reads every kind a
// parser can buffer, not the scanned ones alone).
import { token, rule, defineGrammar, many, opt, plus, range, never } from '../../src/api.ts';

const Indent = token(never(), {});
const Dedent = token(never(), {});
const Newline = token(never(), {});
const Word = token(plus(range('a', 'z')), { scope: 'variable.other' });
const Item = rule(() => [[Indent, Word, Dedent], [Indent, Word, ':', Word, Dedent], Word]);
const Doc = rule(() => [[Word, ':', opt(Item), many(Newline, Word, ':', opt(Item))]]);

export default defineGrammar({
  name: 'indentframe', scopeName: 'source.indentframe', tokens: { Indent, Dedent, Newline, Word }, prec: [], rules: { Item, Doc },
  indent: { indentToken: 'Indent', dedentToken: 'Dedent', newlineToken: 'Newline', comment: '#' },
});
