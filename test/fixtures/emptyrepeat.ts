// Repetitions of what can match no token: an iteration that takes none ends the repetition (Step.empty). Each rule opens with a
// sign of its own: an optional, one or more of one, a list, a choice with an empty branch (the last, and the first: what stands
// after it is never tried), a list of repetitions (it may begin with a delimiter), one in another, one in a lookahead, one that
// can also fail; then two operators whose tail is one, and the entry's own.
import { alt, defineGrammar, left, many, many1, not, op, oneOf, opt, plus, range, right, prefix, rule, sep, token } from '../../src/api.ts';

const Word = token(plus(oneOf(range('a', 'z'))), { identifier: true });
const Marks = rule(() => [['[', many(opt('!')), ']']]);
const Group = rule(() => [['(', many1(opt(Expr)), ')']]);
const Lists = rule(() => [['{', many(sep(Word, ',')), '}']]);
const Last = rule(() => [['<', many(alt('#', opt(Expr))), '>']]);
const First = rule(() => [['=', many(alt(opt('!'), '#')), '.']]);
const Holes = rule(() => [['%', Cells]]);
const Cells = rule(() => [[sep(many(opt(Word)), ','), '.']]);
const Nest = rule(() => [['&', many(many1(opt(Expr), many(opt('!')))), '.']]);
const Look = rule(() => [['@', not([many(opt('!')), '#']), many(opt('!')), opt(Word)]]);
const Fails = rule(() => [['~', many(not('#'), opt(Word)), opt('#'), '.']]);
const Item = rule(() => [Marks, Group, Lists, Last, First, Holes, Nest, Look, Fails]);
const Expr: ReturnType<typeof rule> = rule(($) => [Item, Word, [$, op, $], [prefix, $], [$, '?', many(opt('!'))], [$, ':', many1(opt('!')), '.']]);
const Program = rule(() => [many(opt(Expr), opt(';'))]);

export default defineGrammar({ name: 'emptyrepeat', scopeName: 'source.emptyrepeat', tokens: { Word }, prec: [left('+'), right('*'), right(prefix('-'))], rules: { Marks, Group, Lists, Last, First, Holes, Cells, Nest, Look, Fails, Item, Expr, Program }, entry: Program });
