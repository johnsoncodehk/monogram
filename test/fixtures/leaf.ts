// A small template language by indentation with raw blocks: `script:`, `note(a b):md` or `:md` at the end of a line takes the lines that
// are indented more as they are. An indent grammar with `indent.rawBlock` could not be emitted (src/ir/indent-family.ts `rawBlock`).
import { token, rule, defineGrammar, alt, many, many1, opt, seq, oneOf, noneOf, range, star, plus, never } from '../../src/api.ts';

const Indent = token(never(), {}), Dedent = token(never(), {}), Newline = token(never(), {});
const letter = range('a', 'z');
const Raw = token(never(), {});
const Name = token(seq(letter, star(oneOf(letter, range('0', '9'), '-'))));
const Str = token(seq('"', star(noneOf('"', '\n')), '"'));
const Mark = token(plus(oneOf('.', ',', '!', "'")));

const Pairs = rule(() => [['(', many(alt(Name, Str, ':')), ')']]);
const Leaf = rule(() => [
  [Name, opt(Pairs), Raw],
  [Raw],
  [Name, opt(Pairs), opt(many1(alt(Name, Str, Mark, ':'))), opt(Indent, Leaves, Dedent)],
]);
const Leaves = rule(() => [[Leaf, many(Newline, Leaf)]]);
const Page = rule(() => [[opt(Leaves)]]);

export default defineGrammar({
  name: 'leaf', scopeName: 'source.leaf',
  tokens: { Indent, Dedent, Newline, Raw, Name, Str, Mark },
  rules: { Pairs, Leaf, Leaves, Page }, entry: Page,
  indent: { indentToken: 'Indent', dedentToken: 'Dedent', newlineToken: 'Newline', flowOpen: ['('], flowClose: [')'], rawBlock: { token: 'Raw' } },
});
