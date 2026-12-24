// A settings language without nesting, as someone writes first: lines, and nothing that holds itself. Two readings of a line
// begin with one rule, whose failure a generated parser keeps; Go kept it in a function that it printed only for a grammar that
// nests, so its parser did not compile.
import { token, rule, defineGrammar, many, opt, range, plus } from '../../src/api.ts';

const Name = token(plus(range('a', 'z')), { identifier: true });
const Number = token(plus(range('0', '9')));

const Path = rule(() => [[Name, many('.', Name)]]);
const Tags = rule(() => [['tags', Name, many(Name, ':'), many(',', opt(Number, '-'), Name)]]);
const Line = rule(() => [
  [Path, '=', Path, ';'],
  [Path, '=', Number, ';'],
  [opt('set'), opt('my'), Name, Number],
  [Name, Name, Name, '!'],
  Tags,
]);
const File = rule(() => [[many(Line)]]);

export default defineGrammar({
  name: 'flatlines', scopeName: 'source.flatlines',
  tokens: { Name, Number }, prec: [],
  rules: { Path, Tags, Line, File }, entry: File,
});
