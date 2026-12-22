// XML 1.0 (Fifth Edition, https://www.w3.org/TR/xml/): the grammar is the recommendation's productions, `[n]` below
// their numbers. A file is a ROOT ELEMENT REGION (docs/REGIONS.md), the mechanism of html.ts: the children of a frame
// that never pops. Unlike HTML it has no void elements, no raw text, no omitted tags and no unquoted values, and a file
// that is not well-formed is rejected.
//
// Not decided here (test/xml-conformance.ts counts each): what needs the declarations' meaning (an entity's replacement
// text, so whether `&a;` is declared, recursive or well-formed; an external subset), two attributes of one name, a
// character number that is no character, and the nesting of an element content model (without bound, so no token holds it:
// every name, separator and parenthesis stands where one may, but `((a)` and `(a | b, c)` are taken).
import {
  token, rule, defineGrammar, many, opt, adjacent, seq, oneOf, noneOf, range, star, plus, altPattern, optPattern,
  followedBy, notFollowedBy, precededBy, notPrecededBy, end,
} from './src/api.ts';
import type { ElementRegion, MarkupFacts, TokenPattern } from './src/grammar/types.ts';

// ── Characters ──
// [3] S
const blank = oneOf(' ', '\t', '\r', '\n');
const S = plus(blank), sp = star(blank);
const digit = range('0', '9');
const letter = oneOf(range('a', 'z'), range('A', 'Z'));
// [2] Char, as what it is not: the controls, U+FFFE and U+FFFF (a lone surrogate is the decoder's to reject).
const notChar = [range('\0', '\x08'), '\x0b', '\x0c', range('\x0e', '\x1f'), '\ufffe', '\uffff'];
const char = noneOf(...notChar);
// [4] NameStartChar and [4a] NameChar, as what they are not (a class of one code unit reads both halves of an astral
// character: planes 15 and 16, private use, are taken too).
const notNameChar = [range('\0', ','), '/', range(';', '@'), range('[', '^'), '`', range('{', '\u00b6'), range('\u00b8', '\u00bf'),
  '\u00d7', '\u00f7', '\u037e', range('\u2000', '\u200b'), range('\u200e', '\u203e'), range('\u2041', '\u206f'), range('\u2190', '\u2bff'),
  range('\u2ff0', '\u3000'), range('\ue000', '\uf8ff'), range('\ufdd0', '\ufdef'), '\ufffe', '\uffff'];
const notNameStart = [range('-', '.'), digit, '\u00b7', range('\u0300', '\u036f'), range('\u203f', '\u2040')];
const nameChar = noneOf(...notNameChar), nameStart = noneOf(...notNameChar, ...notNameStart);
const name = seq(nameStart, star(nameChar)), nmtoken = plus(nameChar);

// [67] Reference: an entity's, or a character's by number
const reference = seq('&', altPattern(name, seq('#', altPattern(plus(digit), seq('x', plus(oneOf(digit, range('a', 'f'), range('A', 'F'))))))), ';');
// One of several words, each with what follows it (null: nothing), as a choice whose alternatives differ in their first character: the
// lexer reads one character to pick one, so no attempt it gives up has read past the declaration it is in.
function words(of: Record<string, TokenPattern | null>): TokenPattern {
  const firsts = [...new Set(Object.keys(of).filter((w) => w !== '').map((w) => w[0]!))];
  const next = altPattern(...firsts.map((c) => {
    const rest = Object.fromEntries(Object.entries(of).filter(([w]) => w[0] === c).map(([w, p]) => [w.slice(1), p]));
    return rest[''] === null ? c : seq(c, words(rest));
  }));
  return !('' in of) ? next : firsts.length === 0 ? of['']! : altPattern(next, of['']!);
}
const quoted = (body: (quote: string) => TokenPattern) => altPattern(...['"', "'"].map((q) => seq(q, body(q), q)));

// ── Tokens ──
const Name = token(name);
// [40] an attribute follows white space (`<a b="1"c="2">` is no tag)
const AttrName = token(seq(notPrecededBy(noneOf(' ', '\t', '\r', '\n')), name), { scope: 'entity.other.attribute-name' });
// [10] AttValue: over any number of lines, no `<`, and `&` only in a reference
const attValue = quoted((q) => star(altPattern(noneOf(q, '<', '&', ...notChar), reference)));
const AttrValue = token(attValue, { string: true });

// [14] CharData, [15] Comment (no `--` in it: `<!-- a -- b -->` is an error, and the comment ends at the first `-->`),
// [18]–[21] CDSect
const Text = token(plus(noneOf('<', '&', ...notChar)));
const comment = seq('<!--', star(altPattern(noneOf('-', ...notChar), seq('-', noneOf('-', ...notChar))), { greedy: false }), '-->');
const Comment = token(comment, { scope: 'comment.block' });
const CData = token(seq('<![CDATA[', star(char, { greedy: false }), ']]>'), { scope: 'string.unquoted.cdata', string: true });
// [16] PI: any target but `xml` in any case, then anything up to the first `?>`; [23] XMLDecl, whose parts have an order
const [X, M, L] = ['xX', 'mM', 'lL'].map((c) => oneOf(...c));
const target = seq(notFollowedBy(seq(X, M, L, notFollowedBy(nameChar))), name, followedBy(altPattern(blank, '?>', end())));
const pi = seq('<?', target, star(altPattern(noneOf('?', ...notChar), seq('?', notFollowedBy('>')))), '?>');
const PI = token(pi, { scope: 'meta.tag.preprocessor', declaration: { attributes: true } });
const eq = seq(sp, '=', sp);
const XMLDecl = token(seq('<?', 'xml', followedBy(altPattern(blank, end())), seq(S, 'version', eq, quoted(() => seq('1.', plus(digit))), sp,
  optPattern(precededBy(blank), 'encoding', eq, quoted(() => seq(letter, star(oneOf(letter, digit, '.', '_', '-')))), sp),
  optPattern(precededBy(blank), 'standalone', eq, quoted(() => altPattern('yes', 'no')), sp)), '?>'), { scope: 'meta.tag.preprocessor', declaration: { attributes: true } });

// ── The document type declaration ([28]–[29], [45]–[83]) ──
// One token: the lexer reads the internal subset whole, by the declarations' patterns; a declaration is a token of its own
// for the highlighter only (`declaration.subset`).
const systemLiteral = quoted((q) => star(noneOf(q, ...notChar)));
const pubidChar = [' ', '\r', '\n', letter, digit, ...'-()+,./:=?;!*#@$_%'];
const pubidLiteral = altPattern(seq('"', star(oneOf(...pubidChar, "'")), '"'), seq("'", star(oneOf(...pubidChar)), "'"));
const externalID = words({ SYSTEM: seq(S, systemLiteral), PUBLIC: seq(S, pubidLiteral, S, systemLiteral) });
const entityValue = quoted((q) => star(altPattern(noneOf(q, '%', '&', ...notChar), reference)));
const wholeName = seq(name, notFollowedBy(nameChar));
const group = (item: TokenPattern) => seq('(', sp, item, sp, star(seq('|', sp, item, sp)), ')');
const quantity = optPattern(oneOf('?', '*', '+'));
// [51] Mixed, or [47]–[50] children: after a `(`, a `|` or a `,` stands a name, or another `(`; a name is not the last
const particle = altPattern(seq(plus(seq('(', sp)), name, quantity, sp, followedBy(oneOf('|', ',', ')'))), seq(name, quantity, sp, followedBy(oneOf('|', ',', ')'))));
const contentSpec = altPattern(seq(altPattern('EMPTY', 'ANY'), sp), seq('(', sp, altPattern(
  seq('#PCDATA', sp, altPattern(seq(')', optPattern('*')), seq(plus(seq('|', sp, name, sp)), ')*')), sp),
  seq(particle, star(altPattern(seq(oneOf('|', ','), sp, particle), seq(')', quantity, sp, followedBy(oneOf('|', ',', ')', '>')))))))));
const elementDecl = seq(S, name, S, contentSpec);
const ATT_TYPES = ['CDATA', 'ID', 'IDREF', 'IDREFS', 'ENTITY', 'ENTITIES', 'NMTOKEN', 'NMTOKENS'];
const attType = altPattern(words({ ...Object.fromEntries(ATT_TYPES.map((w) => [w, followedBy(blank)])), NOTATION: seq(S, group(name)) }), group(nmtoken));
const defaultDecl = altPattern(words({ '#REQUIRED': null, '#IMPLIED': null, '#FIXED': seq(S, attValue) }), attValue);
const attlistDecl = seq(S, wholeName, star(altPattern(blank, seq(precededBy(blank), name, S, attType, S, defaultDecl))));
const entityDecl = seq(S, altPattern(
  seq(name, S, altPattern(seq(entityValue, sp), seq(externalID, sp, optPattern(precededBy(blank), 'NDATA', S, wholeName, sp)))),
  seq('%', S, name, S, altPattern(entityValue, externalID), sp)));
const notationDecl = seq(S, name, S, words({ SYSTEM: seq(S, systemLiteral, sp), PUBLIC: seq(S, pubidLiteral, sp, optPattern(precededBy(blank), systemLiteral, sp)) }));
const peReference = seq('%', name, ';');   // [69]
// the names of a declaration, and those of its words that are not names, for the highlighter
const drawn = (...words: string[]) => ({ names: 'variable.other', words, tokens: ['PEReference'] });
const PEReference = token(peReference, { scope: 'constant.character.entity.parameter' });
const ElementDecl = token(seq('<!', 'ELEMENT', elementDecl, '>'), { scope: 'meta.tag.sgml.element', declaration: drawn('EMPTY', 'ANY', '#PCDATA') });
const AttlistDecl = token(seq('<!', 'ATTLIST', attlistDecl, '>'), { scope: 'meta.tag.sgml.attlist', declaration: drawn(...ATT_TYPES, 'NOTATION', '#REQUIRED', '#IMPLIED', '#FIXED') });
const EntityDecl = token(seq('<!', 'ENTITY', entityDecl, '>'), { scope: 'meta.tag.sgml.entity', declaration: drawn('SYSTEM', 'PUBLIC', 'NDATA') });
const NotationDecl = token(seq('<!', 'NOTATION', notationDecl, '>'), { scope: 'meta.tag.sgml.notation', declaration: drawn('SYSTEM', 'PUBLIC') });
// (an instruction and a comment once more, as patterns a repeat can hold without backing up: every `?`, every `-` is read
// with what may follow it)
const notQ = noneOf('?', ...notChar), notDash = noneOf('-', ...notChar);
const piHeld = seq(target, star(notQ), plus('?'), star(seq(noneOf('?', '>', ...notChar), star(notQ), plus('?'))), '>');
const commentHeld = seq(star(notDash), '-', star(seq(plus(notDash), '-')), '->');
const subset = star(altPattern(blank, peReference, seq('<', words({ '?': piHeld, '!--': commentHeld,
  '!ELEMENT': seq(elementDecl, '>'), '!ATTLIST': seq(attlistDecl, '>'), '!ENTITY': seq(entityDecl, '>'), '!NOTATION': seq(notationDecl, '>') }))));
const Doctype = token(seq('<!', 'DOCTYPE', seq(S, wholeName, sp, optPattern(precededBy(blank), externalID, sp), optPattern('[', subset, ']', sp)), '>'),
  { scope: 'meta.tag.sgml.doctype', declaration: { names: 'variable.other', words: ['SYSTEM', 'PUBLIC'], subset: { open: '[', close: ']', tokens: ['Comment', 'PI', 'ElementDecl', 'AttlistDecl', 'EntityDecl', 'NotationDecl', 'PEReference'] } } });
const Reference = token(reference, { scope: 'constant.character.entity' });
// White space around the root element, where text may not stand ([27] Misc). Inside an element it is text by [14]; a run
// of nothing else is this token there too.
const Blank = token(seq(notPrecededBy(noneOf('>')), S, followedBy(altPattern('<', end()))));
// What the productions do not have, read as tokens no rule takes, so the file is rejected where it stands (and drawn).
const NoValue = token(plus(noneOf(blank, '"', "'", '<', '>')));
// (white space to the engine and in no XML production: `<a\u00a0/>` is no tag. U+1680 and U+FEFF are name characters.)
const NoBlank = token(oneOf('\x0b', '\x0c', '\u00a0', range('\u2000', '\u200a'), '\u2028', '\u2029', '\u202f', '\u205f', '\u3000'));
const BareAmpersand = token('&', { scope: 'invalid.illegal.bad-ampersand' });
const NoText = token(altPattern(']]>', oneOf('\x0b', '\x0c')), { scope: 'invalid.illegal.character-data' });

// ── Rules ──
const Value = rule(() => [['=', AttrValue]]);
const Attr = rule(() => [[AttrName, Value]]);
// [39] element
const Element = rule(() => [
  ['<', Name, many(Attr), '/', adjacent, '>'],
  ['<', Name, many(Attr), '>', many(Node), '<', '/', Name, '>'],
]);
const Node = rule(() => [Element, Comment, CData, PI, Reference, Blank, Text]);
const Misc = rule(() => [Comment, PI, Blank]);
// [1] document, [22] prolog
const Document = rule(() => [[opt(XMLDecl), many(Misc), opt(Doctype, many(Misc)), Element, many(Misc)]]);

const elements: ElementRegion = {
  entry: 'root', attributeQuotes: ['"', "'"], tagOpen: '<', tagClose: '>', closeMarker: '/', text: 'Text',
  tagName: 'Name',
  tagTokens: [{ token: 'AttrValue', after: '=' }, { token: 'NoValue', after: '=' }, 'AttrName', 'NoBlank'],
  textTokens: ['Comment', 'CData', 'XMLDecl', 'PI', 'Doctype', 'Reference', 'BareAmpersand', 'NoText', 'Blank'].map((token) => ({ token })),
};
// A reference in an attribute value is drawn as in text.
const markup: MarkupFacts = { valueTokens: ['Reference', 'BareAmpersand'] };

export default defineGrammar({
  name: 'xml', displayName: 'XML', scopeName: 'text.xml',
  tokens: { Name, AttrName, AttrValue, Text, Comment, CData, XMLDecl, PI, Doctype, ElementDecl, AttlistDecl, EntityDecl, NotationDecl, PEReference, NoValue, NoBlank, Reference, BareAmpersand, NoText, Blank },
  rules: { Value, Attr, Element, Node, Misc, Document },
  entry: Document, elements, markup,
  scopes: {
    'punctuation.definition.tag': ['<', '>', '/'],
    'keyword.other.doctype': ['DOCTYPE', 'SYSTEM', 'PUBLIC'],
    'keyword.other.declaration': ['ELEMENT', 'ATTLIST', 'ENTITY', 'NOTATION', 'NDATA'],
    'storage.type': ['EMPTY', 'ANY', '#PCDATA', 'CDATA', 'IDREFS', 'IDREF', 'ID', 'ENTITIES', 'NMTOKENS', 'NMTOKEN'],
    'storage.modifier': ['#REQUIRED', '#IMPLIED', '#FIXED'],
  },
  // VS Code packaging (`--vscode`): the extensions its own xml language claims.
  manifest: {
    extensions: [
      '.xml', '.xsd', '.ascx', '.atom', '.axml', '.axaml', '.bpmn', '.cpt', '.csl', '.csproj', '.csproj.user',
      '.dita', '.ditamap', '.dtd', '.ent', '.mod', '.dtml', '.fsproj', '.fxml', '.iml', '.isml', '.jmx', '.launch',
      '.menu', '.mxml', '.nuspec', '.opml', '.owl', '.proj', '.props', '.pt', '.publishsettings', '.pubxml',
      '.pubxml.user', '.rbxlx', '.rbxmx', '.rdf', '.rng', '.rss', '.shproj', '.slnx', '.storyboard', '.svg',
      '.targets', '.tld', '.tmx', '.vbproj', '.vbproj.user', '.vcxproj', '.vcxproj.filters', '.wixproj', '.wsdl',
      '.wxi', '.wxl', '.wxs', '.xaml', '.xbl', '.xib', '.xlf', '.xliff', '.xpdl', '.xul', '.xoml',
    ],
  },
});
