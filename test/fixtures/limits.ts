// Settings whose values are expressions, with lists inside them: `ports = [80, [8000, 8080]];`. A list holds lists, and is reached through
// the rule with the operators only, so no parse keeps one for an edit (parser-ir.ts planSites). `>=` is composed from `>` and `=`:
// no rule names the `>`. The conditions of a setting have a word between them. A template with holes is what an old spelling of a
// line began with, and is only looked at. A pattern (`path = /^a+$/;`) must close on its line: only the lexer that recovers reads one that does not.
import { altPattern, defineGrammar, left, many, noneOf, not, notFollowedBy, op, opt, plus, range, rule, sep, seq, star, token, withHoles } from '../../src/api.ts';

const Name = token(plus(range('a', 'z')), { identifier: true });
const Number = token(plus(range('0', '9')));
const Text = token(seq('`', star(altPattern(noneOf('`', '$'), seq('$', notFollowedBy('{')))), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });
const Pattern = token(seq('/', plus(noneOf('/', '\n')), '/'), { regex: true, regexContext: { divisionAfterTypes: ['Name', 'Number'], divisionAfterTexts: [')', ']'] } });

const Literal: ReturnType<typeof rule> = rule(() => [Number, Pattern, ['[', opt(Literal, many(',', Literal)), ']']]);
const Value = rule(($) => [Literal, Name, ['(', $, ')'], [$, '(', sep($, ','), ')'], [$, op, $]]);
const Setting = rule(() => [[not(withHoles(Text, Value)), Name, '=', Value, opt('when', sep(Value, 'and')), ';']]);
const File = rule(() => [many(Setting)]);

export default defineGrammar({
  name: 'limits', scopeName: 'source.limits', tokens: { Name, Number, Text, Pattern }, rules: { File, Setting, Value, Literal }, entry: File,
  prec: [left('>=', '<='), left('+')], composeGt: true,
});
