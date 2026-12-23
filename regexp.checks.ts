// The early errors of a regular expression literal (ECMA-262 22.2.1.1, Annex B.1.2.1) that regexp.ts leaves to
// its tree, and what the specification says of the flags (13.2.7.1). javascript.checks.ts runs them on every
// regular expression of a text, in the goal the flags name.
import grammar from './regexp.ts';
import { count, defineChecks, less, name, repeated, union, unionOf, without, type Check } from './src/checks.ts';
import { and, armOf, branch, c, cook, fold, iff, inh, match, not, or, present, syn, text, v, type Term } from './src/shape.ts';

const T = c(true), F = c(false), none = union();
const is = (on: Term, ...values: string[]): Term => match(on, Object.fromEntries(values.map((x) => [x, T])), F);
const legacy = is(inh('goal'), 'legacy'), unicodeSets = is(inh('goal'), 'unicodeSets');

// ── Unicode properties: the names ECMA-262 lists itself (22.2.1.10, tables 65 to 68) ──
// The values of Script and Script_Extensions are Unicode's, which adds some every year: they are not checked.
const words = (s: string): string[] => s.trim().split(/\s+/);
const SCRIPT = words('Script sc Script_Extensions scx'), CATEGORY = words('General_Category gc');
const BINARY = words(`ASCII ASCII_Hex_Digit AHex Alphabetic Alpha Any Assigned Bidi_Control Bidi_C Bidi_Mirrored Bidi_M Case_Ignorable CI Cased
  Changes_When_Casefolded CWCF Changes_When_Casemapped CWCM Changes_When_Lowercased CWL Changes_When_NFKC_Casefolded CWKCF
  Changes_When_Titlecased CWT Changes_When_Uppercased CWU Dash Default_Ignorable_Code_Point DI Deprecated Dep Diacritic Dia
  Emoji Emoji_Component EComp Emoji_Modifier EMod Emoji_Modifier_Base EBase Emoji_Presentation EPres Extended_Pictographic ExtPict
  Extender Ext Grapheme_Base Gr_Base Grapheme_Extend Gr_Ext Hex_Digit Hex IDS_Binary_Operator IDSB IDS_Trinary_Operator IDST
  ID_Continue IDC ID_Start IDS Ideographic Ideo Join_Control Join_C Logical_Order_Exception LOE Lowercase Lower Math
  Noncharacter_Code_Point NChar Pattern_Syntax Pat_Syn Pattern_White_Space Pat_WS Quotation_Mark QMark Radical Regional_Indicator RI
  Sentence_Terminal STerm Soft_Dotted SD Terminal_Punctuation Term Unified_Ideograph UIdeo Uppercase Upper Variation_Selector VS
  White_Space space XID_Continue XIDC XID_Start XIDS`);
/** Properties of strings, with `v` only. */
const STRINGS = words('Basic_Emoji Emoji_Keycap_Sequence RGI_Emoji_Modifier_Sequence RGI_Emoji_Flag_Sequence RGI_Emoji_Tag_Sequence RGI_Emoji_ZWJ_Sequence RGI_Emoji');
const CATEGORIES = words(`Cased_Letter LC Close_Punctuation Pe Connector_Punctuation Pc Control Cc cntrl Currency_Symbol Sc Dash_Punctuation Pd
  Decimal_Number Nd digit Enclosing_Mark Me Final_Punctuation Pf Format Cf Initial_Punctuation Pi Letter L Letter_Number Nl
  Line_Separator Zl Lowercase_Letter Ll Mark M Combining_Mark Math_Symbol Sm Modifier_Letter Lm Modifier_Symbol Sk
  Nonspacing_Mark Mn Number N Open_Punctuation Ps Other C Other_Letter Lo Other_Number No Other_Punctuation Po Other_Symbol So
  Paragraph_Separator Zp Private_Use Co Punctuation P punct Separator Z Space_Separator Zs Spacing_Mark Mc Surrogate Cs Symbol S
  Titlecase_Letter Lt Unassigned Cn Uppercase_Letter Lu`);
const ofStrings = is(text('name'), ...STRINGS);

// ── The groups of a pattern ──
// `groups`: the names it gives. Two alternatives may name a group alike (only one of them takes part in a
// match, MightBothParticipate), so what a disjunction hands on has each name once; `captures`: every `(` that captures.
const alternatives = (attr: string, init: Term): Term => fold('rest', init, 'g', union(v('g'), attr === 'groups' ? without(syn(attr, 'rest'), v('g')) : syn(attr, 'rest')));
const upward = (attr: string, own: (arm: 'capture' | 'namedCapture') => Term) => {
  const inner = syn(attr, 'disjunction');
  return { type: 'names' as const, rules: {
    Atom: { capture: union(own('capture'), inner), namedCapture: union(own('namedCapture'), inner), group: inner },
    Term: { lookahead: inner, lookbehind: inner, atom: syn(attr, 'atom') },
    Alternative: { term: syn(attr, 'term') },
    Disjunction: { first: alternatives(attr, syn(attr, 'first')), empty: alternatives(attr, none) },
  } };
};
const groupName = { type: 'names' as const, rules: { GroupName: { name: iff(is(cook('regexpName', 'name'), ''), none, name('name', 'regexpName')) } } };
const noName = { type: 'bool' as const, default: false, rules: { GroupName: { name: is(cook('regexpName', 'name'), '') } } };
const named = less(c(0), count(inh('names')));

/** A part of a class that can match more or less than one character (MayContainStrings, `v` only). */
const strings = { type: 'bool' as const, default: false, rules: {
  SetEscape: { property: ofStrings },
  SetString: { several: T },
  SetOperand: { nested: syn('strings', 'characterClass'), set: syn('strings', 'setEscape'), strings: fold('rest', or(not(present('first')), syn('strings', 'first')), 'a', or(v('a'), not(present('rest')), syn('strings', 'rest'))) },
  SetContents: {
    union: fold('alt', F, 'a', or(v('a'), branch('alt', { setRange: F, setOperand: syn('strings', 'setOperand') }))),
    intersection: fold('rest', syn('strings', 'first'), 'a', and(v('a'), syn('strings', 'rest'))),
    subtraction: syn('strings', 'first'),
  },
  CharacterClass: { sets: and(not(present('negated')), syn('strings', 'setContents')) },
} };

const outOfOrder = less(cook('regexpCharacter', 'to'), cook('regexpCharacter', 'from'));
const setInRange = or(is(armOf('from'), 'set'), is(armOf('to'), 'set'));
const flag = (f: string): Term => fold('flag', F, 'a', or(v('a'), is(text('flag'), f)));
const ORDER = 'the range in this class is out of order', K = '`\\k` names no group here (`\\k<name>`)', NAME = 'the name of a group is an identifier';

const checks: Record<string, Record<string, Check[]>> = {
  RegularExpression: { literal: [
    { id: 'flags', each: repeated(unionOf('flag', name('flag'))), message: 'the flag `{name}` is given twice' },
    { id: 'flags', when: and(flag('u'), flag('v')), message: 'the flags `u` and `v` exclude each other' },
  ] },
  Alternative: { term: [{ id: 'group-names', each: repeated(syn('groups', 'term')), message: 'the group `{name}` is named twice' }] },
  Term: { nothing: [{ id: 'quantifier', when: T, message: 'there is nothing to repeat' }] },
  Braces: { braces: [{ id: 'quantifier', when: less(cook('decimalValue', 'max'), cook('decimalValue', 'min')), message: 'the numbers of this quantifier are out of order' }] },
  Atom: {
    backreference: [{ id: 'escape', when: less(count(inh('captures')), cook('decimalValue', 'number')), message: 'the pattern has no group of this number' }],
    // Without a named group and without `u`, `\k<a>` is the text `k<a>`.
    named: [
      { id: 'group-names', when: and(or(not(legacy), named), syn('noName', 'groupName')), at: 'groupName', message: NAME },
      { id: 'group-names', each: iff(or(not(legacy), named), without(syn('groupName', 'groupName'), inh('names')), none), message: 'no group has the name `{name}`' },
    ],
    k: [{ id: 'group-names', when: named, message: K }],
    namedCapture: [{ id: 'group-names', when: syn('noName', 'groupName'), at: 'groupName', message: NAME }],
    group: [
      { id: 'modifiers', each: repeated(union(unionOf('add', name('add')), unionOf('remove', name('remove')))), message: 'the modifier `{name}` is given twice' },
      { id: 'modifiers', when: and(present('minus'), not(present('add')), not(present('remove'))), message: '`(?-:` changes no modifier' },
    ],
  },
  CharEscape: { codePoint: [{ id: 'escape', when: less(c(0x10ffff), cook('hexValue', 'digits')), message: 'the last code point is 10FFFF' }] },
  SetEscape: { property: [
    { id: 'property', when: iff(present('value'), not(is(text('name'), ...SCRIPT, ...CATEGORY)), not(or(is(text('name'), ...BINARY, ...CATEGORIES), and(unicodeSets, ofStrings)))), at: 'name', message: 'there is no such Unicode property' },
    { id: 'property', when: and(present('value'), is(text('name'), ...CATEGORY), not(is(text('value'), ...CATEGORIES))), at: 'value', message: 'there is no such general category' },
    { id: 'property', when: and(unicodeSets, not(present('value')), is(text('sign'), 'P'), ofStrings), message: 'a property of strings has no complement' },
  ] },
  ClassItem: { range: [
    { id: 'class-range', when: and(not(setInRange), outOfOrder), message: ORDER },
    { id: 'class-range', when: and(setInRange, not(legacy)), message: 'an end of a range is one character, not a set of them' },
  ] },
  ClassAtom: { k: [{ id: 'group-names', when: named, message: K }] },
  SetRange: { range: [{ id: 'class-range', when: outOfOrder, message: ORDER }] },
  CharacterClass: { sets: [{ id: 'class-strings', when: and(present('negated'), syn('strings', 'setContents')), message: 'a negated class cannot hold strings' }] },
};
export default defineChecks(grammar, {
  name: 'regexp',
  synthesized: {
    groups: upward('groups', (arm) => (arm === 'capture' ? none : syn('groupName', 'groupName'))),
    captures: upward('captures', () => name('open')),
    groupName, noName, strings,
  },
  inherited: {
    goal: { type: 'string', default: 'legacy', values: ['legacy', 'unicode', 'unicodeSets'], copy: true, rules: {} },
    names: { type: 'names', copy: true, rules: { RegularExpression: { literal: { disjunction: syn('groups', 'disjunction') } } } },
    captures: { type: 'names', copy: true, rules: { RegularExpression: { literal: { disjunction: syn('captures', 'disjunction') } } } },
  },
  checks,
});
