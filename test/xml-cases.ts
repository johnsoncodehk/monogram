// XML documents and texts that are not XML, each with the production or constraint of the recommendation
// (https://www.w3.org/TR/xml/) that decides it. Read by test/xml-conformance.ts (which asks expat about each) and by
// test/portable-cases.ts (the interpreter, TypeScript, Go and Rust parsers).
const DTD = '<!DOCTYPE a [\n  <!-- > ] -->\n  <!ELEMENT a (#PCDATA | b)*>\n  <!ELEMENT b ((c, d?) | (e | f)+)>\n  <!ATTLIST a id ID #REQUIRED kind (x | y) "x" n NOTATION (g) #IMPLIED>\n'
  + '  <!ENTITY e "one > ]">\n  <!ENTITY % p SYSTEM "p.ent">\n  <!ENTITY pic PUBLIC "-//x" "x.gif" NDATA g>\n  <!NOTATION g SYSTEM "g">\n  <?pi ]> ?>\n]>\n';

export const XML_WELL_FORMED: [text: string, why: string][] = [
  ['<a/>', '[39]'], ['<a></a>', '[39]'], ['<a ></a >', '[40] [42]'], ['\n<a/>\n<!-- c -->\n<?p?>\n', '[27]'],
  ['<?xml version="1.0"?><a/>', '[23]'], ["<?xml version='1.1' encoding=\"UTF-8\" standalone = 'yes' ?>\n<a/>", '[23]–[26] [32] [80]'],
  ['<a b="1"\n\tc=\'2"\' d = "3"/>', '[41]'], ['<a\nb="1\n2 > 3"\nc="4"></a>', '[10] over lines'], ['<a b="&lt;&#38;&#x26;"/>', '[67]'],
  ['<svg:rect xlink:href="a"/>', '[5] a colon is a name character'], ['<a.b-c_d·1/>', '[4a]'], ['<é ñ="ü">日本</é>', '[4]'], ['<_/>', '[4]'],
  ['<a>x > y ] ]] > "z" \'</a>', '[14]'], ['<a>&amp;&#x1F600;</a>', '[66]'], ['<a><![CDATA[ <b> & ]] > ]]]]></a>', '[18]–[21]'],
  ['<a><!-- <b> & - > --></a>', '[15]'], ['<a><?php echo "x > ?></a>', '[16] up to the first ?>'], ['<a><?xml-stylesheet href="a"?></a>', '[17] a target that starts with xml'],
  ['<a> <b/> <b> </b>\n</a>', '[43] white space'], ['<a><b><c>x</c>y</b>z</a>', '[43]'], ['<!DOCTYPE a><a/>', '[28]'], ['<!DOCTYPE a SYSTEM "a.dtd"><a/>', '[75]'],
  ['<!DOCTYPE a PUBLIC "-//W3C//DTD" \'a.dtd\' [ ] ><a/>', '[75]'], [DTD + '<a id="i">&e;</a>', '[29]–[82]'],
];
// (an unclosed or mismatched tag of a file is the everyday error; the rest are one production each)
export const XML_NOT_WELL_FORMED: [text: string, why: string][] = [
  ['', '[1] an element'], ['x', '[1]'], ['<!-- c -->', '[1]'], ['<a>', '[39] no end tag'], ['<a><b></a>', '[39] no end tag'], ['<a></b>', 'WFC Element Type Match'], ['<a></A>', 'WFC Element Type Match: names are compared exactly'], ['<Foo></foo>', 'WFC Element Type Match'], ['<a.B></a.b>', 'WFC Element Type Match'], ['<a-b></A-b>', 'WFC Element Type Match'],
  ['</a>', '[39]'], ['<a/><b/>', '[1] one root'], ['<a\u00a0/>', '[3] no-break space'], ['<a b\u00a0="1"/>', '[3]'], ['<a></a\u3000>', '[3]'], ['<\u2003a/>', '[3]'], ['<a\f/>', '[3] form feed'], ['<a/>x', '[27]'], ['x<a/>', '[22]'], ['<a/>&amp;', '[27]'], ['<![CDATA[x]]><a/>', '[22]'],
  ['\n<?xml version="1.0"?><a/>', '[22] the declaration is first'], ['<?xml?><a/>', '[23]'], ['<?xml encoding="a"?><a/>', '[23]'], ['<?xml version="1.0" standalone="maybe"?><a/>', '[32]'],
  ['<a><?XML x?></a>', '[17]'], ['<a><? p?></a>', '[16]'], ['<a><?p</a>', '[16]'],
  ['< a/>', '[40]'], ['<a / >', '[44]'], ['</ a>', '[42]'], ['<1a/>', '[4]'], ['<-a/>', '[4]'], ['<a><b</a>', '[40]'], ['<a b/>', '[41]'], ['<a b=1/>', '[41]'], ['<a b="1/>', '[10]'],
  ['<a b="1"c="2"/>', '[40] white space'], ['<a b="<"/>', 'WFC No < in Attribute Values'], ['<a b="&"/>', '[10]'], ['<a></a b="1">', '[42]'],
  ['<a>&</a>', '[14]'], ['<a>&amp</a>', '[68]'], ['<a>&#x;</a>', '[66]'], ['<a>&#a;</a>', '[66]'], ['<a>x < y</a>', '[14]'], ['<a>]]></a>', '[14]'], ['<a>\f</a>', '[2]'], ['<a>\x01</a>', '[2]'],
  ['<a><!-- a -- b --></a>', '[15]'], ['<a><!-- a ---></a>', '[15]'], ['<a><!-- a</a>', '[15]'], ['<a><![CDATA[x</a>', '[18]'], ['<a><![cdata[x]]></a>', '[19]'],
  ['<a><!DOCTYPE a></a>', '[22]'], ['<a/><!DOCTYPE a>', '[22]'], ['<!DOCTYPE a><!DOCTYPE a><a/>', '[22]'], ['<!doctype a><a/>', '[28]'], ['<!DOCTYPE><a/>', '[28]'],
  ['<!DOCTYPE a [<!ELEMENT a>]><a/>', '[45]'], ['<!DOCTYPE a [<!ENTITY e>]><a/>', '[70]'], ['<!DOCTYPE a [<!ATTLIST a b CDATA>]><a/>', '[53]'], ['<!DOCTYPE a [x]><a/>', '[28b]'],
];

// [4] NameStartChar and [4a] NameChar beyond ASCII: the first and last characters of the productions' ranges, and the
// characters next to them, as [code point, begins a name, stands in one]. Not asked of expat: it follows the Fourth
// Edition's tables. (In a UTF-8 target these are the characters whose first byte alone does not decide the range.)
const EDGES: [number, boolean, boolean][] = [
  [0xb6, false, false], [0xb7, false, true], [0xb8, false, false], [0xbf, false, false], [0xc0, true, true], [0xd6, true, true], [0xd7, false, false], [0xd8, true, true],
  [0xf6, true, true], [0xf7, false, false], [0xf8, true, true], [0x2ff, true, true], [0x300, false, true], [0x36f, false, true], [0x370, true, true], [0x37d, true, true],
  [0x37e, false, false], [0x37f, true, true], [0x1fff, true, true], [0x2000, false, false], [0x200b, false, false], [0x200c, true, true], [0x200d, true, true], [0x200e, false, false],
  [0x203e, false, false], [0x203f, false, true], [0x2040, false, true], [0x2041, false, false], [0x206f, false, false], [0x2070, true, true], [0x218f, true, true], [0x2190, false, false],
  [0x2bff, false, false], [0x2c00, true, true], [0x2fef, true, true], [0x2ff0, false, false], [0x3000, false, false], [0x3001, true, true], [0xd7ff, true, true], [0xe000, false, false],
  [0xf8ff, false, false], [0xf900, true, true], [0xfdcf, true, true], [0xfdd0, false, false], [0xfdef, false, false], [0xfdf0, true, true], [0xfffd, true, true], [0x10000, true, true], [0x1f600, true, true],
];
const at = (cp: number, i: number): string => `U+${cp.toString(16).toUpperCase()} ${i ? 'in' : 'begins'} a name`;
const edgeRows = (ok: boolean): [text: string, why: string][] => EDGES.flatMap(([cp, ...can]) => can.flatMap((yes, i): [string, string][] => {
  const n = (i ? 'a' : '') + String.fromCodePoint(cp);
  return yes === ok ? [[`<${n} ${n}="&${n};"/>`, at(cp, i)]] : [];
}));
export const XML_NAMES: [text: string, why: string][] = edgeRows(true), XML_NOT_NAMES: [text: string, why: string][] = edgeRows(false);
