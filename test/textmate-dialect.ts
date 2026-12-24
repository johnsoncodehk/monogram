// textmate-dialect.ts — what the TextMate generator does for an element dialect that is not React.
//
// Two parts, both measured on grammars defined in the repository (no committed artifact):
//   1. DIALECT rows: scope assertions on test/fixtures/elementdialect.ts (`@if` / `@each`
//      directive keywords next to an `@name` annotation token, directive regions, a dynamic
//      tag, shorthand attributes, a `<style>` raw-text body with a CSS embed).
//      ATTRIBUTE rows: test/fixtures/attrdialect.ts, whose tags hold what JSX's do not (sigils, keywords, arguments,
//      code and element values), each drawn only because its rules say so.
//   2. AGNOSTIC rows: element syntax under rule names and conventions that are not JSX's
//      (no `JSX*` rules, a declared tag-name scope, no upper/lower-case convention, `"`-only
//      strings, no entities, no fragments; and a `[tag]…[/tag]` bracket syntax) must get its
//      vocabulary from the grammar, in the spirit of test/agnostic.ts.
//   3. PARSE rows: the interpreter (src/interpreter/interpreter.ts) parses the dialect source of part 1. The
//      fixture declares an element region with code children (docs/REGIONS.md), so these rows
//      gate the lexer's region frames on a grammar that is not JSX, beside the highlighter's.
//   4. REFUSAL rows: a markup grammar whose attributes are rules over several tokens
//      (test/fixtures/vuetpl.ts, no `markup.attributeNameToken`): TextMate draws them through the
//      rule lowering; Monarch and tree-sitter draw an attribute only as one token's pattern, so each
//      refuses the grammar by name instead of drawing its attributes as the tag name.
//   5. INJECTION rows: the injection grammars DERIVED from a template language's attribute and text
//      rules (test/fixtures/vuetpl.ts, src/editor/tm-rule-lowering.ts): scopes per piece of
//      each construct, line ends in a multi-line tag, each refusal of a shape it cannot render (in an
//      injection and in the markup grammar's own tags), and the refusal of the old `markup.inject`.
//
// Every row states the behaviour WANTED. A row the generator does not meet yet is marked
// `xfail` with its reason and the editor-queue item expected to flip it. The gate fails when a
// `pass` row fails (a regression) AND when an `xfail` row passes (flip its mark in the same
// commit, so the record says what changed).
//   node test/textmate-dialect.ts           run, print failures and the counts
//   node test/textmate-dialect.ts --all     print every row with the scopes it saw
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vsctm from 'vscode-textmate';
import onig from 'vscode-oniguruma';
import { token, rule, defineGrammar, seq, oneOf, range, star, plus, opt, many, alt, noneOf, adjacent, sameLine, type RuleRef, type TokenRef, type EmbedDecl } from '../src/api.ts';
import { generateInjections } from '../src/editor/tm-rule-lowering.ts';
import { generateTmLanguage } from '../src/editor/gen-textmate.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
import type { Grammar, MarkupFacts } from '../src/grammar/types.ts';
import dialect from './fixtures/elementdialect.ts';
import textDialect from './fixtures/textdialect.ts';
import attrDialect from './fixtures/attrdialect.ts';
import tagDialect from './fixtures/tagdialect.ts';
import vuetpl, * as V from './fixtures/vuetpl.ts';
import html from '../html.ts';
import { generateMonarch } from '../src/editor/gen-monarch.ts';
import { generateTreeSitter } from '../src/editor/gen-tree-sitter.ts';

const { INITIAL, Registry, parseRawGrammar } = vsctm;
const require = createRequire(import.meta.url);
const wasmBin = readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'));
await onig.loadWASM(wasmBin.buffer.slice(wasmBin.byteOffset, wasmBin.byteOffset + wasmBin.byteLength));

// An embedded grammar the dialect's `<style>` body should delegate to. A stub is enough: a
// row asks only whether the body lands under `source.css`.
// Its `rule-list-innards` (what html.ts's `style` value includes) has CSS's property value as VS Code's CSS writes it: a
// region that ends only at `;` and reads a quote as a CSS string, so a value whose last declaration has no `;` is open
// when the attribute's closing quote arrives.
const cssStub = { scopeName: 'source.css', patterns: [{ match: '[a-z-]+(?=\\s*:)', name: 'support.type.property-name.css' }],
  repository: { 'rule-list-innards': { patterns: [{ match: '[a-z-]+(?=\\s*:)', name: 'support.type.property-name.css' },
    { begin: ':', end: ';', contentName: 'meta.property-value.css', patterns: [{ include: '#property-values' }] }] },
  'property-values': { patterns: [{ begin: '"', end: '"', name: 'string.quoted.double.css' }, { begin: "'", end: "'", name: 'string.quoted.single.css' }] },
  'comment-block': { patterns: [] } } };
const jsStub = { scopeName: 'source.js', patterns: [{ match: '\\blet\\b', name: 'storage.type.js' }] };

// `wrap`: a grammar that includes this one, loaded in its place.
async function load(g: Grammar, wrap?: { scopeName: string }) {
  const tm = generateTmLanguage(g);
  const reg = new Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new onig.OnigScanner(p), createOnigString: (s: string) => new onig.OnigString(s) }),
    loadGrammar: async (sc: string) => sc === tm.scopeName ? parseRawGrammar(JSON.stringify(tm), 'g.json')
      : sc === 'source.css' ? parseRawGrammar(JSON.stringify(cssStub), 'css.json')
      : sc === 'source.js' ? parseRawGrammar(JSON.stringify(jsStub), 'js.json')
      : sc === wrap?.scopeName ? parseRawGrammar(JSON.stringify(wrap), 'w.json') : null,
  });
  const grammar = await reg.loadGrammar(wrap?.scopeName ?? tm.scopeName);
  if (!grammar) throw new Error(`failed to load ${tm.scopeName}`);
  return { tm, grammar };
}

/** The scope stack (root excluded) of the token covering the `nth` occurrence of `at` in `src`. */
function scopesAt(grammar: vsctm.IGrammar, src: string, at: string, nth = 0): string[] {
  let from = -1;
  for (let i = 0; i <= nth; i++) { from = src.indexOf(at, from + 1); if (from < 0) throw new Error(`'${at}' #${nth} not in source`); }
  let st = INITIAL, base = 0;
  for (const line of src.split('\n')) {
    const r = grammar.tokenizeLine(line, st); st = r.ruleStack;
    if (from < base + line.length + 1) {
      const col = from - base;
      const t = r.tokens.find(t => t.startIndex <= col && col < t.endIndex)!;
      return t.scopes.slice(1);
    }
    base += line.length + 1;
  }
  throw new Error('unreachable');
}

interface Row { section: string; id: string; status: 'pass' | 'xfail'; why?: string; check: () => { ok: boolean; saw: string } }
const rows: Row[] = [];
let section = '';
const scopeRow = (id: string, status: Row['status'], why: string | undefined, g: vsctm.IGrammar, src: string, at: string, nth: number, want: (s: string[]) => boolean) =>
  rows.push({ section, id, status, why, check: () => { const s = scopesAt(g, src, at, nth); return { ok: want(s), saw: s.join(' ') }; } });
const inner = (s: string[]) => s[s.length - 1] ?? '';
const has = (prefix: string) => (s: string[]) => s.some(x => x === prefix || x.startsWith(prefix + '.'));

// ── 1. the dialect ──
const dialectSrc = [
  '@route @iffy',
  'component Card(item, show) {',
  '  @if (show) { <b/> } @else { "n" }',
  '  @each (y of item.list) { "z" }',
  '  <my-card on:click={item.open} title="x" {item}>',
  '    @if (show) {',
  '      <span>{item.name}</span>',
  '    } @else {',
  '      "none"',
  '    }',
  '    @each (x of item.list) { <li {x}>{x}</li> } @empty { "empty" }',
  '    <{item.tag} id="d">"dyn"</{item.tag}>',
  '    <style>.a { color: red; }</style>',
  '  </my-card>',
  '}',
].join('\n');
{
  section = 'dialect';
  const { grammar: g } = await load(dialect);
  const src = dialectSrc;
  scopeRow('annotation `@route` is an annotation', 'pass', undefined, g, src, 'route', 0, s => inner(s).startsWith('entity.name.function.decorator'));
  scopeRow('annotation `@iffy` is not the keyword `@if` (the keyword ends at a word boundary)', 'pass', undefined, g, src, 'fy', 0, s => inner(s).startsWith('entity.name.function.decorator'));
  scopeRow('`@if` at statement start is a keyword', 'pass', undefined, g, src, '@if', 1, s => inner(s).startsWith('keyword.control.conditional'));
  scopeRow('`@else` after `} ` is a keyword', 'pass', undefined, g, src, '@else', 0, s => inner(s).startsWith('keyword.control.conditional'));
  scopeRow('`@each` is a keyword', 'pass', undefined, g, src, '@each', 0, s => inner(s).startsWith('keyword.control.loop'));
  scopeRow('`of` inside a directive head is a keyword', 'pass', undefined, g, src, 'of item', 0, s => inner(s).startsWith('keyword.control.loop'));
  scopeRow('custom-element tag name `my-card`', 'pass', undefined, g, src, 'my-card', 0, s => inner(s).startsWith('entity.name.tag'));
  scopeRow('namespaced attribute name `on:click`', 'pass', undefined, g, src, 'click', 0, s => inner(s).startsWith('entity.other.attribute-name'));
  scopeRow('shorthand attribute `{item}` is an embedded expression', 'pass', undefined, g, src, '{item}', 0, has('meta.embedded.expression'));
  scopeRow('`@if` inside element children is a keyword', 'pass', undefined, g, src, '@if', 2, s => inner(s).startsWith('keyword.control.conditional'));
  scopeRow('`@empty` inside element children is a keyword', 'pass', undefined, g, src, '@empty', 0, s => inner(s).startsWith('keyword.control.loop'));
  scopeRow('`of` inside element children is a keyword', 'pass', undefined, g, src, 'of item', 1, s => inner(s).startsWith('keyword.control.loop'));
  // the `{` after `@if (show)` on the line after `<my-card …>` (occurrence 6: 0-3 are before the
  // element, 4 and 5 are its attribute holes)
  scopeRow('a directive region `{` in children is not an expression container', 'pass', undefined, g, src, '{', 6, s => !has('meta.embedded.expression')(s));
  scopeRow('control: an attribute hole `{` is an expression container', 'pass', undefined, g, src, '{', 4, has('meta.embedded.expression'));
  scopeRow('an element inside a directive region keeps tag scopes', 'pass', undefined, g, src, 'span', 0, s => inner(s).startsWith('entity.name.tag'));
  scopeRow('dynamic tag `<{…}` opens a tag', 'pass', undefined, g, src, '<{item.tag}', 0, s => inner(s).startsWith('punctuation.definition.tag.begin'));
  scopeRow('attribute of a dynamic tag is an attribute name', 'pass', undefined, g, src, 'id=', 0, s => inner(s).startsWith('entity.other.attribute-name'));
  scopeRow('dynamic close tag `</{…}>` closes a tag', 'pass', undefined, g, src, '</{item.tag}', 0, s => inner(s).startsWith('punctuation.definition.tag.begin'));
  scopeRow('`<style>` body is embedded CSS', 'pass', undefined, g, src, 'color', 0, has('source.css'));
  scopeRow('the `</style>` close tag is a tag, outside the embed', 'pass', undefined, g, src, 'style', 1, s => inner(s).startsWith('entity.name.tag') && !has('source.css')(s));
  scopeRow('after the raw element the children are code again', 'pass', undefined, g, src, 'my-card', 1, s => inner(s).startsWith('entity.name.tag') && !has('source.css')(s));
}

// ── 1b. the TEXT dialect (test/fixtures/textdialect.ts): text children, tag start, text tokens,
//        directives, raw `<script>` (any case) and `<style>` unless its body starts with `{` ──
// Each row is read from the fixture grammar's own rules and region declaration.
const textSrc = [
  'component Page(items) {',
  '  const z = a <b;',
  '  <main class="m">Hello & 1 < 2 {items.length} /* note */ a//b // tail',
  '    @if (items.length) { <b>yes</b> } @else { none }',
  '    @for (x of items) { <li>{x}</li> } @empty { empty }',
  '    say @iffy (q) and @if q (r) {zz}',
  '    <style>{css}</style>',
  '    <style>.a { color: red; }</style>',
  '    <SCRIPT>let a = 1;</SCRIPT>',
  '    <{tag} id="d">dyn</{tag}>',
  '  </main>',
  '}',
].join('\n');
{
  section = 'textdialect';
  const { grammar: g } = await load(textDialect);
  const src = textSrc;
  const noTag = (s: string[]) => !s.some(x => x.startsWith('entity.name.tag') || x.startsWith('punctuation.definition.tag'));
  scopeRow('a `<` after a value in code is a comparison, not a tag', 'pass', undefined, g, src, 'b;', 0, noTag);
  scopeRow('tag name `main`', 'pass', undefined, g, src, 'main', 0, s => inner(s).startsWith('entity.name.tag'));
  scopeRow('attribute name `class`', 'pass', undefined, g, src, 'class', 0, s => inner(s).startsWith('entity.other.attribute-name'));
  scopeRow('attribute string `"m"` is a string', 'pass', undefined, g, src, 'm"', 0, has('string.quoted'));
  scopeRow('children text `Hello` is text, not code', 'pass', undefined, g, src, 'Hello', 0, s => !s.some(x => x.startsWith('variable')));
  scopeRow('`&` in text is no operator', 'pass', undefined, g, src, '&', 0, s => !s.some(x => x.startsWith('keyword')));
  scopeRow('`<` before a blank in text is text, not a tag (tagStart)', 'pass', undefined, g, src, '< 2', 0, noTag);
  scopeRow('a hole in text is an embedded expression', 'pass', undefined, g, src, 'length}', 0, has('meta.embedded.expression'));
  scopeRow('`/* note */` in text is a block comment (textTokens)', 'pass', undefined, g, src, 'note', 0, has('comment.block'));
  scopeRow('`a//b` in text is text (`//` only after a blank)', 'pass', undefined, g, src, '//b', 0, s => !has('comment')(s));
  scopeRow('`// tail` after a blank is a line comment (textTokens, `after`)', 'pass', undefined, g, src, 'tail', 0, has('comment.line'));
  scopeRow('`@if` in children is a directive keyword', 'pass', undefined, g, src, '@if', 0, s => inner(s).startsWith('keyword.control'));
  scopeRow('the `@if` head is code: `items` is a variable', 'pass', undefined, g, src, 'items.length)', 0, s => s.some(x => x.startsWith('variable')));
  scopeRow('`@else` continuation is a keyword', 'pass', undefined, g, src, '@else', 0, s => inner(s).startsWith('keyword.control'));
  scopeRow('an `@else` body is children: `none` is text', 'pass', undefined, g, src, 'none', 0, s => !s.some(x => x.startsWith('variable')));
  scopeRow('an element in a directive body keeps tag scopes', 'pass', undefined, g, src, 'b>yes', 0, s => inner(s).startsWith('entity.name.tag'));
  scopeRow('`of` in an `@for` head is a keyword', 'pass', undefined, g, src, 'of items', 0, s => inner(s).startsWith('keyword.control'));
  scopeRow('`@iffy (` is text: the opener ends at a word boundary', 'pass', undefined, g, src, '@iffy', 0, s => !s.some(x => x.startsWith('keyword')));
  scopeRow('`@if q` is text: `@if` needs its `(`', 'pass', undefined, g, src, '@if q', 0, s => !s.some(x => x.startsWith('keyword')));
  scopeRow('a hole after a plain `( … )` in text is a hole, not a directive body', 'pass', undefined, g, src, 'zz', 0, has('meta.embedded.expression'));
  scopeRow('`@empty` continuation is a keyword', 'pass', undefined, g, src, '@empty', 0, s => inner(s).startsWith('keyword.control'));
  scopeRow('`<style>{css}`: the body starts with `{`, so it is a hole (unlessBodyStarts)', 'pass', undefined, g, src, 'css}', 0, s => has('meta.embedded.expression')(s) && !has('source.css')(s));
  scopeRow('`<style>.a {…}` body is embedded CSS', 'pass', undefined, g, src, 'color', 0, has('source.css'));
  scopeRow('`<SCRIPT>` (any case) body is embedded JS', 'pass', undefined, g, src, 'let', 0, has('source.js'));
  scopeRow('the `</SCRIPT>` close tag is a tag', 'pass', undefined, g, src, 'SCRIPT', 1, s => inner(s).startsWith('entity.name.tag') && !has('source.js')(s));
  scopeRow('dynamic tag `<{tag}` opens a tag', 'pass', undefined, g, src, '<{tag}', 0, s => inner(s).startsWith('punctuation.definition.tag.begin'));
  scopeRow('dynamic close tag `</{tag}>` closes a tag', 'pass', undefined, g, src, '</{tag}', 0, s => inner(s).startsWith('punctuation.definition.tag.begin'));
  scopeRow('`</main>` closes the element', 'pass', undefined, g, src, 'main', 1, s => inner(s).startsWith('entity.name.tag'));
  rows.push({ section, id: 'the text dialect source parses', status: 'pass', check: () => { try { createParser(textDialect).parse(textSrc); return { ok: true, saw: 'parsed' }; } catch (e) { return { ok: false, saw: (e as Error).message.slice(0, 100) }; } } });
}

// ── 1c. the ATTRIBUTE dialect (test/fixtures/attrdialect.ts): what a tag holds beyond `name="…"` and a hole ──
const attrSrc = [
  'const z = <a on|click={go} @key.up="u" #ref $slot data-id=12 b:=p.q c=[m, "s", 3] {h}>t</a>;',
  '<b (n(1), k) @on(f(g), "x") bind:value={v} binder="w" x as T ...rest last>t</b>;',
  '<c icon=<i j="v"/> body=<p>q</p> after="e" d={f({r: 1})} e>t {w({s: 2})} u</c>;',
  '<d e=',
  '  y o=',
  '  <l m="1">n</l> k/* c */="e" {q}@end>t</d>;',
  'const later = 1;',
].join('\n');
{
  section = 'attributes';
  const { grammar: g } = await load(attrDialect);
  const name = has('entity.other.attribute-name'), tag = (s: string[]) => inner(s).startsWith('entity.name.tag'), code = (s: string[]) => inner(s).startsWith('variable') || inner(s).startsWith('entity.name.function') || inner(s).startsWith('entity.other.property') || inner(s).startsWith('meta.object-literal.key');
  const row = (id: string, at: string, nth: number, want: (s: string[]) => boolean) => scopeRow(id, 'pass', undefined, g, attrSrc, at, nth, want);
  rows.push({ section, id: 'the attribute dialect source parses', status: 'pass', check: () => { try { createParser(attrDialect).parse(attrSrc); return { ok: true, saw: 'parsed' }; } catch (e) { return { ok: false, saw: (e as Error).message.slice(0, 100) }; } } });
  row('a joiner of the rules (`on|click`) is in the name', '|click', 0, name);
  row('a sigil is in the name: `@` of `@key.up`', '@key', 0, name);
  row('a sigil is in the name: `#` of `#ref`', '#ref', 0, name);
  row('a name after a sigil with its own joiner: `up` of `@key.up`', 'up=', 0, name);
  row('a name that is one token takes its declared scope: `$slot`', '$slot', 0, s => inner(s).startsWith('support.variable.slot'));
  row('a second assign: the name before `:=` is a name', 'b:=', 0, name);
  row('a second assign: `:=` is one operator', ':=', 0, s => inner(s).startsWith('keyword.operator'));
  row('a number value', '12', 0, s => inner(s).startsWith('constant.numeric'));
  row('an identifier value is code, not a name: `p` of `b:=p.q`', 'p.q', 0, code);
  row('... to its end: `q` of `b:=p.q`', 'q c', 0, code);
  row('a list value is code', 'm, ', 0, code);
  row('a list value: its number', '3]', 0, s => inner(s).startsWith('constant.numeric'));
  row('arguments between the tag name and the attributes are code', 'k) @', 0, code);
  row('an attribute with arguments: its name', 'on(f', 0, name);
  row('an attribute with arguments: they are code', 'g), "x"', 0, code);
  row('a keyword of the attribute rule: `bind` before its `:`', 'bind:', 0, s => inner(s).startsWith('keyword.control.bind'));
  row('the name after the keyword', 'value=', 0, name);
  row('a name that begins with the keyword is a name: `binder`', 'binder', 0, name);
  row('a keyword after a name: `as`', 'as T', 0, s => inner(s).startsWith('keyword.operator.as'));
  row('the identifier after `as` is no attribute name', 'T ...', 0, code);
  row('a spread without braces: `...`', '...rest', 0, s => inner(s).startsWith('keyword.operator.spread'));
  row('a spread without braces: `rest` is no attribute name', 'rest', 0, code);
  row('an element as a value: its tag name', 'i j', 0, tag);
  row('an element as a value: its own attribute', 'j="v"', 0, name);
  row('an element with children as a value: its text is text', 'q</p>', 0, s => !code(s) && !name(s) && inner(s) !== '');
  row('the attribute after an element value', 'after=', 0, name);
  row('braces inside a hole of a tag do not end it: the attribute after', 'e>t {w', 0, name);
  row('braces inside a hole of the children do not end it: the text after', 'u</c>', 0, s => !code(s) && !name(s) && !has('meta.embedded.expression')(s));
  row('an identifier value on the line after its assign', 'y o', 0, code);
  row('an element value on the line after its assign', 'l m', 0, tag);
  row('a name touched by a comment', 'k/*', 0, name);
  row('a sigil name touching the hole before it', 'end>t', 0, name);
  row('the code after the elements is code', 'const later', 0, s => inner(s).startsWith('storage.type'));
  // a close tag: attributes, a comment, each part on a line of its own
  const closeSrc = 'const z = <a>t</\na /* n */ @on(f)\n  b={v}\n>;\nconst later = <{f({r: 1})} k="v">t</{f({s: 2})}>;\nconst last = 1;', closeRow = (id: string, at: string, nth: number, want: (s: string[]) => boolean) => scopeRow(id, 'pass', undefined, g, closeSrc, at, nth, want);
  closeRow('a close tag over lines: its name', 'a /*', 0, tag);
  closeRow('a close tag: a comment', 'n */', 0, has('comment.block'));
  closeRow('a close tag: an attribute with a sigil', '@on', 0, name);
  closeRow('a close tag: an attribute on the next line', 'b={', 0, name);
  closeRow('a close tag: the hole of its attribute', 'v}', 0, code);
  closeRow('a close tag over lines: its end', '>;', 0, has('punctuation.definition.tag.end'));
  closeRow('the code after a close tag over lines', 'const later', 0, s => inner(s).startsWith('storage.type'));
  closeRow('a dynamic tag with braces in its hole: the attribute after it', 'k=', 0, name);
  closeRow('a dynamic close tag with braces in its hole: they are code', 's: 2', 0, code);
  closeRow('the code after a dynamic close tag', 'const last', 0, s => inner(s).startsWith('storage.type'));
  rows.push({ section, id: 'the close-tag source parses', status: 'pass', check: () => { try { createParser(attrDialect).parse(closeSrc); return { ok: true, saw: 'parsed' }; } catch (e) { return { ok: false, saw: (e as Error).message.slice(0, 100) }; } } });
}

// ── 1d. the TAG-NAME dialect (test/fixtures/tagdialect.ts): names that are no plain identifier ──
{
  section = 'tag names';
  const src = [
    'const a = <@then x="1">t</@then>;',
    'const b = <:head.row y>u<slot z/><slotted/>v</:head.row>;',
    'const c = <$ref {p}>w</$ref>;',
    'const d = <my-tag/* n */ q="2">r<',
    '  @last k/></my-tag/* m */>;',
    'const e = f;',
  ].join('\n');
  const { grammar: g } = await load(tagDialect);
  const row = (id: string, at: string, nth: number, want: (s: string[]) => boolean) => scopeRow(id, 'pass', undefined, g, src, at, nth, want);
  const starts = (x: string) => (s: string[]) => inner(s).startsWith(x), tag = starts('entity.name.tag'), name = starts('entity.other.attribute-name'), text = (s: string[]) => !/^(variable|entity|keyword)/.test(inner(s));
  rows.push({ section, id: 'the tag-name dialect source parses', status: 'pass', check: () => { try { createParser(tagDialect).parse(src); return { ok: true, saw: 'parsed' }; } catch (e) { return { ok: false, saw: (e as Error).message.slice(0, 100) }; } } });
  row('a sigil takes the scope the rules give it: `@` of `<@then>`', '@then', 0, starts('punctuation.definition.tag.section'));
  row('the name after a sigil', 'then', 0, tag);
  row('... its attribute', 'x=', 0, name);
  row('... its children are text', 't</', 0, text);
  row('... the close tag: the sigil', '@then', 1, starts('punctuation.definition.tag.section'));
  row('... the close tag: the name', 'then', 1, tag);
  row('a sigil with no scope of its own is in the name: `:`', ':head', 0, tag);
  row('a joined name after a sigil: its last part', 'row', 0, tag);
  row('a word of the rules that is a tag name', 'slot', 0, starts('keyword.other.slot'));
  row('a name that begins with that word is a name', 'slotted', 0, tag);
  row('a name that is one token', '$ref', 0, starts('support.class.ref'));
  row('... in the close tag', '$ref', 1, starts('support.class.ref'));
  row('... its hole is code', 'p}', 0, starts('variable'));
  row('a comment right after the name: the name', 'my-tag', 0, tag);
  row('... the comment', ' n ', 0, s => s.some(x => x.startsWith('comment.block')));
  row('... the attribute after it', 'q=', 0, name);
  row('a sigil on the line after its `<`: the name', 'last', 0, tag);
  row('... its attribute', 'k/>', 0, name);
  row('a comment after the name of a close tag', ' m ', 0, s => s.some(x => x.startsWith('comment.block')));
  row('the code after the elements is code', 'const e', 0, starts('storage.type'));
}

// ── 2. agnostic element syntax ──
{
  section = 'agnostic';
  // Angle-bracket elements, but the rules are named Markup / Widget / Label / Prop, every tag
  // name is declared `entity.name.tag` (no upper / lower-case convention), strings are `"`
  // only, there are no character entities and no fragments, and attribute names are dotted.
  const Name = token(seq(oneOf(range('a', 'z'), range('A', 'Z')), star(oneOf(range('a', 'z'), range('A', 'Z'), range('0', '9')))), { identifier: true });
  const Quoted = token(seq('"', star(noneOf('"')), '"'), { string: true, scope: 'string.quoted.double' });
  const EndOpen = token(seq('<', '/'));
  const EmptyEnd = token(seq('/', '>'));
  const Label = rule(() => [[Name]]);
  const Prop = rule(() => [[Name, many('.', Name), '=', Quoted]]);
  const Widget = rule(($) => [
    ['<', Label, many(Prop), EmptyEnd],
    ['<', Label, many(Prop), '>', many(alt($, Quoted)), EndOpen, Label, '>'],
  ]);
  const Markup = rule(() => [many(Widget)]);
  const angle = defineGrammar({
    name: 'anglemarkup', scopeName: 'source.anglemarkup',
    tokens: { Name, Quoted, EndOpen, EmptyEnd },
    contextualScopes: [{ token: Name, within: Label, scope: 'entity.name.tag' }],
    // the element region, declared (a grammar that declares none gets no element layer); the
    // hole is declared because a region has one, and no rule uses it
    elements: { tagOpen: '<', tagClose: '>', closeMarker: '/', closeTag: 'EndOpen', selfClose: 'EmptyEnd', hole: { open: '{', close: '}' } },
    rules: { Label, Prop, Widget, Markup },
  });
  const { tm, grammar: g } = await load(angle);
  const src = '<Panel/>\n<row data.key="k">"text"</row>';
  scopeRow('capitalised tag `Panel` takes the declared `entity.name.tag`, not React\'s component scope', 'pass', undefined, g, src, 'Panel', 0, s => inner(s).startsWith('entity.name.tag'));
  scopeRow('lowercase tag `row` is `entity.name.tag` (from the declaration)', 'pass', undefined, g, src, 'row', 0, s => inner(s).startsWith('entity.name.tag'));
  for (const part of ['data', '.', 'key'])
    scopeRow(`dotted attribute name \`data.key\`: \`${part}\` is part of the attribute name`, 'pass', undefined, g, src, part === '.' ? '.key' : part, 0, s => has('entity.other.attribute-name')(s));
  scopeRow('element children are not scoped `meta.jsx.*` in a grammar with no JSX rule', 'pass', undefined, g, src, '"text"', 0, s => !s.some(x => x.includes('.jsx.')));
  const repoRow = (id: string, test: (keys: string[], json: string) => boolean) =>
    rows.push({ section, id, status: 'pass', check: () => { const keys = Object.keys(tm.repository); const json = JSON.stringify(tm); return { ok: test(keys, json), saw: keys.filter(k => k.includes('jsx')).join(' ') || '(none)' }; } });
  repoRow('repository keys carry the region\'s name, the grammar\'s (no `jsx-*` keys)', keys => !keys.some(k => k.startsWith('jsx')));
  repoRow('no single-quoted attribute string: the grammar\'s only string token is `"…"`', keys => !keys.some(k => /single-quoted/.test(k)));
  repoRow('no character-entity pattern: the grammar declares no entities', keys => !keys.some(k => /entity/.test(k)));
  repoRow('no fragment `<>` pattern: no rule has `<` directly followed by `>`', keys => !keys.some(k => /fragment/.test(k)));

  // The same element structure with `[tag …]…[/tag]` brackets: the tag-name scope is declared,
  // so it must reach the tag name whatever the delimiters.
  const BName = token(seq(oneOf(range('a', 'z'), range('A', 'Z')), star(oneOf(range('a', 'z'), range('A', 'Z')))), { identifier: true });
  const BQuoted = token(seq('"', star(noneOf('"')), '"'), { string: true, scope: 'string.quoted.double' });
  const BClose = token(seq('[', '/'));
  const BSolo = token(seq('/', ']'));
  const BTag = rule(() => [[BName]]);
  const BElem = rule(($) => [['[', BTag, BSolo], ['[', BTag, ']', many(alt($, BQuoted)), BClose, BTag, ']']]);
  const BDoc = rule(() => [many(BElem)]);
  const bracket = defineGrammar({
    name: 'bracketmarkup', scopeName: 'source.bracketmarkup',
    tokens: { BName, BQuoted, BClose, BSolo },
    contextualScopes: [{ token: BName, within: BTag, scope: 'entity.name.tag' }],
    elements: { tagOpen: '[', tagClose: ']', closeMarker: '/', closeTag: 'BClose', selfClose: 'BSolo', hole: { open: '{', close: '}' } },
    rules: { BTag, BElem, BDoc },
  });
  const { grammar: bg } = await load(bracket);
  const bsrc = '[note]"hi"[/note]';
  scopeRow('`[note]`: the declared tag-name scope reaches a bracket-delimited tag', 'pass', undefined, bg, bsrc, 'note', 0, s => inner(s).startsWith('entity.name.tag'));
  scopeRow('`[/note]`: the declared tag-name scope reaches the close tag', 'pass', undefined, bg, bsrc, 'note', 1, s => inner(s).startsWith('entity.name.tag'));

  // Name joiners: what a joiner means comes from the grammar. A prefix joiner only when the
  // region declares it (`highlight.nameJoiners`), a member accessor only when it is one of the
  // grammar's `memberAccessTexts` (this toy has no regexContext), else it joins within one name.
  const JName = token(seq(oneOf(range('a', 'z'), range('A', 'Z')), star(oneOf(range('a', 'z'), range('A', 'Z')))), { identifier: true });
  const JClose = token(seq('<', '/'));
  const JSolo = token(seq('/', '>'));
  const JTag = rule(() => [[JName, many(alt('.', ':'), JName)]]);
  const JAttr = rule(() => [[JName, opt(':', JName)]]);
  const JElem = rule(() => [['<', JTag, many(JAttr), JSolo]]);
  const JDoc = rule(() => [many(JElem)]);
  const joinerGrammar = (nameJoiners?: { text: string; scope: string; prefix: string }[]) => defineGrammar({
    name: 'joinmarkup', scopeName: 'source.joinmarkup',
    tokens: { JName, JClose, JSolo },
    elements: { tagOpen: '<', tagClose: '>', closeMarker: '/', closeTag: 'JClose', selfClose: 'JSolo', hole: { open: '{', close: '}' }, ...nameJoiners ? { highlight: { nameJoiners } } : {} },
    rules: { JTag, JAttr, JElem, JDoc },
  });
  const jsrc = '<svg:rect xlink:href/>\n<a.b/>';
  const { grammar: jPlain } = await load(joinerGrammar());
  scopeRow('no `nameJoiners`: `svg` in `svg:rect` is part of the tag name, not a namespace', 'pass', undefined, jPlain, jsrc, 'svg', 0, s => inner(s).startsWith('entity.name.tag') && !inner(s).includes('namespace'));
  scopeRow('no `nameJoiners`: `xlink` in `xlink:href` is part of the attribute name', 'pass', undefined, jPlain, jsrc, 'xlink', 0, s => inner(s).startsWith('entity.other.attribute-name') && !inner(s).includes('namespace'));
  scopeRow('no `memberAccessTexts`: `a` in `a.b` is part of the tag name, not an object', 'pass', undefined, jPlain, jsrc, 'a.b', 0, s => inner(s).startsWith('entity.name.tag'));
  const { grammar: jNs } = await load(joinerGrammar([{ text: ':', scope: 'punctuation.separator.ns', prefix: 'ns' }]));
  scopeRow('declared `:` joiner: `svg` is the tag name\'s prefix (`entity.name.tag.ns`)', 'pass', undefined, jNs, jsrc, 'svg', 0, s => inner(s).startsWith('entity.name.tag.ns'));
  scopeRow('declared `:` joiner: the `:` takes the declared scope', 'pass', undefined, jNs, jsrc, ':rect', 0, s => inner(s).startsWith('punctuation.separator.ns'));
  scopeRow('declared `:` joiner: `xlink` is the attribute name\'s prefix', 'pass', undefined, jNs, jsrc, 'xlink', 0, s => inner(s).startsWith('entity.other.attribute-name.ns'));
  scopeRow('declared `:` joiner: `rect` is the tag name', 'pass', undefined, jNs, jsrc, 'rect', 0, s => inner(s).startsWith('entity.name.tag') && !inner(s).includes('.ns'));
  const throwsRow = (id: string, f: () => unknown, want: RegExp) => rows.push({ section, id, status: 'pass', check: () => { try { f(); return { ok: false, saw: 'did not throw' }; } catch (e) { const m = (e as Error).message; return { ok: want.test(m), saw: m }; } } });
  throwsRow('a declared joiner that joins no name is refused by name', () => generateTmLanguage(joinerGrammar([{ text: '-', scope: 'x', prefix: 'y' }])), /declares `-`, which joins no tag or attribute name/);
  throwsRow('two declared prefix joiners are refused', () => generateTmLanguage(joinerGrammar([{ text: ':', scope: 'x', prefix: 'y' }, { text: '.', scope: 'x', prefix: 'y' }])), /at most one prefix joiner/);
}

// ── 3. the interpreter parses the dialect (its element region: code children, derived entry) ──
{
  section = 'parse';
  const p = createParser(dialect);
  const parses = (s: string) => { try { p.parse(s); return { ok: true, saw: 'parsed' }; } catch (e) { return { ok: false, saw: (e as Error).message.slice(0, 100) }; } };
  const rejects = (s: string) => { const r = parses(s); return { ok: !r.ok, saw: r.saw }; };
  const types = (s: string) => p.tokenize(s).map((t: { type: string; text: string }) => `${t.type || "'"}${t.text}`);
  const tokenRow = (id: string, s: string, want: string) => rows.push({ section, id, status: 'pass', check: () => { const ts = types(s); return { ok: ts.includes(want), saw: ts.join(' ') }; } });
  rows.push({ section, id: 'the whole dialect source parses', status: 'pass', check: () => parses(dialectSrc) });
  // a raw-text element (`rawText`): its body is ONE token up to `</style`, the close tag lexed after
  tokenRow('`<style>` body is one raw token', dialectSrc, 'StyleBody.a { color: red; }');
  tokenRow('the raw body keeps `<`, `{` and quotes verbatim', 'component C() { <style k="v">a <b> {c} "d</style> }', 'StyleBodya <b> {c} "d');
  tokenRow('the close tag after a raw body is the close-tag token', 'component C() { <style>x</style> }', 'CloseOpen</');
  tokenRow('an empty raw body is no token: the close tag follows the open tag', 'component C() { <style></style> }', 'CloseOpen</');
  tokenRow('the raw body ends only at `</style` (exact case: `</STYLE>` is body)', 'component C() { <style>a</STYLE>b</style> }', 'StyleBodya</STYLE>b');
  tokenRow('a self-closing `<style/>` has no raw body', 'component C() { <style/> "x" }', 'Str"x"');
  rows.push({ section, id: 'an element after a raw-text element parses', status: 'pass', check: () => parses('component C() { <a><style>.x{}</style><b/></a> }') });
  rows.push({ section, id: 'must reject: a raw-text element with no close tag (the body runs to the end)', status: 'pass', check: () => rejects('component C() { <style>abc }') });
  tokenRow('`</` in children is the close-tag token', 'component C() { <a>"x"</a> }', 'CloseOpen</');
  tokenRow('`/>` in a tag is the self-close token', 'component C() { <a/> }', 'SelfClose/>');
  tokenRow('children are code: a string child is the string token', 'component C() { <a>"x"</a> }', 'Str"x"');
  // `<` begins only element arms (grammar-analysis.ts tagOpenOnlyOpensTags), so a `<` right after
  // a value opens an element too (an operand-position entry would not enter here)
  tokenRow('a `<` right after a value in code opens an element', 'component C() { "z" <b/> }', 'SelfClose/>');
  rows.push({ section, id: 'a `<` right after a value in code opens an element (parses)', status: 'pass', check: () => parses('component C() { "z" <b/> }') });
  rows.push({ section, id: 'nested elements, directives and a dynamic tag in code children', status: 'pass', check: () => parses('component C() { <a k="v">@if (x) { <b>{n}</b> } @else { "e" } <{t} id="d">"s"</{t}></a> }') });
  rows.push({ section, id: 'must reject: `/>` outside an element', status: 'pass', check: () => rejects('component C() { "a" /> }') });
  rows.push({ section, id: 'must reject: `</a>` with no open element', status: 'pass', check: () => rejects('component C() { </a> }') });
  rows.push({ section, id: 'must reject: an element that is never closed', status: 'pass', check: () => rejects('component C() { <a>"x" }') });
  rows.push({ section, id: 'must reject: a code child the grammar does not have (an identifier)', status: 'pass', check: () => rejects('component C() { <a>x</a> }') });
}

// ── 4. a markup grammar whose attributes are several tokens: TextMate lowers them, Monarch / tree-sitter refuse ──
{
  section = 'refusal';
  const refuses = (who: string, render: () => unknown) => (): { ok: boolean; saw: string } => {
    try { render(); return { ok: false, saw: 'rendered without refusing' }; }
    catch (e) { const m = (e as Error).message; return { ok: m.startsWith(`${who}: grammar vuetpl `) && m.includes('markup.attributeNameToken'), saw: m }; }
  };
  // TextMate draws them through the rule lowering (src/editor/tm-rule-lowering.ts): `#attribute` holds the lowered arms.
  rows.push({ section, id: 'TextMate draws a markup grammar whose attributes are rules (vuetpl) from its attribute rules', status: 'pass', check: () => {
    const a = JSON.stringify(generateTmLanguage(vuetpl).repository.attribute);
    return { ok: a.includes('"begin":"(?:^|(?<=[') && a.includes('entity.other.attribute-name'), saw: a.slice(0, 200) };
  } });
  // (without its inert elements, which these two generators refuse by their own message: the next rows)
  const { inert: _inert, ...noInert } = vuetpl.elements!;
  const plain = { ...vuetpl, elements: noInert } as Grammar;
  rows.push({ section, id: 'Monarch refuses a markup grammar whose attributes are rules (vuetpl)', status: 'pass', check: refuses('monarch', () => generateMonarch(plain)) });
  rows.push({ section, id: 'tree-sitter refuses a markup grammar whose attributes are rules (vuetpl)', status: 'pass', check: refuses('tree-sitter', () => generateTreeSitter(plain, 'vuetpl')) });
  const refusesInert = (who: string, render: () => unknown) => (): { ok: boolean; saw: string } => {
    try { render(); return { ok: false, saw: 'rendered without refusing' }; }
    catch (e) { const m = (e as Error).message; return { ok: m.startsWith(`${who}: `) && m.includes('elements.inert'), saw: m }; }
  };
  rows.push({ section, id: 'Monarch refuses inert elements (vuetpl)', status: 'pass', check: refusesInert('monarch', () => generateMonarch(vuetpl)) });
  rows.push({ section, id: 'tree-sitter refuses inert elements (vuetpl)', status: 'pass', check: refusesInert('tree-sitter', () => generateTreeSitter(vuetpl, 'vuetpl')) });
}

// ── 5. injection grammars derived from attribute and text rules (src/editor/tm-rule-lowering.ts) ──
// test/fixtures/vuetpl.ts states a template language's directives and `{{ }}` as rules; its two
// injections are generated and run on a stub host whose start tags are `meta.tag.host` (what the
// injection's selector names). Each row writes out, per piece of the line, the innermost scope the
// injection gives it ('-' = the host's). The constructs are the ones the options-driven injection
// could not express (unquoted value, dynamic argument, `.prop`, a modifier chain, a same-name
// shorthand without a value) and the line-end behaviour of a multi-line tag.
{
  section = 'injection';
  const { files, repository } = generateInjections(vuetpl);
  const hostStub = { scopeName: 'text.host', patterns: [
    { begin: '(<)([a-zA-Z][\\w-]*)', end: '(/?>)', name: 'meta.tag.host', beginCaptures: { '1': { name: 'punctuation.definition.tag.host' } }, endCaptures: { '1': { name: 'punctuation.definition.tag.host' } } },
  ] };
  const stubs: Record<string, object> = {
    'text.host': hostStub,
    'text.html.vue': { scopeName: 'text.html.vue', patterns: [], repository },
    'source.ts': { scopeName: 'source.ts', patterns: [], repository: { expression: { patterns: [] } } },
    'source.css': { scopeName: 'source.css', patterns: [], repository: { 'rule-list-innards': { patterns: [] } } },
    ...Object.fromEntries(files.map(f => [f.scopeName, { ...f, injectionSelector: f.injectionSelector.replace(/text\.html\.derivative/g, 'text.host') }])),
  };
  const reg = new Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new onig.OnigScanner(p), createOnigString: (s: string) => new onig.OnigString(s) }),
    loadGrammar: async (sc: string) => stubs[sc] ? parseRawGrammar(JSON.stringify(stubs[sc]), `${sc}.json`) : null,
    getInjections: (sc: string) => sc === 'text.host' ? files.map(f => f.scopeName) : undefined,
  });
  const host = (await reg.loadGrammar('text.host'))!;
  const HOST = new Set(['text.host', 'meta.tag.host']);
  // Every line's pieces as `text→scope` (consecutive characters of one scope chain merged).
  const pieces = (src: string): string => {
    let st = INITIAL; const out: string[] = [];
    for (const line of src.split('\n')) {
      const r = host.tokenizeLine(line, st); st = r.ruleStack;
      for (const t of r.tokens) {
        const text = line.slice(t.startIndex, t.endIndex);
        if (!text.trim()) continue;
        const inner = t.scopes.filter(x => !HOST.has(x)).pop();
        out.push(`${text.trim()}→${inner === undefined || inner === 'punctuation.definition.tag.host' ? '-' : inner}`);
      }
    }
    return out.join(' ');
  };
  const B = 'punctuation.attribute-shorthand.bind.html.vue', EV = 'punctuation.attribute-shorthand.event.html.vue';
  const N = 'entity.other.attribute-name.html.vue', S = 'punctuation.separator.key-value.html.vue', E = 'source.ts.embedded.html.vue';
  const QB = 'punctuation.definition.string.begin.html.vue', QE = 'punctuation.definition.string.end.html.vue';
  const pieceRow = (id: string, src: string, want: string[]) =>
    rows.push({ section, id, status: 'pass', check: () => { const saw = pieces(src); return { ok: saw === want.join(' '), saw }; } });
  pieceRow('an unquoted value is an embedded expression: <a :id=id>', '<a :id=id>', ['<→-', 'a→-', `:→${B}`, `id→${N}`, `=→${S}`, `id→${E}`, '>→-']);
  pieceRow('a dynamic argument is an embedded expression: <a :[key]="v">', '<a :[key]="v">', ['<→-', 'a→-', `:→${B}`, `[→${S}`, `key→${E}`, `]→${S}`, `=→${S}`, `"→${QB}`, `v→${E}`, `"→${QE}`, '>→-']);
  pieceRow('the `.prop` shorthand: <a .prop="p">', '<a .prop="p">', ['<→-', 'a→-', `.→${B}`, `prop→${N}`, `=→${S}`, `"→${QB}`, `p→${E}`, `"→${QE}`, '>→-']);
  pieceRow('a modifier chain: <a @click.stop.prevent="go()">', '<a @click.stop.prevent="go()">', ['<→-', 'a→-', `@→${EV}`, `click→${N}`, `.→${S}`, `stop→${N}`, `.→${S}`, `prevent→${N}`, `=→${S}`, `"→${QB}`, `go()→${E}`, `"→${QE}`, '>→-']);
  // A modifier is the text after an inner `.` up to the next one (Vue 3.5: `:a.[b.c]` has the modifiers `[b` and `c]`), in the
  // grammar and in the parser: what fails here is a `[b.c]` read as one piece (a dynamic argument's token) in a modifier.
  pieceRow('a `[` in a modifier is its character: <a :a.[b.c]="x" :m[b.c].d>', '<a :a.[b.c]="x" :m[b.c].d>', ['<→-', 'a→-', `:→${B}`, `a→${N}`, `.→${S}`, `[b→${N}`, `.→${S}`, `c]→${N}`, `=→${S}`, `"→${QB}`, `x→${E}`, `"→${QE}`, `:→${B}`, `m→${N}`, `[b.c]→${N}`, `.→${S}`, `d→${N}`, '>→-']);
  rows.push({ section, id: 'the parser reads the same modifier pieces: <a :a.[b.c]="x" :m[b.c].d></a>', status: 'pass', check: () => {
    const saw = createParser(vuetpl).tokenize('<a :a.[b.c]="x" :m[b.c].d></a>').map((t: { text: string }) => t.text).join(' ');
    return { ok: saw === '< a : a . [b . c] = "x" : m [b.c] . d > < / a >', saw };
  } });
  pieceRow('a same-name shorthand without a value: <a :id>', '<a :id>', ['<→-', 'a→-', `:→${B}`, `id→${N}`, '>→-']);
  pieceRow('the long form with a dynamic argument and a modifier: <a v-on:[ev].once="h">', '<a v-on:[ev].once="h">', ['<→-', 'a→-', `v-on→${N}`, `:→${S}`, `[→${S}`, `ev→${E}`, `]→${S}`, `.→${S}`, `once→${N}`, `=→${S}`, `"→${QB}`, `h→${E}`, `"→${QE}`, '>→-']);
  pieceRow('a control directive is its keyword; a longer name is a directive name: <a v-if="x" v-iffy>', '<a v-if="x" v-iffy>', ['<→-', 'a→-', 'v-if→keyword.control.conditional.html.vue', `=→${S}`, `"→${QB}`, `x→${E}`, `"→${QE}`, `v-iffy→${N}`, '>→-']);
  pieceRow('`{{ }}` in text is an embedded expression', '<a>{{ n + 1 }}', ['<→-', 'a→-', '>→-', '{{→punctuation.definition.interpolation.begin.html.vue', `n + 1→${E}`, '}}→punctuation.definition.interpolation.end.html.vue']);
  pieceRow('`style` is CSS, another attribute the host\'s: <a style="c" title="t">', '<a style="c" title="t">', ['<→-', 'a→-', `style→${N}`, `=→${S}`, `"→${QB}`, 'c→source.css', `"→${QE}`, 'title="t"→-', '>→-']);
  // Line ends (a tag over several lines): the attribute's region stays open over a line end and
  // ends at the next line's first character no tail item starts with.
  pieceRow('multi-line tag: each attribute on its own line', '<a\n  @click="x"\n  v-else\n  :b.c>', ['<→-', 'a→-', `@→${EV}`, `click→${N}`, `=→${S}`, `"→${QB}`, `x→${E}`, `"→${QE}`, 'v-else→keyword.control.conditional.html.vue', `:→${B}`, `b→${N}`, `.→${S}`, `c→${N}`, '>→-']);
  pieceRow('multi-line tag: an attribute at the start of a line', '<a\n@click="x"\nv-else\n:b.c>', ['<→-', 'a→-', `@→${EV}`, `click→${N}`, `=→${S}`, `"→${QB}`, `x→${E}`, `"→${QE}`, 'v-else→keyword.control.conditional.html.vue', `:→${B}`, `b→${N}`, `.→${S}`, `c→${N}`, '>→-']);
  pieceRow('multi-line tag: `=` on the line after the name', '<a @click\n  ="x">', ['<→-', 'a→-', `@→${EV}`, `click→${N}`, `=→${S}`, `"→${QB}`, `x→${E}`, `"→${QE}`, '>→-']);
  pieceRow('multi-line tag: the value on the line after `=`', '<a :b=\n  "x">', ['<→-', 'a→-', `:→${B}`, `b→${N}`, `=→${S}`, `"→${QB}`, `x→${E}`, `"→${QE}`, '>→-']);
  pieceRow('multi-line tag: a quoted value over two lines', '<a v-for="i in\n  xs" :b="c">', ['<→-', 'a→-', 'v-for→keyword.control.loop.html.vue', `=→${S}`, `"→${QB}`, `i in→${E}`, `xs→${E}`, `"→${QE}`, `:→${B}`, `b→${N}`, `=→${S}`, `"→${QB}`, `c→${E}`, `"→${QE}`, '>→-']);
  // The region ends right after its one tail item: a second `="…"` is not this attribute's (the host's).
  pieceRow('the attribute ends after its value: <a @click="x" ="y">', '<a @click="x" ="y">', ['<→-', 'a→-', `@→${EV}`, `click→${N}`, `=→${S}`, `"→${QB}`, `x→${E}`, `"→${QE}`, '="y"→-', '>→-']);
  // A line break after `=` and a value over several lines: the rest of the item is again a tail item.
  pieceRow('multi-line tag: `=` at a line end, then a value over two lines', '<a :b=\n  "x\n  y" :c>', ['<→-', 'a→-', `:→${B}`, `b→${N}`, `=→${S}`, `"→${QB}`, `x→${E}`, `y→${E}`, `"→${QE}`, `:→${B}`, `c→${N}`, '>→-']);
  // A quoted value over several lines closes at its quote even when the embedded grammar has a region open there that the
  // quote does not end (CSS's property value after a last declaration without `;`): on the line that holds the close,
  // what precedes it is drawn confined to that text (html.ts's own tags; the injections lower the same way).
  { const { grammar: h } = await load(html as Grammar);
    for (const q of ['"', "'"]) scopeRow(`a multi-line ${q}…${q} style value closes at its quote: <a style=${q}a: b;\\n  c: d${q} title="t">`, 'pass', undefined, h,
      `<a style=${q}a: b;\n  c: d${q} title="t">`, 'title', 0, x => inner(x).startsWith('entity.other.attribute-name') && !has('source.css')(x));
    // CSS's property value open from an EARLIER line ends at the value's close (html.ts's `styleValuePatterns`), and only
    // at its own: a CSS string holding the other quote stays a string.
    for (const q of ['"', "'"]) scopeRow(`a ${q}…${q} style value whose last declaration spans lines closes at its quote: <a style=${q}a:\\n  b${q} title="t">`, 'pass', undefined, h,
      `<a style=${q}a:\n  b${q} title="t">`, 'title', 0, x => inner(x).startsWith('entity.other.attribute-name') && !has('source.css')(x));
    for (const [q, o, str] of [['"', "'", 'string.quoted.single.css'], ["'", '"', 'string.quoted.double.css']]) scopeRow(`in a ${q}…${q} style value, ${o}q${o} on the closing line is a CSS string: <a style=${q}a:\\n  ${o}q${o}${q} title="t">`, 'pass', undefined, h,
      `<a style=${q}a:\n  ${o}q${o}${q} title="t">`, 'q', 0, x => inner(x) === str);
    // A character reference in a value is no CSS: its `;` ends no declaration (on one line and over lines).
    for (const at of ['a:&quot;b&quot;,c', 'a:\n&quot;b&quot;,c']) scopeRow(`the \`;\` of a reference ends no declaration: <a style="${at.replace('\n', '\\n')}">`, 'pass', undefined, h,
      `<a style="${at}">`, ',c', 0, has('meta.property-value.css'));
    // A page inside a region that reads the start of every line itself, as a quote or a list item of Markdown does.
    { const { grammar: q } = await load(html as Grammar, { scopeName: 'text.quote', patterns: [{ begin: '^(> )', while: '^(> )', patterns: [{ include: 'text.html.basic' }] }] } as { scopeName: string });
      const page = '> <script>\n> let a\n> </script>\n> <p onclick="if (b) {\n> let c\n> }">d</p>\n> <title>\n> e\n> </title>\n> <i>f</i>';
      scopeRow('a script inside a quote of Markdown is JavaScript', 'pass', undefined, q, page, 'let', 0, has('source.js'));
      scopeRow('a handler over lines there is JavaScript', 'pass', undefined, q, page, 'let', 1, has('source.js'));
      for (const at of ['p onclick', 'i>f']) scopeRow(`the tags behind them are tags (\`${at}\`)`, 'pass', undefined, q, page, at, 0, x => inner(x).startsWith('entity.name.tag'));
    }
    // An attribute may begin a line of its tag (no white space before it there), whatever its value's form; a line of a
    // value is no attribute.
    const col0 = '<div\nhidden\nclass="a"\nid=x\ntitle="p\nq=r"\nlang=\ny z>t</div>', attr = (x: string[]) => inner(x).startsWith('entity.other.attribute-name');
    for (const [at, what] of [['hidden', 'without a value'], ['class', 'with a quoted value'], ['id', 'with an unquoted value'], ['title', 'whose value spans lines'], ['lang', 'whose value is on the next line']])
      scopeRow(`an attribute at the start of a line, ${what}: \`${at}\``, 'pass', undefined, h, col0, at, 0, attr);
    scopeRow('a line of a quoted value that looks like an attribute is the value', 'pass', undefined, h, col0, 'q=r', 0, x => !attr(x) && has('string.quoted.double')(x));
    scopeRow('an unquoted value at the start of a line is the value', 'pass', undefined, h, col0, 'y z', 0, x => !attr(x));
    // A raw body no language reads: a <script> of a type no list names is `source.unknown` (VS Code's HTML grammar's name
    // for it), a <textarea> body has no `source.*` scope.
    scopeRow('the body of <script type="x"> is source.unknown', 'pass', undefined, h, '<script type="x">abc</script>', 'abc', 0, has('source.unknown'));
    scopeRow('the body of <textarea> has no source scope', 'pass', undefined, h, '<textarea>abc</textarea>', 'abc', 0, x => !x.some(s => s.startsWith('source.')));
    // The body ends at the element's FIRST close, also where that close starts the line and the line holds a second one.
    for (const [t, ind] of [['title', ''], ['title', '  '], ['textarea', ''], ['script', '']]) scopeRow(`the text between two </${t}> on the line that ends a <${t}> body is outside the element (close ${ind ? 'indented' : 'at the line start'})`, 'pass', undefined, h,
      `<${t}>\na\n${ind}</${t}>zz</${t}>`, 'zz', 0, x => !x.some(s => s.startsWith('meta.') || s.startsWith('source.'))); }
  rows.push({ section, id: 'the selector excludes the scopes the injection embeds (no directive inside its own expression)', status: 'pass',
    check: () => { const d = files.find(f => f.scopeName === 'vue.directives')!.injectionSelector; return { ok: d.split(', ').every(c => c.endsWith(' -source.css -source.ts.embedded.html.vue')) && d.includes('L:meta.tag -meta.attribute'), saw: d }; } });

  // An inert element (`elements.inert`, Vue's `v-pre`): vuetpl with the declaration, its own markup and an injection that
  // opens the element in the stub host. Rows: `{{ }}` and a directive inside are plain; a nested element of the same name
  // ends at its own close (not the inert one's); text after the element is the grammar's again; the injections are off
  // inside. (What the lexers read of it: test/inert-elements.ts.)
  { const vInert = defineGrammar({
      name: 'vuetpl', scopeName: 'text.html.vue', tokens: V.tokens, rules: V.rules,
      entry: V.rules.Document, scopes: V.scopes, contextualScopes: V.contextualScopes, embeds: V.embeds, markup: V.markup,
      elements: { ...V.elements, inert: { attributeName: 'v-pre', attributeRule: 'PlainAttr', textTokens: [{ token: 'Comment' }, { token: 'Doctype' }], highlight: { scope: 'meta.inert' } } },
      manifest: { injections: [
        { scopeName: 'vue.interpolations', repoKey: 'vue-interpolations', contribute: [{ inert: true }, 'Interpolation'], injectTo: ['text.host'], selector: [{ scope: 'text.host' }] },
        { scopeName: 'vue.directives', repoKey: 'vue-directives', contribute: ['Directive'], injectTo: ['text.host'], selector: [{ scope: 'meta.tag' }] },
        { scopeName: 'vue.inert-tags', repoKey: 'vue-inert-tags', contribute: [{ inert: 'start-tag' }], injectTo: ['text.host'], selector: [{ scope: 'meta.tag' }] },
        // a host whose element is a line and its children the lines indented deeper (`div(v-pre)`, Pug)
        { scopeName: 'vue.interpolations-ind', repoKey: 'vue-interpolations-ind', contribute: [{ inert: true }, 'Interpolation'], injectTo: ['text.ind'], selector: [{ scope: 'text.ind' }],
          host: { attributeDelimiters: ['(', ',', ')'], indentedElements: { head: plus(oneOf(range('a', 'z'))) } } },
      ] },
    }) as Grammar;
    const src = '<div v-pre :a="b">{{ x }}<div>{{ y }}</div>{{ z }}</div>{{ w }}';
    const I = 'meta.inert.html.vue', IB = 'punctuation.definition.interpolation.begin.html.vue';
    const inj = generateInjections(vInert).files;
    const indStub = { scopeName: 'text.ind', patterns: [{ match: '^[ \\t]*[a-z]+\\([^)]*\\)', name: 'meta.tag.ind' }] };
    const st: Record<string, object> = { 'text.host': hostStub, 'text.ind': indStub, 'text.html.vue': generateTmLanguage(vInert), 'source.ts': stubs['source.ts'], ...Object.fromEntries(inj.map(f => [f.scopeName, f])) };
    const hreg = new Registry({
      onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new onig.OnigScanner(p), createOnigString: (s: string) => new onig.OnigString(s) }),
      loadGrammar: async (sc: string) => st[sc] ? parseRawGrammar(JSON.stringify(st[sc]), `${sc}.json`) : null,
      getInjections: (sc: string) => sc === 'text.host' || sc === 'text.ind' ? inj.map(f => f.scopeName) : undefined,
    });
    const ind = (await hreg.loadGrammar('text.ind'))!, isrc = 'a(x, v-pre)\n  b {{ y }}\n\n  c {{ z }}\nd(title="v-pre") {{ w }}';
    scopeRow('inert element in an indented host: `{{ }}` on a line indented under it (a blank line between) is text', 'pass', undefined, ind, isrc, '{{ z', 0, x => x.includes(I) && !x.includes(IB));
    scopeRow('inert element in an indented host: it ends at the next line not indented deeper; `v-pre` in a value is no attribute', 'pass', undefined, ind, isrc, '{{ w', 0, x => !x.includes(I) && inner(x) === IB);
    const own = (await hreg.loadGrammar('text.html.vue'))!, h = (await hreg.loadGrammar('text.host'))!;
    scopeRow('inert element: a directive of its start tag is a plain attribute', 'pass', undefined, own, src, ':a', 0, x => x.includes(I) && inner(x) === 'entity.other.attribute-name.html');
    scopeRow('inert element: `{{ }}` after a nested element of the same name is text (that close ends the nested one)', 'pass', undefined, own, src, '{{ z', 0, x => x.includes(I) && !x.includes(IB));
    scopeRow('inert element: `{{ }}` after its own close is the grammar\'s again', 'pass', undefined, own, src, '{{ w', 0, x => !x.includes(I) && inner(x) === IB);
    // Vue reads a DOCTYPE and character references inside the element as anywhere (`inert.textTokens`, the entities)
    scopeRow('inert element: a DOCTYPE inside is the declaration', 'pass', undefined, own, '<div v-pre><!DOCTYPE html>{{ x }}</div>', 'DOCTYPE', 0, x => x.includes(I) && inner(x).startsWith('entity.name.tag'));
    scopeRow('inert element: a character reference inside is one', 'pass', undefined, own, '<div v-pre>&amp; {{ x }}</div>', 'amp', 0, x => x.includes(I) && x.some(s => s.startsWith('constant.character.entity')));
    // an element left open inside (Vue: error 24, the parent's close closes it) ends where its parent does
    scopeRow('inert element: an element left open inside ends at the inert element\'s close', 'pass', undefined, own, '<div v-pre><p>{{ x }}</div>{{ w }}', '{{ w', 0, x => !x.includes(I) && inner(x) === IB);
    // the attribute on a later line of the start tag (Prettier's `<div⏎  v-pre⏎>`): the rest of the tag and the element
    const ml = '<div\n  :a="b"\n  v-pre :c="d"\n>{{ x }}<div>{{ y }}</div>{{ z }}</div>{{ w }}';
    scopeRow('inert element, attribute on a later line: an attribute on an earlier line stays as drawn', 'pass', undefined, own, ml, 'a=', 0, x => !x.includes(I));
    scopeRow('inert element, attribute on a later line: an attribute on its line is plain', 'pass', undefined, own, ml, ':c', 0, x => x.includes(I) && inner(x) === 'entity.other.attribute-name.html');
    scopeRow('inert element, attribute on a later line: `{{ }}` after a nested element of the same name is text', 'pass', undefined, own, ml, '{{ z', 0, x => x.includes(I) && !x.includes(IB));
    scopeRow('inert element, attribute on a later line: its close tag is a close tag, `{{ }}` after it the grammar\'s', 'pass', undefined, own, ml, '{{ w', 0, x => !x.includes(I) && inner(x) === IB);
    scopeRow('inert element, attribute on a later line: a void element is its tag alone', 'pass', undefined, own, '<img\n  v-pre :a="b"\n>{{ w }}', '{{ w', 0, x => !x.includes(I) && inner(x) === IB);
    scopeRow('inert element, attribute on a later line: a self-closed one is its tag alone', 'pass', undefined, own, '<div\n  v-pre\n/>{{ w }}', '{{ w', 0, x => !x.includes(I) && inner(x) === IB);
    scopeRow('inert element, attribute on a later line, in a host: `{{ }}` inside is text', 'pass', undefined, h, ml, '{{ z', 0, x => x.includes(I) && !x.includes(IB));
    scopeRow('inert element, attribute on a later line, in a host: `{{ }}` after it is the injection\'s again', 'pass', undefined, h, ml, '{{ w', 0, x => !x.includes(I) && inner(x) === IB);
    scopeRow('inert element in a host: no directive and no `{{ }}` inside, the injection opens it', 'pass', undefined, h, src, ':a', 0, x => x.includes(I) && !x.some(s => s.startsWith('meta.attribute.directive')));
    scopeRow('inert element in a host: `{{ }}` inside is text', 'pass', undefined, h, src, '{{ z', 0, x => x.includes(I) && !x.includes(IB));
    scopeRow('inert element in a host: `{{ }}` after it is the injection\'s again', 'pass', undefined, h, src, '{{ w', 0, x => !x.includes(I) && inner(x) === IB);
  }

  // Refusals: a part the lowering cannot render is an error naming it, never a wrong pattern.
  const throwsRow = (id: string, f: () => unknown, want: RegExp) => rows.push({ section, id, status: 'pass', check: () => { try { f(); return { ok: false, saw: 'did not throw' }; } catch (e) { const m = (e as Error).message; return { ok: want.test(m), saw: m }; } } });
  const word = token(seq(oneOf(range('a', 'z')), star(oneOf(range('a', 'z'), '-'))));
  const Val = token(seq('"', star(noneOf('"')), '"'), { string: true });
  const Txt = token(plus(noneOf('<')));
  // A one-element markup language whose tag holds `Attr`, contributing `contribute` as an injection.
  const mini = (Attr: RuleRef, more: Record<string, RuleRef>, contribute: (string | { embed: string })[], extra: { tokens?: Record<string, TokenRef>; embeds?: EmbedDecl[]; markup?: MarkupFacts } = {}, grammarOnly = false) => {
    const Element = rule(() => [['<', word, many(Attr), '>']]);
    const Doc = rule(() => [[many(alt(Element, Txt))]]);
    const define = () => defineGrammar({
      name: 'mini', scopeName: 'text.mini', tokens: { word, Val, Txt, ...extra.tokens }, rules: { ...more, Attr, Element, Doc }, entry: Doc,
      elements: { entry: 'root', tagOpen: '<', tagClose: '>', closeMarker: '/', text: 'Txt', tagName: 'word' },
      ...(extra.embeds ? { embeds: extra.embeds } : {}),
      ...(extra.markup ? { markup: extra.markup } : {}),
      manifest: { injections: contribute.length ? [{ scopeName: 'mini.attrs', repoKey: 'k', contribute, selector: [{ scope: 'meta.tag' }], injectTo: [] }] : [] },
    });
    return grammarOnly ? define : () => generateInjections(define());
  };
  { const A: RuleRef = rule(() => [['@', adjacent, word, opt(adjacent, '.', adjacent, A)]]);
    throwsRow('refused: a recursive attribute rule', mini(A, {}, ['Attr']), /tm: injection mini\.attrs, 'Attr': rule Attr is recursive \(Attr → Attr\)/); }
  { const A = rule(() => [['@', adjacent, word]]);
    throwsRow('refused: a rule in no attribute position', mini(A, {}, ['Doc']), /rule Doc is not in an attribute position/);
    throwsRow('refused: a token that is no text token', mini(A, {}, ['Val']), /token Val is not a text token/);
    throwsRow('refused: an unknown `when` embed', mini(A, {}, [{ embed: 'style' }]), /no attribute-value embed has `when.text` 'style'/); }
  { const A = rule(() => [['@', sameLine, word]]);
    throwsRow('refused: a zero-width marker other than `adjacent`', mini(A, {}, ['Attr']), /the zero-width marker `sameLine` \(rule Attr\) has no TextMate pattern/); }
  { const Arg = rule(() => [[word, ':', word]]), A = rule(() => [['@', adjacent, Arg]]);
    throwsRow('refused: parts of a head that do not touch', mini(A, { Arg }, ['Attr']), /rule Arg: parts of an attribute's head that do not touch/); }
  { const A = rule(() => [['@', adjacent, word, opt('=', Val), opt('!', word)]]);
    throwsRow('refused: an attribute tail of two items (one region keeps no order)', mini(A, {}, ['Attr']), /rule Attr: an attribute arm whose tail .* has 2 items/); }
  { const A = rule(() => [[adjacent, word]]);
    throwsRow('refused: an arm starting with `adjacent`', mini(A, {}, ['Attr']), /an arm of rule Attr starts with `adjacent`/); }
  { const Wide = token(plus(noneOf(' ', '>'))), A = rule(() => [['@', adjacent, word, opt(Wide)]]);
    throwsRow('refused: a tail that can start with a non-ASCII character', mini(A, {}, ['Attr'], { tokens: { Wide } }), /token Wide can begin an attribute's tail with a non-ASCII character/); }
  { const Key = rule(() => [[word]]), A = rule(() => [[Key, opt('=', Val)]]);
    throwsRow('refused: an attribute-value embed whose sibling is no direct item of an attribute arm', mini(A, { Key }, [{ embed: 'style' }], { embeds: [{ token: Val, when: { sibling: word, text: 'style' }, language: 'source.css' }] }), /no arm of an attribute rule has the token word as a direct item/); }
  { const A = rule(() => [[word, opt('=', Val)]]);
    rows.push({ section, id: 'an attribute-value embed\'s `valuePatterns` replace its include', status: 'pass', check: () => {
      const r = JSON.stringify((mini(A, {}, [{ embed: 'style' }], { embeds: [{ token: Val, when: { sibling: word, text: 'style' }, language: 'source.css', valuePatterns: [{ include: 'source.css#x' }] }] })() as ReturnType<typeof generateInjections>).repository);
      return { ok: r.includes('"include":"source.css#x"') && !r.includes('"include":"source.css"'), saw: r.slice(0, 300) };
    } });
    throwsRow('refused: a value region that endsWithValue whose end refers to its begin', mini(A, {}, [{ embed: 'style' }], { embeds: [{ token: Val, when: { sibling: word, text: 'style' }, language: 'source.css', valuePatterns: [{ begin: '(\\()', end: '\\1', endsWithValue: true }] }] }),
      /a value region that endsWithValue has an end referring to its begin/);
    const Stray = rule(() => [[word]]);
    throwsRow('refused: a content embed within a rule the grammar does not declare', mini(A, {}, ['Attr'], { embeds: [{ token: Val, within: Stray, language: 'source.ts' }] }), /embeds: an entry's within is not one of the grammar's rules/); }
  // The markup grammar's own tags use the same lowering: a shape it cannot render is refused by name there too.
  { const A: RuleRef = rule(() => [['@', adjacent, word, opt(adjacent, '.', adjacent, A)]]);
    throwsRow('refused in the markup grammar\'s own tags: a recursive attribute rule', () => generateTmLanguage(mini(A, {}, [], {}, true)() as Grammar),
      /tm: the markup grammar's tag attributes, rule Attr: rule Attr is recursive \(Attr → Attr\)/); }
  // The options the injections were declared in before `manifest.injections` are refused with what to write instead.
  { const A = rule(() => [['@', adjacent, word]]);
    throwsRow('refused: `markup.inject` (the old options), naming what to write instead', () => mini(A, {}, [], { markup: { inject: {} } as never })(),
      /markup\.inject: the injection grammars are derived from the grammar's rules now\. Write the directive syntax as attribute rules/); }
  // The main grammar's own tags and an injection draw the same rule; the derived (role) scopes end with the markup's
  // attribute language in the first (`.html`, html.ts's) and with the grammar's own in the second (`.html.vue`).
  rows.push({ section, id: 'the main grammar draws rule attributes; its derived scopes end with the attribute language', status: 'pass', check: () => {
    // a rule with the repository rules it includes in their places (a rule written in several places is emitted once)
    const withValues = (repo: Record<string, unknown>, key: string): string => {
      const inline = (x: unknown, seen: Set<string>): unknown => {
        if (Array.isArray(x)) return x.map(v => inline(v, seen));
        if (!x || typeof x !== 'object') return x;
        const inc = (x as { include?: unknown }).include;
        if (typeof inc === 'string' && inc.startsWith('#') && repo[inc.slice(1)] && !seen.has(inc)) return inline(repo[inc.slice(1)], new Set([...seen, inc]));
        return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, inline(v, seen)]));
      };
      return JSON.stringify(inline(repo[key], new Set()));
    };
    const main = withValues(generateTmLanguage(vuetpl).repository, 'attribute');
    const inj = withValues(repository, 'vue-directives');
    const ok = main.includes('"entity.other.attribute-name.html"') && main.includes('"punctuation.separator.key-value.html"') && main.includes('"string.quoted.double.html"')
      && main.includes('"punctuation.attribute-shorthand.bind.html.vue"') && inj.includes('"punctuation.definition.string.begin.html.vue"') && !inj.includes('"punctuation.definition.string.begin.html"');
    return { ok, saw: main.slice(0, 300) };
  } });
}

const all = process.argv.includes('--all');
let pass = 0, xfail = 0, regress = 0, flipped = 0;
for (const r of rows) {
  let res: { ok: boolean; saw: string };
  try { res = r.check(); } catch (e) { res = { ok: false, saw: `threw: ${(e as Error).message}` }; }
  if (r.status === 'pass') { if (res.ok) pass++; else { regress++; console.log(`  ✗ REGRESSION ${r.id}\n      saw: ${res.saw}`); } }
  else if (res.ok) { flipped++; console.log(`  ✗ NOW PASSES (flip its mark to 'pass'): ${r.id}\n      saw: ${res.saw}`); }
  else xfail++;
  if (all) console.log(`  ${r.status === 'pass' ? (res.ok ? 'pass ' : 'FAIL ') : (res.ok ? 'XPASS' : 'xfail')} ${r.id}\n      saw: ${res.saw}${r.why && !res.ok ? `\n      why: ${r.why}` : ''}`);
}
for (const sec of ['dialect', 'textdialect', 'attributes', 'agnostic', 'parse', 'refusal', 'injection']) {
  const rs = rows.filter(r => r.section === sec);
  console.log(`${sec}: ${rs.filter(r => r.status === 'pass').length} pass rows, ${rs.filter(r => r.status === 'xfail').length} expected-fail rows`);
}
console.log(`\n${pass} pass, ${xfail} expected-fail, ${regress} regressed, ${flipped} newly passing (of ${rows.length} rows)${regress + flipped ? '' : ' ✓'}`);
if (regress + flipped) process.exit(1);
