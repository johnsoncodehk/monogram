// The regular expression literal of ECMAScript (ECMA-262 22.2.1 "Patterns", Annex B.1.2): the grammar of
// the WHOLE token `/body/flags`, which javascript.ts reads as one token without looking inside. Its early
// errors are in regexp.checks.ts, and javascript.checks.ts reads every regular expression with both.
//
// A pattern has no tokens of its own: what a character means depends on where it stands (`(` in a class is a
// character) and on the flags (`\u{61}` is one letter with `u`, and sixty-one times `u` without). So a token
// here is one UTF-16 unit, whitespace included, and the productions do the rest, as the specification's do.
//
// Goals, chosen by the flags: `legacy` (neither `u` nor `v`: the productions of Annex B), `unicode` (`u`),
// `unicodeSets` (`v`). The specification has one parameter more, [NamedCaptureGroups]: a pattern is read
// without it, and again with it if it names a group. All it changes is `\k`, which is then no plain `k`:
// here a check says so (regexp.checks.ts, `named`), and a pattern is read once.
import { alt, arm, defineGrammar, field, many, many1, not, oneOf, opt, range, rule, token, when, type Alternative, type Element } from './src/api.ts';

// ── One token a unit: the letters and digits by what the productions tell apart ──
const Zero = token(oneOf('0')), OneToThree = token(oneOf(range('1', '3'))), FourToSeven = token(oneOf(range('4', '7'))), EightNine = token(oneOf('8', '9'));
const HexLetter = token(oneOf(range('a', 'f'), range('A', 'F'))), Letter = token(oneOf(range('g', 'z'), range('G', 'Z')));
const LowLine = token(oneOf('_')), Dollar = token(oneOf('$'));
const Space = token(oneOf(range('\0', ' '), '"', "'", '\x7f'));   // and the two quotes: characters no production names
const Lead = token(oneOf(range('\ud800', '\udbff'))), Trail = token(oneOf(range('\udc00', '\udfff')));
const NonAscii = token(oneOf(range('\x80', '\ud7ff'), range('\ue000', '\uffff')));

const octal = [Zero, OneToThree, FourToSeven], digits = [...octal, EightNine], letters = [HexLetter, Letter];
const octalDigit = alt(...octal), digit = alt(...digits), hex = alt(...digits, HexLetter), letter = alt(...letters);
/** Every unit that is no ASCII punctuator. */
const plain = [...digits, ...letters, LowLine, Space, NonAscii, Lead, Trail];
/** SyntaxCharacter and `/`: what `\` makes a character of with `u`. `$` is a token (it can stand in a name). */
const SYNTAX = ['^', '\\', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/'], syntax: Element[] = [...SYNTAX, Dollar];
/** The other punctuators: always characters. */
const OTHER = [',', '-', ':', '<', '=', '>', '!', '&', '#', '%', '@', ';', '~', '`'];

const Decimal = rule(() => [[many1(digit)]]);
const HexDigits = rule(() => [[many1(hex)]]);

// ── What follows a backslash, in a class and outside ──
const CharEscape = rule(() => [
  arm('control', alt('f', 'n', 'r', 't', 'v')),
  arm('controlLetter', 'c', letter),
  arm('zero', Zero, not(digit)),
  arm('octal', alt([alt(Zero, OneToThree), opt(octalDigit, opt(octalDigit))], [FourToSeven, opt(octalDigit)]), when('~u')),   // LegacyOctalEscapeSequence
  arm('hex', 'x', hex, hex),
  arm('unicode', 'u', hex, hex, hex, hex),
  arm('pair', 'u', when('+u', alt('d', 'D'), alt(EightNine, 'a', 'b', 'A', 'B'), hex, hex, '\\', 'u', alt('d', 'D'), alt('c', 'd', 'e', 'f', 'C', 'D', 'E', 'F'), hex, hex)),
  arm('codePoint', 'u', when('+u', '{', field('digits', HexDigits), '}')),
  arm('syntax', alt(...syntax), when('+u')),
  arm('identity', not(alt('c', 'k')), alt(...plain, ...syntax, ...OTHER), when('~u')),
]);
/** CharacterClassEscape: a set of characters. */
const SetEscape = rule(() => [
  arm('set', alt('d', 'D', 's', 'S', 'w', 'W')),
  arm('property', field('sign', alt('p', 'P')), when('+u', '{', field('name', PropertyWord), opt('=', field('value', PropertyWord)), '}')),
]);
const PropertyWord = rule(() => [[many1(alt(...digits, ...letters, LowLine))]]);
/** GroupName: an identifier, which regexp.checks.ts holds it to (`(?<1>)`, an escape of no letter). */
const GroupName = rule(() => [arm('name', '<', field('name', Name), '>')]);
const Name = rule(() => [[many1(alt(...digits, ...letters, LowLine, Dollar, NonAscii, Lead, Trail, ['\\', 'u', alt([hex, hex, hex, hex], ['{', HexDigits, '}'])]))]]);

// ── A class ──
const CharacterClass = rule(() => [
  arm('ranges', '[', when('~v'), opt('^'), many(ClassItem), ']'),
  arm('sets', '[', when('+v'), opt(field('negated', '^')), opt(SetContents), ']'),
]);
const ClassItem = rule(() => [
  arm('range', field('from', ClassAtom), '-', field('to', ClassAtom)),
  arm('one', ClassAtom),
]);
const inClass = [...plain, ...SYNTAX.filter((c) => c !== '\\' && c !== ']'), Dollar, ...OTHER];
const ClassAtom = rule(() => [
  arm('set', '\\', SetEscape),
  arm('escape', '\\', CharEscape),
  arm('backspace', '\\', 'b'),
  arm('dash', '\\', '-', when('+u')),
  arm('controlDigit', '\\', 'c', alt(...digits, LowLine), when('~u')),
  arm('k', '\\', field('k', 'k'), when('~u')),
  arm('backslash', '\\', when('~u')),   // `[\c]`: any other escape is longer
  arm('pair', Lead, Trail, when('+u')),
  arm('char', alt(...inClass)),
]);
// With `v` (ClassSetExpression): nested classes, `--`, `&&`, strings.
const SetContents = rule(() => [
  arm('union', many1(alt(SetRange, SetOperand))),
  arm('intersection', field('first', SetOperand), many1('&', '&', not('&'), field('rest', SetOperand))),
  arm('subtraction', field('first', SetOperand), many1('-', '-', field('rest', SetOperand))),
]);
const SetRange = rule(() => [arm('range', field('from', SetChar), '-', field('to', SetChar))]);
const SetOperand = rule(() => [
  arm('char', SetChar),
  arm('nested', CharacterClass),
  arm('set', '\\', SetEscape),
  arm('strings', '\\', 'q', '{', opt(field('first', SetString)), many('|', opt(field('rest', SetString))), '}'),
]);
const SetString = rule(() => [
  arm('one', SetChar),
  arm('several', SetChar, many1(field('rest', SetChar))),
]);
/** Two of these in a row are kept for operators to come (ClassSetReservedDoublePunctuator); one is a character. */
const DOUBLE: (string | typeof Dollar)[] = ['&', '!', '#', Dollar, '%', '*', '+', ',', '.', ':', ';', '<', '=', '>', '?', '@', '^', '`', '~'];
const SetChar = rule(() => [
  arm('escape', '\\', CharEscape),
  arm('punctuator', '\\', alt('&', '-', '!', '#', '%', ',', ':', ';', '<', '=', '>', '@', '`', '~')),
  arm('backspace', '\\', 'b'),
  arm('pair', Lead, Trail),
  arm('char', alt(...plain)),
  arm('single', alt(...DOUBLE.map((c): Alternative => [c, not(c)]))),
]);

// ── Outside a class ──
const Braces = rule(() => [arm('braces', '{', field('min', Decimal), opt(',', opt(field('max', Decimal))), '}')]);
const Quantifier = rule(() => [
  arm('symbol', field('symbol', alt('*', '+', '?')), opt(field('lazy', '?'))),
  arm('braces', Braces, opt(field('lazy', '?'))),
]);
const modifier = alt('i', 'm', 's');
const Atom = rule(() => [
  arm('dot', '.'),
  arm('backreference', '\\', when('+u', not(Zero), field('number', Decimal))),
  arm('named', '\\', 'k', GroupName),
  arm('k', '\\', field('k', 'k'), when('~u')),
  arm('set', '\\', SetEscape),
  arm('escape', '\\', not(alt('b', 'B')), CharEscape),
  arm('backslash', '\\', 'c', when('~u')),   // `\c` before no letter: a backslash, then `c`
  arm('class_', CharacterClass),
  arm('capture', field('open', '('), not('?'), opt(Disjunction), ')'),
  arm('namedCapture', field('open', '('), '?', GroupName, opt(Disjunction), ')'),
  arm('group', '(', '?', many(field('add', modifier)), opt(field('minus', '-'), many(field('remove', modifier))), ':', opt(Disjunction), ')'),
  arm('char', alt(...plain, ...OTHER)),
  arm('bracket', alt(']', '}', '{'), when('~u')),   // ExtendedPatternCharacter: `{` that begins no quantifier (one is longer)
]);
const Term = rule(() => [
  arm('edge', alt('^', Dollar)),
  arm('wordEdge', '\\', alt('b', 'B')),
  arm('lookahead', '(', '?', alt('=', '!'), opt(Disjunction), ')', opt(when('~u', Quantifier))),   // QuantifiableAssertion
  arm('lookbehind', '(', '?', '<', alt('=', '!'), opt(Disjunction), ')'),
  arm('atom', Atom, opt(Quantifier)),
  arm('nothing', Quantifier),   // no such term: InvalidBracedQuantifier, and `*` likewise, for regexp.checks.ts to name
]);
const Alternative_ = rule(() => [[many1(Term)]]);
const Disjunction = rule(() => [
  arm('first', field('first', Alternative_), many('|', opt(field('rest', Alternative_)))),
  arm('empty', many1('|', opt(field('rest', Alternative_)))),
]);
const RegularExpression = rule(() => [arm('literal', '/', opt(Disjunction), '/', many(field('flag', alt('d', 'g', 'i', 'm', 's', 'u', 'v', 'y'))))]);

export default defineGrammar({
  name: 'regexp',
  scopeName: 'source.regexp',
  whitespace: 'token',
  params: { u: false, v: false },
  goals: { legacy: {}, unicode: { u: true }, unicodeSets: { u: true, v: true } },
  tokens: { Zero, OneToThree, FourToSeven, EightNine, HexLetter, Letter, LowLine, Dollar, Space, Lead, Trail, NonAscii },
  rules: { Decimal, HexDigits, CharEscape, SetEscape, PropertyWord, GroupName, Name, CharacterClass, ClassItem, ClassAtom, SetContents, SetRange, SetOperand, SetString, SetChar, Braces, Quantifier, Atom, Term, Alternative: Alternative_, Disjunction, RegularExpression },
});
