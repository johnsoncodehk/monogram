// A whole small language of the kind people write with Monogram as its parser: scenes by indentation (`Lamp%left+red(size=2 on) > bulb`),
// lines of free text, cues, kept and silent comments, raw blocks, and properties in brackets whose values hold strings, templates and
// braces. It joins what the other indent fixtures try one by one: identifier tokens (three, two of them `blockOnly`), a template token,
// `indent.rawBlock`, brackets, and rules that are parsed on their own (EmitOptions.entries: Props, Speech).
import { token, rule, defineGrammar, alt, many, many1, opt, adjacent, altPattern, seq, oneOf, noneOf, notFollowedBy, range, star, plus, never, anyChar } from '../../src/api.ts';

const Indent = token(never(), {}), Dedent = token(never(), {}), Newline = token(never(), {}), Raw = token(never(), {});
const letter = oneOf(range('a', 'z'), range('A', 'Z')), digit = range('0', '9'), part = oneOf(letter, digit, '-', '_');
// a line's own words
const Place = token(seq('%', plus(part)), { blockOnly: true });
const Mood = token(seq('+', plus(part)), { blockOnly: true });
const Cue = token(seq('~', plus(letter)), { blockOnly: true });
const Actor = token(seq(range('A', 'Z'), star(part)), { blockOnly: true, identifier: true });
const Thing = token(seq(range('a', 'z'), star(part)), { blockOnly: true, identifier: true });
const KeptBox = token(seq('<#!', star(seq(notFollowedBy('#>'), anyChar()), { greedy: false }), '#>'));
const KeptNote = token(seq('--!', star(noneOf('\n'))));
const Note = token(seq('--', star(noneOf('\n'))), { skip: true });
const Box = token(seq('<#', star(seq(notFollowedBy('#>'), anyChar()), { greedy: false }), '#>'), { skip: true });
const Words = token(plus(noneOf(' ', '\t', '\n', '\r', '(', ')', '>', '|')), { blockOnly: true });
// words inside brackets
const Prop = token(seq(oneOf(letter, '~', ':', '%'), star(oneOf(part, '.', ':', '~', '$'))), { identifier: true });
const Quoted = token(seq('"', star(altPattern(seq('\\', oneOf('"', '\\')), noneOf('"', '\\'))), '"'), { escape: seq('\\', anyChar()) });
const Single = token(seq("'", star(altPattern(seq('\\', oneOf("'", '\\')), noneOf("'", '\\'))), "'"), { escape: seq('\\', anyChar()) });
const Template = token(seq('`', star(altPattern(noneOf('`', '\\', '$'), seq('\\', oneOf('`', '\\', '$')), seq('$', notFollowedBy('{')))), '`'), { template: { open: '`', interpOpen: '${', interpClose: '}' } });
const Bare = token(plus(noneOf(' ', '\t', '\n', '\r', '(', ')', '{', '}', '"', "'", '`', '=', '>', '|', ',')));

const Code = rule(() => [[many1(alt(Prop, Quoted, Single, Template, Bare, '=', '>', '|', ',', ['(', opt(Code), ')'], ['{', opt(Code), '}']))]]);
const Value = rule(() => [Quoted, Single, Template, ['{', opt(Code), '}'], Prop, Bare]);
const Setting = rule(() => [[Prop, opt('=', Value)]]);
const Props = rule(() => [['(', many(Setting), ')']]);
const Speech = rule(() => [[many1(alt(Words, Thing, Actor, Place, Mood, Cue, Prop, Quoted, Single, Template, Bare, '=', '>', '|', '(', ')', ','))]]);
const Head = rule(() => [[alt(Thing, Actor), many(adjacent, alt(Place, Mood))], [alt(Place, Mood), many(adjacent, alt(Place, Mood))]]);
const Piece = rule(() => [
  [Head, opt(adjacent, Props), Raw],
  [Head, opt(adjacent, Props), opt(alt(['>', Piece], Speech)), opt(Indent, Lines, Dedent)],
]);
const Said = rule(() => [['|', opt(Speech)]]);
const When = rule(() => [[Cue, opt('(', opt(Code), ')'), opt(Indent, Lines, Dedent)]]);
const Line = rule(() => [When, Said, [KeptNote], [KeptBox], [Raw], Piece, [Speech]]);
const Lines = rule(() => [[Line, many(Newline, Line)]]);
const Scene = rule(() => [[opt(Lines)]]);

export default defineGrammar({
  name: 'stage', scopeName: 'source.stage',
  tokens: { Indent, Dedent, Newline, Raw, Place, Mood, Cue, Actor, Thing, KeptBox, KeptNote, Note, Box, Words, Prop, Quoted, Single, Template, Bare },
  rules: { Code, Value, Setting, Props, Speech, Head, Piece, Said, When, Line, Lines, Scene }, entry: Scene, expression: Code,
  indent: { indentToken: 'Indent', dedentToken: 'Dedent', newlineToken: 'Newline', flowOpen: ['('], flowClose: [')'], comment: '--', commentExcept: '!', rawBlock: { token: 'Raw' } },
});
