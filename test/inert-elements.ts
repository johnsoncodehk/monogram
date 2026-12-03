// inert-elements.ts: an element one of its attributes makes inert (`elements.inert`, Vue's `v-pre`), read by the
// interpreter (test/fixtures/vuetpl.ts, a template; test/fixtures/vuesfc.ts, a file of blocks).
//
// THE FAILURE IT CATCHES: a lexer that reads an inert element as the grammar's own: `{{ }}` inside it an
// interpolation, `:a="b"` a directive (before the attribute that makes it inert too), or the inert reading running
// past the element's own close tag (or stopping at a nested one's), past a void or a self-closed one.
//
// Each row is the interpreter's reading, and each was compared with @vue/compiler-dom 3.5.40's parse (element names,
// each attribute as plain or directive with its name and value, the children's kinds) when it was recorded; Vue takes
// the `v-pre` that makes an element inert out of its props, here it is the element's first plain attribute of that
// name. A reading: per element in document order `name[attributes]{children}`; an attribute is `a:` (plain) or `d:`
// (directive) + its name (+ `=` its value); a child is `e` element, `t` text, `i` interpolation, `c` comment.
// `reject`: a parse error (Vue reports one too: an element with no end tag, an end tag with no element).
//
// Run: node test/inert-elements.ts
import { createParser } from '../src/interpreter/interpreter.ts';
import type { Grammar } from '../src/grammar/types.ts';
import template from './fixtures/vuetpl.ts';
import sfc from './fixtures/vuesfc.ts';
import { INERT_TEMPLATE as TEMPLATE, INERT_SFC as SFC } from './inert-cases.ts';

type Cst = { rule?: string; tokenType?: string; offset: number; end: number; children?: Cst[] };
const parsers = new Map<Grammar, ReturnType<typeof createParser>>();
export function summary(grammar: Grammar, src: string): string {
  const p = parsers.get(grammar) ?? parsers.set(grammar, createParser(grammar)).get(grammar)!;
  let tree: Cst;
  try { tree = p.parse(src) as Cst; } catch { return 'reject'; }
  const tx = (n: Cst) => src.slice(n.offset, n.end), out: string[] = [];
  const unq = (v: string) => (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0] ? v.slice(1, -1) : v);
  const kids = (list: Cst[]) => {
    let k = '';
    for (const n of list) {
      const x = n.rule === 'Node' ? n.children![0] : n;
      if (x.rule === 'Element') k += 'e';
      else if (x.tokenType === 'Interpolation') k += 'i';
      else if (x.tokenType === 'Comment') k += 'c';
      else if ((x.tokenType === 'Text' || x.tokenType === 'RawText' || x.tokenType === 'BlockText') && tx(x).trim() && !k.endsWith('t')) k += 't';
    }
    return k;
  };
  const has = (n: Cst, rule: string): Cst | null => { if (n.rule === rule) return n; for (const c of n.children ?? []) { const r = has(c, rule); if (r) return r; } return null; };
  const el = (n: Cst) => {
    const ch = n.children!;
    const attrs = ch.filter((c) => c.rule === 'Attr').map((a) => {
      const plain = a.children![0].rule === 'PlainAttr', value = plain ? (a.children![0].children!.length > 1 ? a.children![0].children![1] : null) : has(a, 'Value');
      const text = tx(a), eq = value ? value.offset - a.offset : -1;
      return `${has(a, 'Directive') ? 'd' : 'a'}:${(eq < 0 ? text : text.slice(0, eq)).trim()}${eq < 0 ? '' : '=' + unq(text.slice(eq + 1).trim())}`;
    });
    out.push(`${tx(ch[1])}[${attrs.join(' ')}]{${kids(ch.filter((c) => c.rule === 'Node' || c.tokenType === 'RawText' || c.tokenType === 'BlockText'))}}`);
    for (const c of ch) if (c.rule === 'Node' && c.children![0].rule === 'Element') el(c.children![0]);
  };
  out.push(`{${kids(tree.children!)}}`);
  for (const c of tree.children!) if (c.rule === 'Element') el(c);
  return out.join(' ');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let failed = 0;
  for (const [grammar, rows, name] of [[template, TEMPLATE, 'template'], [sfc, SFC, 'blocks']] as const) {
    for (const [src, want] of rows) {
      const got = summary(grammar, src);
      if (got !== want) { failed++; console.log(`✗ ${name}: ${JSON.stringify(src)}\n    want ${want}\n    got  ${got}`); }
    }
  }
  console.log(failed ? `inert-elements: ${failed} row(s) differ` : `inert-elements: ${TEMPLATE.length + SFC.length} rows OK`);
  process.exit(failed ? 1 : 0);
}
