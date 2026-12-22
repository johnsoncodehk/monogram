// The TextMate grammar of xml.ts, and another one beside it, graded by the parser (test/parser-scopes.ts):
//   node test/xml-scopes.ts [--official <xml.tmLanguage.json>] [--list <n>] <file or directory>...
// Without files: test/xml-cases.ts's documents, the gate. The tree itself is expat's (test/xml-conformance.ts).
import grammar from '../xml.ts';
import type { CstLeaf, CstNode } from '../src/interpreter/interpreter.ts';
import { gradeScopes, type Role } from './parser-scopes.ts';
import { decodeXml } from './xml-oracle.ts';
import { XML_WELL_FORMED } from './xml-cases.ts';

const styled: [RegExp, string][] = [[/^comment/, 'comment'], [/^constant/, 'reference'], [/^punctuation\.definition\.tag/, 'bracket'], [/^entity\.name\.tag/, 'tag name'],
  [/^entity\.other\.attribute-name/, 'attribute name'], [/^string/, 'string'], [/^(keyword|storage|variable\.language\.entity)/, 'keyword'], [/^invalid/, 'invalid'], [/^variable/, 'name']];

// The roles: [from, to, role, the classes that are right].
function roles(root: CstNode, src: string): Role[] {
  const out: Role[] = [], add = (a: number, b: number, role: string, ...ok: string[]) => { out.push([a, b, role, ok]); };
  // a quoted value: its references are drawn in it
  const quoted = (a: number, b: number, role: string) => { add(a, b, role, 'string'); for (const m of src.slice(a, b).matchAll(/&[^;\s"']+;/g)) add(a + m.index, a + m.index + m[0].length, 'reference in a value', 'reference'); };
  const declaration = (a: number, b: number) => {
    const s = src.slice(a, b);
    for (const m of s.matchAll(/<!--[^]*?-->|<\?[^]*?\?>|"[^"]*"|'[^']*'|<!([A-Z]+)|(?<=\s|\()(?:#[A-Z]+|CDATA|EMPTY|ANY|NDATA|SYSTEM|PUBLIC|ID(?:REFS?)?|NMTOKENS?|ENTIT(?:Y|IES))(?=[\s>)*])|>/g)) {
      const x = a + m.index, y = x + m[0].length;
      if (m[0].startsWith('<!--')) add(x, y, 'comment in a DOCTYPE', 'comment'); else if (m[0].startsWith('<?')) add(x, x + 2, 'instruction in a DOCTYPE', 'bracket');
      else if (/^["']/.test(m[0])) add(x, y, 'string in a DOCTYPE', 'string', 'reference'); else if (m[1]) { add(x, x + 2, 'bracket in a DOCTYPE', 'bracket'); add(x + 2, y, 'keyword in a DOCTYPE', 'keyword', 'tag name'); }
      else if (m[0] === '>') add(x, y, 'bracket in a DOCTYPE', 'bracket'); else add(x, y, 'keyword in a DOCTYPE', 'keyword');
    }
  };
  const walk = (n: CstNode): void => {
    for (const k of n.children) {
      if ('children' in k) { walk(k); continue; }
      const { offset: a, end: b, tokenType: t } = k as CstLeaf, s = src.slice(a, b);
      if (t === 'Name') add(a, b, 'tag name', 'tag name'); else if (t === 'AttrName') add(a, b, 'attribute name', 'attribute name');
      else if (t === 'AttrValue') quoted(a, b, 'attribute value'); else if (t === 'Comment') add(a, b, 'comment', 'comment'); else if (t === 'CData') add(a, b, 'CDATA section', 'string');
      else if (t === 'Reference') add(a, b, 'reference', 'reference'); else if (t === 'Text' || t === 'Blank') add(a, b, 'text', 'plain');
      else if (t === 'Doctype') declaration(a, b);
      else if (t === 'PI' || t === 'XMLDecl') {
        const name = /^<\?[^\s?]+/.exec(s)![0].length;
        add(a, a + 2, 'instruction', 'bracket'); add(a + 2, a + name, 'instruction', 'tag name'); add(b - 2, b, 'instruction', 'bracket');
        if (t === 'XMLDecl') for (const m of s.slice(name).matchAll(/([a-z]+)\s*=\s*(["'][^"']*["'])/g)) { const x = a + name + m.index; add(x, x + m[1].length, 'instruction', 'attribute name'); const y = x + m[0].length; add(y - m[2].length, y, 'instruction', 'string'); }
      } else if (s === '=') add(a, b, '`=`', 'plain'); else add(a, b, 'bracket', 'bracket');
    }
  };
  walk(root);
  return out;
}

await gradeScopes({ name: 'xml', scopeName: 'text.xml', grammar, styled, roles, decode: decodeXml, rows: XML_WELL_FORMED.map(([s]) => s) });
