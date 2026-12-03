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

const TEMPLATE: [string, string][] = [
  ["<div v-pre>{{ a }}</div><p>{{ b }}</p>", "{ee} div[a:v-pre]{t} p[]{i}"],
  ["<div v-pre><div>{{ a }}</div>{{ b }}</div><p :x=\"y\">{{ c }}</p>", "{ee} div[a:v-pre]{et} div[]{t} p[d::x=y]{i}"],
  ["<div v-pre><div><div :a=\"b\"></div></div><i @c=\"d\"></i></div><b :e=\"f\"></b>", "{ee} div[a:v-pre]{ee} div[]{e} div[a::a=b]{} i[a:@c=d]{} b[d::e=f]{}"],
  ["<div :a=\"b\" @c=\"d\" v-pre #s v-if=\"x\">{{ a }}</div>", "{e} div[a::a=b a:@c=d a:v-pre a:#s a:v-if=x]{t}"],
  ["<div v-pre=\"x\" :a=\"b\">{{ a }}</div><i :a=\"b\"></i>", "{ee} div[a:v-pre=x a::a=b]{t} i[d::a=b]{}"],
  ["<div v-pre.mod :a=\"b\">{{ a }}</div><i :a=\"b\"></i>", "{ee} div[a:v-pre.mod a::a=b]{t} i[d::a=b]{}"],
  ["<div v-pre:arg :a=\"b\">{{ a }}</div><i :a=\"b\"></i>", "{ee} div[a:v-pre:arg a::a=b]{t} i[d::a=b]{}"],
  ["<div v-prefix :a=\"b\">{{ a }}</div>", "{e} div[d:v-prefix d::a=b]{i}"],
  ["<div data-v-pre :a=\"b\">{{ a }}</div>", "{e} div[a:data-v-pre d::a=b]{i}"],
  ["<div a=\"v-pre\" :a=\"b\">{{ a }}</div>", "{e} div[a:a=v-pre d::a=b]{i}"],
  ["<div a=v-pre :b=\"c\">{{ a }}</div>", "{e} div[a:a=v-pre d::b=c]{i}"],
  ["<div a = 'x>' v-pre :b=\"c\">{{ a }}</div><i :a=\"b\">{{ z }}</i>", "{ee} div[a:a=x> a:v-pre a::b=c]{t} i[d::a=b]{i}"],
  ["<br v-pre :a=\"b\"><i :a=\"b\">{{ z }}</i>", "{ee} br[a:v-pre a::a=b]{} i[d::a=b]{i}"],
  ["<img v-pre :src=\"raw\">{{ z }}<i :a=\"b\"></i>", "{eie} img[a:v-pre a::src=raw]{} i[d::a=b]{}"],
  ["<div v-pre :a=\"b\"/>{{ z }}<i :a=\"b\"></i>", "{eie} div[a:v-pre a::a=b]{} i[d::a=b]{}"],
  ["<div v-pre><br :a=\"b\"><img :c=\"d\"/><hr>{{ a }}</div><i :a=\"b\">{{ z }}</i>", "{ee} div[a:v-pre]{eeet} br[a::a=b]{} img[a::c=d]{} hr[]{} i[d::a=b]{i}"],
  ["<div v-pre><i :a=\"b\"/>{{ a }}</div><i :a=\"b\">{{ z }}</i>", "{ee} div[a:v-pre]{et} i[a::a=b]{} i[d::a=b]{i}"],
  ["<div\n  :a=\"b\"\n  v-pre\n  @c=\"d\"\n>{{ a }}</div>\n<i :a=\"b\">{{ z }}</i>", "{ee} div[a::a=b a:v-pre a:@c=d]{t} i[d::a=b]{i}"],
  ["<div v-pre><!-- c {{ x }} --><span :a=\"b\">t &amp; u</span></div>", "{e} div[a:v-pre]{ce} span[a::a=b]{t}"],
  ["<div v-pre><MyComp v-if=\"x\" :a=\"b\">{{ a }}</MyComp><template #s>{{ b }}</template></div><MyComp :a=\"b\"/>", "{ee} div[a:v-pre]{ee} MyComp[a:v-if=x a::a=b]{t} template[a:#s]{t} MyComp[d::a=b]{}"],
  ["<div v-pre><script>a < b {{ c }}</script><style>.a{}</style></div><i :a=\"b\">{{ z }}</i>", "{ee} div[a:v-pre]{ee} script[]{t} style[]{t} i[d::a=b]{i}"],
  ["<div v-pre><div v-pre>{{ a }}</div>{{ b }}</div>{{ c }}", "{ei} div[a:v-pre]{et} div[a:v-pre]{t}"],
  ["<p>{{ a }}<span v-pre>{{ b }}</span>{{ c }}</p>", "{e} p[]{iei} span[a:v-pre]{t}"],
  ["<div v-pre><a :href=x @click=y>t</a></div><a :href=x>t</a>", "{ee} div[a:v-pre]{e} a[a::href=x a:@click=y]{t} a[d::href=x]{t}"],
  ["<div v-pre :a.b:c=\"d\" [e]=\"f\" (g)=\"h\">{{ a }}</div>", "{e} div[a:v-pre a::a.b:c=d a:[e]=f a:(g)=h]{t}"],
  ["<div v-pre>{{ a }}", "reject"],
  ["<div v-pre><p>{{ a }}</div><i :a=\"b\">{{ z }}</i>", "reject"],
  ["<div v-pre>{{ a }}</div></div><i :a=\"b\">{{ z }}</i>", "reject"],
  ["<div v-Pre :a=\"b\">{{ a }}</div>", "{e} div[d:v-Pre d::a=b]{i}"],
  ["<template v-pre><div :a=\"b\">{{ a }}</div></template><i :a=\"b\">{{ z }}</i>", "{ee} template[a:v-pre]{e} div[a::a=b]{t} i[d::a=b]{i}"],
  ["<div v-pre\n>{{ a }}</div>", "{e} div[a:v-pre]{t}"],
  ["<div v-pre v-pre :a=\"b\">{{ a }}</div><i>{{ z }}</i>", "{ee} div[a:v-pre a:v-pre a::a=b]{t} i[]{i}"],
  ["<script v-pre>{{ a }}</script><i :a=\"b\">{{ z }}</i>", "{ee} script[a:v-pre]{t} i[d::a=b]{i}"],
  ["<div v-pre><textarea :a=\"b\">{{ a }}</textarea></div><i :a=\"b\">{{ z }}</i>", "{ee} div[a:v-pre]{e} textarea[a::a=b]{t} i[d::a=b]{i}"],
];
const SFC: [string, string][] = [
  ["<template><div v-pre :a=\"b\">{{ x }}<p @c>t</p></div><i :e=\"f\">{{ z }}</i></template><script>a<b</script>", "{ee} template[]{ee} div[a:v-pre a::a=b]{te} p[a:@c]{t} i[d::e=f]{i} script[]{t}"],
  ["<template v-pre><b :a=\"1\">{{ y }}</b></template><template><u :a=\"1\">{{ w }}</u></template>", "{ee} template[a:v-pre]{e} b[a::a=1]{t} template[]{e} u[d::a=1]{i}"],
  ["<template><div v-pre><template #s>{{ a }}</template></div><template #t>{{ b }}</template></template><style>{{ c }}</style>", "{ee} template[]{ee} div[a:v-pre]{e} template[a:#s]{t} template[d:#t]{i} style[]{t}"],
];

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
