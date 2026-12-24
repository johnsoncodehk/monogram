import { alt, defineGrammar, many, noneOf, oneOf, plus, range, rule, seq, star, token } from '../../src/api.ts';

const letter = range('a', 'z'), digit = range('0', '9');
const Name = token(plus(letter), { identifier: true });
const Number = token(plus(digit));
const String = token(seq('"', star(noneOf('"', '\n')), '"'));
const Space = token(plus(oneOf(' ', '\n')), { skip: true });

const Setting = rule(() => [[Name, '=', alt(Number, String), ';']]);
const File = rule(() => [many(Setting)]);

export default defineGrammar({
  name: 'settings', tokens: { Name, Number, String, Space }, rules: { File, Setting }, entry: File,
});
