// An indent grammar whose entry rule is `many(Item)` (a reuse plan: the document reuses top-level
// items an edit leaves alone) and whose items read a token flag beyond nl: an item's nested block
// is refused after a comment (`noCommentBefore` on its Indent). A comment that replaces white space
// of its own length changes that flag and no token's kind, span or text: the document's alignment
// must see the flag (reuse-family.ts computeAlignCore), else it reuses the item the flag changed.
import { token, rule, defineGrammar, many, opt, plus, range, never, noCommentBefore, seq, star, noneOf } from '../../src/api.ts';

const Indent = token(never(), {});
const Dedent = token(never(), {});
const Newline = token(never(), {});
const Comment = token(seq('#', star(noneOf('\n'))), { skip: true, scope: 'comment.line.number-sign' });
const Word = token(plus(range('a', 'z')), { scope: 'variable.other' });
const Item = rule(() => [[opt(Newline), Word, opt(noCommentBefore, Indent, Word, many(Newline, Word), Dedent)]]);
const Doc = rule(() => [many(Item)]);

export default defineGrammar({
  name: 'indententries', scopeName: 'source.indententries', tokens: { Indent, Dedent, Newline, Comment, Word }, prec: [], rules: { Doc, Item }, entry: Doc,
  indent: { indentToken: 'Indent', dedentToken: 'Dedent', newlineToken: 'Newline', comment: '#' },
});
