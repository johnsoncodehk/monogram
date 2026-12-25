// raw-text-case-sites.ts — an enumerator of the RAW-TEXT element sites across LETTER CASE + a witness
// MATRIX, mirroring the depth-sites section of yaml-sites.ts (the blind-spot LOCK for a bug class).
//
// THE CLASS: HTML tag names are CASE-INSENSITIVE. A raw-text element (`<script>`/`<style>`/
// `<textarea>`/`<title>`) scans its body VERBATIM to its close tag, so a `<x` inside the body is NOT
// a tag — it is literal raw-text content. The Monogram LEXER folds case (`.toLowerCase()`), so the
// PARSER raw-texts `<SCRIPT>` exactly like `<script>`. If the flat TextMate emitter keys the raw-text
// region on CASE-SENSITIVE lowercase literals, a mixed-case open tag (`<SCRIPT>`, `<Script>`,
// `<ScRiPt>`) falls through to the generic `#tag` rule, and the highlighter then INVENTS tags inside
// the body (`<b` → entity.name.tag) and paints the close-tag NAME as an attribute name. A bug is
// exactly a mixed-case raw-text element whose body or close differs from its lowercase twin.
//
// CLOSED LOOP / no hardcoding: the raw-text element NAMES come from the SAME grammar source the
// emitter derives the rules from (`grammar.markup.rawText.tags`) — not a hand-written list. For each
// raw-text tag we build a body containing a `<x` (the would-be invented tag) and grade two ROLES:
//   (A) the BODY `<x` must NOT be painted as markup — no `entity.name.tag` anywhere in its scope chain
//       (its lowercase twin is raw-text content / an embedded sublanguage; a tag scope is the bug);
//   (B) the CLOSE-TAG NAME must be `entity.name.tag` (a raw-text close, not an attribute name).
// The LOWERCASE form is the by-construction-correct PRESERVE baseline; every cased variant must match
// it on both roles. Self-contained pass/fail; the official VS Code HTML grammar is shown for context.
// A second section checks the <script> body is delegated to Monogram's own JavaScript grammar; a third
// builds an SFC-shaped markup in memory for the raw-block and inject options no repository grammar declares.
//
// Run: node test/raw-text-case-sites.ts
import { markupOf } from '../src/grammar/markup-view.ts';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import vsctm from 'vscode-textmate';
import onig from 'vscode-oniguruma';
import grammar from '../html.ts';
import sfc, { directiveScope as dirDeclared, dirPunct as dirPunctDeclared } from './fixtures/sfc.ts';
// the fixture's declared scopes as drawn: the generator appends its language suffix (`text.sfc` -> `.sfc`)
const directiveScope = `${dirDeclared}.sfc`, dirPunct = `${dirPunctDeclared}.sfc`;
import { generateTmLanguage, generateInjections } from '../src/editor/gen-textmate.ts';

const { INITIAL, Registry, parseRawGrammar } = vsctm;
const { loadWASM, OnigScanner, OnigString } = onig;
const require = createRequire(import.meta.url);
await loadWASM(readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm')));

function load(scopeName: string, files: Record<string, string>) {
  const cache: Record<string, string> = {};
  const reg = new Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new OnigScanner(p), createOnigString: (s: string) => new OnigString(s) }),
    loadGrammar: async (sn: string) => { const p = files[sn]; if (!p) return null; const c = cache[sn] ?? (cache[sn] = readFileSync(p, 'utf8')); return parseRawGrammar(c, sn + '.json'); },
  });
  return reg.loadGrammar(scopeName);
}
const scopeName = grammar.scopeName;
if (!scopeName) throw new Error('html.ts declares no scopeName');
const tm = (await load(scopeName, { [scopeName]: 'html.tmLanguage.json' }))!;
const VSCODE_TM = '/Applications/Visual Studio Code.app/Contents/Resources/app/extensions';
const officialPath = process.env.MONOGRAM_OFFICIAL_HTML ?? `${VSCODE_TM}/html/syntaxes/html.tmLanguage.json`;
const official = existsSync(officialPath) ? (await load('text.html.basic', { 'text.html.basic': officialPath })) : null;

interface Tok { start: number; end: number; scopes: string[] }
function tokenize(g: vsctm.IGrammar, text: string): Tok[] {
  const toks: Tok[] = []; let rs = INITIAL, off = 0;
  for (const line of text.split('\n')) { const r = g.tokenizeLine(line, rs); for (const t of r.tokens) toks.push({ start: off + t.startIndex, end: off + t.endIndex, scopes: t.scopes }); rs = r.ruleStack; off += line.length + 1; }
  return toks;
}
// the token covering `pos` (or null) — returns its WHOLE scope chain
function chainAt(toks: Tok[], pos: number): string[] {
  let lo = 0, hi = toks.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (toks[mid].start <= pos) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans >= 0 && toks[ans].end > pos ? toks[ans].scopes : [];
}
const innermost = (chain: string[]): string => (chain.length ? chain[chain.length - 1] : '(none)').replace(/\.html$/, '');
const hasTagName = (chain: string[]): boolean => chain.some(s => /(^|\.)entity\.name\.tag(\.|$)/.test(s));

// ── case variants (derived, not hand-listed) ──
function variants(tag: string): { label: string; tag: string }[] {
  const upper = tag.toUpperCase();
  const title = tag[0].toUpperCase() + tag.slice(1);
  const alt = [...tag].map((ch, i) => (i % 2 ? ch.toUpperCase() : ch)).join('');   // aLtErNaTiNg
  const out = [{ label: 'lower', tag }, { label: 'UPPER', tag: upper }, { label: 'Title', tag: title }];
  if (alt !== title && alt !== upper && alt !== tag) out.push({ label: 'aLt', tag: alt });
  return out;
}

const m = markupOf(grammar)!;
const O = m.tagOpen, C = m.tagClose, S = m.closeMarker ?? '/';
const rawTags = m.rawText?.tags ?? [];
const BODY = `a${O}b`;        // a raw-text body containing a would-be `<b` open tag (the invented-tag trap)
let cells = 0, wrong = 0;
const fails: string[] = [];
console.log(`raw-text tags (grammar-derived): ${rawTags.map(t => JSON.stringify(t)).join(', ')}`);
console.log(`legend: M=Monogram O=official · body \`${O}b\` must NOT be a tag · close NAME must be entity.name.tag\n`);
for (const tag of rawTags) {
  for (const v of variants(tag)) {
    const openTag = `${O}${v.tag}${C}`;
    const closeTag = `${O}${S}${v.tag}${C}`;
    const input = openTag + BODY + closeTag;
    cells++;
    const toks = tokenize(tm, input);
    // (A) body `<b` — the `<` of the would-be tag sits at openTag.length + BODY.indexOf('<')
    const ltPos = openTag.length + BODY.indexOf(O);
    const bodyLtChain = chainAt(toks, ltPos);
    const bodyNamePos = ltPos + 1;                      // the `b` right after `<`
    const bodyNameChain = chainAt(toks, bodyNamePos);
    const bodyOk = !hasTagName(bodyLtChain) && !hasTagName(bodyNameChain);
    // (B) close-tag NAME — first char of the name after `</`
    const closeNamePos = openTag.length + BODY.length + (`${O}${S}`).length;
    const closeChain = chainAt(toks, closeNamePos);
    const closeOk = hasTagName(closeChain);
    const ok = bodyOk && closeOk;
    if (!ok) { wrong++; fails.push(`${tag} × ${v.label}${!bodyOk ? ' (body painted markup)' : ''}${!closeOk ? ' (close name not tag)' : ''}`); }
    const o_ = official ? (() => { const ot = tokenize(official, input); return `body→${innermost(chainAt(ot, bodyNamePos))} close→${innermost(chainAt(ot, closeNamePos))}`; })() : null;
    console.log(`  ${ok ? '✓ ok   ' : '✗ BUG  '}[${tag.padEnd(9)} × ${v.label.padEnd(6)}] ${JSON.stringify(input).padEnd(34)} M: body→${innermost(bodyNameChain)} close→${innermost(closeChain)}${o_ === null ? '' : `  ||  O: ${o_}`}`);
  }
}
console.log(`\n  ${cells} raw-text-case cells · ${cells - wrong} ok · ${wrong} wrong${official ? '' : '  (Monogram-only — official oracle absent)'}`);

// ── the <script> body is Monogram's own JavaScript grammar (source.js) ──
// The HTML grammar loaded with Monogram's javascript.tmLanguage.json registered as `source.js` (and a
// CSS stub): the body is delegated to it, JS strings / comments inside it stay JS (no false boundary),
// and `</script>` returns to HTML. With the official VS Code HTML grammar present (readme-bench sets
// MONOGRAM_OFFICIAL_HTML) the script-region BOUNDARY is compared with it, both embedding Monogram's JS.
const cssStub = JSON.stringify({ scopeName: 'source.css', patterns: [{ match: '[^<]+', name: 'source.css' }] });
const loadEmbedding = (htmlPath: string) => new Registry({
  onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new OnigScanner(p), createOnigString: (s: string) => new OnigString(s) }),
  loadGrammar: async (sn: string) => {
    if (sn === 'text.html.basic') return parseRawGrammar(readFileSync(htmlPath, 'utf8'), 'html.json');
    if (sn === 'source.js') return parseRawGrammar(readFileSync('javascript.tmLanguage.json', 'utf8'), 'js.json');
    if (sn === 'source.css') return parseRawGrammar(cssStub, 'css.json');
    return null;
  },
}).loadGrammar('text.html.basic');
const embed = (await loadEmbedding('html.tmLanguage.json'))!;
let embedChecks = 0;
const embedFails: string[] = [];
const embedCheck = (label: string, cond: boolean) => { embedChecks++; if (!cond) { embedFails.push(label); console.log(`  ✗ ${label}`); } };
// the tokens of `src` as [text, joined scopes]
const embedToks = (src: string) => { const out: { text: string; scopes: string }[] = []; for (const t of tokenize(embed, src)) { const text = src.slice(t.start, t.end); if (text) out.push({ text, scopes: t.scopes.join(' ') }); } return out; };
const findTok = (toks: { text: string; scopes: string }[], text: string, pred: (s: string) => boolean) => toks.find(t => t.text === text && pred(t.scopes));
{
  const toks = embedToks('<script>const x = 1 < 2;</script>');
  embedCheck('<script>: `const` is JS storage.type (delegated to source.js)', !!findTok(toks, 'const', s => s.includes('source.js') && s.includes('storage.type')));
  embedCheck('<script>: the `<` of `1 < 2` is a JS keyword.operator inside source.js, not an HTML tag', !!findTok(toks, '<', s => s.includes('source.js') && s.includes('keyword.operator')));
  embedCheck('<script>: a `script` tag name is HTML (entity.name.tag.html), outside source.js', !!findTok(toks, 'script', s => s.includes('entity.name.tag.html') && !s.includes('source.js')));
}
embedCheck('<script>: `//` inside a JS string is string content, not a comment or a boundary',
  !!findTok(embedToks('<script>var u = "http://example.com";</script>'), 'http://example.com', s => s.includes('source.js') && s.includes('string')));
embedCheck('<script>: `</div>` inside a JS string does not end the embed',
  embedToks('<script>let s = "</div> ok";</script>').some(t => t.text.includes('div') && t.scopes.includes('source.js') && t.scopes.includes('string')));
{
  const toks = embedToks('<script>\n// a line comment\nlet y = 3;\n</script>');
  embedCheck('<script>: a `//` line comment is a JS comment', toks.some(t => t.text.includes('line comment') && t.scopes.includes('source.js') && t.scopes.includes('comment')));
  embedCheck('<script>: JS after the comment still highlights (`let` storage.type)', !!findTok(toks, 'let', s => s.includes('source.js') && s.includes('storage.type')));
}
{
  // A `>` inside a QUOTED value of the start tag does not end it (WHATWG attribute-value states):
  // the value stays an attribute string and the body is JS (Vue's `generic="T extends A<B>"`).
  const toks = embedToks('<script data-x="a>b">let y = 1;</script>');
  embedCheck('<script data-x="a>b">: the quoted `>` stays in the attribute value', toks.some(t => t.text.includes('b') && t.scopes.includes('string') && !t.scopes.includes('source.js')));
  embedCheck('<script data-x="a>b">: the body after the real `>` is JS (`let` storage.type, not a string)', !!findTok(toks, 'let', s => s.includes('source.js') && s.includes('storage.type') && !s.includes('string')));
}
// HTML: a <script>'s language is its `type`: none, empty, a JavaScript MIME type or `module` (any case) is JS; another
// value is a data block in no language, whatever the element's shape; the element still ends at its close.
{
  const js = (src: string) => embedToks(src).some(t => t.scopes.includes('source.js'));
  const shapes = (attr: string) => [`<script ${attr}>const a = 1</script>`, `<script ${attr}>\nconst a = 1\n</script>`, `<script\n ${attr}>\nconst a = 1\n</script>`, `<script\n ${attr}>const a = 1</script>`];
  const ends = (src: string) => !!findTok(embedToks(`${src}\n<p>y</p>`), 'p', s => s.includes('entity.name.tag') && !s.includes('source.js'));
  embedCheck('<script type>: a data block (`application/json`, `text/plain`, `x`) is in no language and ends at its close',
    ['type="application/json"', "type='text/plain'", 'type=x'].every(a => shapes(a).every(src => !js(src) && ends(src))));
  // a client-side template's type (`languageWhen.select` with `markup`): the body is this document's markup
  const tag = (src: string) => !!findTok(embedToks(src), 'b', s => s.includes('entity.name.tag') && s.includes('meta.embedded.block.html') && !s.includes('source.js'));
  const tshapes = (attr: string) => shapes(attr).map(s => s.replaceAll('const a = 1', '<b>x</b>'));
  embedCheck('<script type>: a template type (`text/x-template`, `TEXT/HTML`, `text/ng-template`) is this document\'s markup and ends at its close',
    ["type='text/x-template'", 'type=TEXT/HTML', 'type="text/ng-template"'].every(a => tshapes(a).every(src => tag(src) && ends(src))));
  embedCheck('<script type>: none, empty, a JavaScript MIME type, `module` or `text/babel`, in any case, is JS',
    ['data-a="1"', 'type=""', 'type="Module"', 'type=text/javascript', "type='APPLICATION/X-JAVASCRIPT'", 'type="Text/Babel"'].every(a => shapes(a).every(js)));
}
if (official) {
  const off = (await loadEmbedding(officialPath))!;
  // per-character mask: is this offset inside an embedded source.js region (robust to the two
  // grammars splitting tokens differently)? <script> only: both embed `source.js` there.
  const jsMask = (g: vsctm.IGrammar, src: string): boolean[] => {
    const mask: boolean[] = [];
    for (const t of tokenize(g, src)) { const e = t.scopes.some(s => s.startsWith('source.js')); for (let i = t.start; i < t.end; i++) mask[i] = e; }
    return mask;
  };
  const cases = [
    '<script>const x = 1 < 2;</script>',
    '<script>var u = "http://example.com";</script>',
    '<script>let s = "</div> ok";</script>',
    '<script type="module">import x from "y"; x < 2;</script>',
    '<script>\nfunction f(a) { return a < 10; }\n</script>',
  ];
  let agree = 0, total = 0;
  for (const src of cases) {
    const mm = jsMask(embed, src), om = jsMask(off, src);
    for (let i = 0; i < src.length; i++) { if (src[i] === '\n') continue; total++; if (!!mm[i] === !!om[i]) agree++; }
  }
  console.log(`  <script> boundary vs official (both embedding Monogram's JS): ${agree}/${total} chars delegated identically`);
  // the known divergences: 5 chars where the official grammar starts source.js right after
  // `<script ...>` while Monogram starts at the first token
  embedCheck(`official-boundary ratchet (${agree}/${total} ≥ 216/221)`, agree >= 216 && total === 221);
}

// The SFC-shaped markup (test/fixtures/sfc.ts): the raw-block facts and injections no repository grammar declares.
// (`heading`: a construct anchored at the body's start or a line start, running to the line's end: markdown's heading)
const heading = (l: string) => ({ match: '(?:^|\\G)#\\s+(\\w+)\\s*$', captures: { 1: { name: `entity.name.section.${l}` } } });
const stubs: Record<string, object> = {
  'source.raw': { scopeName: 'source.raw', patterns: [] },
  'source.expr': { scopeName: 'source.expr', patterns: [{ match: '^\\s*(::)', captures: { 1: { name: 'keyword.line.expr' } } }, { begin: '\\[\\[', end: '\\]\\]', name: 'meta.open.expr', patterns: [{ match: '\\w+', name: 'variable.expr' }] }, { match: '\\w+', name: 'variable.expr' }] },
  'source.cssish': { scopeName: 'source.cssish', patterns: [{ begin: '\\{', end: '\\}', name: 'meta.block.cssish' }] },
  'source.scssish': { scopeName: 'source.scssish', patterns: [heading('scssish'), { begin: '\\{', end: '\\}', name: 'meta.block.cssish' }] },
  'text.pugish': { scopeName: 'text.pugish', patterns: [{ begin: '^\\s*(\\w+)(\\()', end: '\\)', name: 'meta.tag.other.pugish' }] },
  'source.yamlish': { scopeName: 'source.yamlish', patterns: [heading('yamlish'), { begin: '\\{', end: '\\}', name: 'meta.flow.yamlish' }] },
};
const injections = generateInjections(sfc).files;
const sfcTm = await new Registry({
  onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new OnigScanner(p), createOnigString: (s: string) => new OnigString(s) }),
  loadGrammar: async (sn: string) => {
    if (sn === 'text.sfc') return parseRawGrammar(JSON.stringify(generateTmLanguage(sfc)), 'sfc.json');
    if (sn === 'text.html.basic') return parseRawGrammar(readFileSync('html.tmLanguage.json', 'utf8'), 'html.json');
    const inj = injections.find(i => i.scopeName === sn);
    return inj || stubs[sn] ? parseRawGrammar(JSON.stringify(inj ?? stubs[sn]), sn + '.json') : null;
  },
  getInjections: (sn: string) => sn === 'text.sfc' ? injections.map(i => i.scopeName) : undefined,
}).loadGrammar('text.sfc');
const sfcScopes = (src: string, text: string, nth = 0) => { let i = -1; for (let k = 0; k <= nth; k++) i = src.indexOf(text, i + 1); return chainAt(tokenize(sfcTm!, src), i); };
// A root block whose body is MARKUP (root.rawText `unlessAttribute`: a `tpl` without `lang`): drawn by the grammar's
// own patterns under the embed's scope, ending at its MATCHING close: a nested `<tpl …>` does not end it, and the text
// after the nested close (`y`) is still the body. A `lang` dialect body and a longer name (`<tpl-x>`) do not nest.
{
  const inBody = (src: string, text: string) => sfcScopes(src, text).includes('text.html.basic');
  embedCheck('markup body: text after a nested `<tpl a="1">…</tpl>` is still the block body',
    inBody('<tpl>\n<div>\n<tpl a="1">x</tpl>\n<p>y</p>\n</div>\n</tpl>', 'y'));
  embedCheck('markup body: text after a nested `<tpl v-if>` / `<tpl @go>` (directives) over lines is still the body',
    inBody('<tpl>\n<tpl v-if>\n<tpl @go="a">\nx\n</tpl>\n</tpl>\n<p>y</p>\n</tpl>', 'y'));
  embedCheck('markup body: same with the nested start tag over two lines and the root start tag over two lines',
    inBody('<tpl\n class="r">\n<tpl\n a="1">x</tpl>\n<p>y</p>\n</tpl>', 'y'));
  embedCheck('markup body: a self-closing nested `<tpl a />` opens no level', !inBody('<tpl>\n<tpl a />\n</tpl>\n<p>y</p>', 'y'));
  embedCheck('markup body: `<tpl-x>` is another element', !inBody('<tpl>\n<tpl-x>\n</tpl>\n<p>y</p>', 'y'));
  embedCheck('markup body: `lang=""` and `lang="html"` keep the markup body', inBody('<tpl lang="">\n<tpl>\n</tpl>\n<p>y</p>\n</tpl>', 'y') && inBody('<tpl lang=\'html\'>\n<tpl>\n</tpl>\n<p>y</p>\n</tpl>', 'y'));
  embedCheck('markup body: a `lang` dialect body ends at the first close', !inBody('<tpl lang="raw">\n<tpl>\n</tpl>\n<p>y</p>', 'y'));
  // a capitalised tag is an ordinary tag of the body (no option names it): `<Div />` is not HTML's `<div>`, `<Input>` not void
  const tagEnd = (src: string, text: string, nth = 0) => sfcScopes(src, text, nth);
  const cap = '<tpl>\n<div>\n<Div @go="a" />\n<Input></Input>\n</div>\n</tpl>';
  embedCheck('markup body: `<Div …/>` is a tag of the body (`entity.name.tag.html`), nothing flagged', tagEnd(cap, 'Div').includes('entity.name.tag.html') && !tagEnd(cap, 'Div').some(x => x.startsWith('invalid')));
  embedCheck('markup body: its `/>` is the tag end', tagEnd(cap, '/>').includes('punctuation.definition.tag.end.html'));
  embedCheck('markup body: `<Input></Input>`: both tags are tags of the body, the close is no stray',
    tagEnd(cap, 'Input').includes('entity.name.tag.html') && tagEnd(cap, 'Input', 1).includes('entity.name.tag.html') && tagEnd(cap, '</', 0).includes('punctuation.definition.tag.begin.html'));
  // the body's directives are this grammar's (the injection excludes the body): each scope once on the stack
  const once = (src: string, text: string, scope: string) => sfcScopes(src, text).filter(x => x === scope).length === 1;
  embedCheck('markup body: a directive applies in it, drawn once', once(cap, '@', 'punctuation.shorthand.dir.sfc') && once(cap, 'go', directiveScope));
  // a `lang` no dialect lists: read raw (up to the first close), but in the markup body's language, so drawn as the body
  // (the editor's grammar of that scope would be out of the injections' reach)
  embedCheck('markup body: an unlisted `lang` body is drawn by the body patterns (over lines, on one line, start tag over lines)',
    ['<tpl lang="zzz">\n<Div @go="a" />\n</tpl>', '<tpl lang="zzz"><Div @go="a" /></tpl>', '<tpl\n lang="zzz">\n<Div @go="a" />\n</tpl>']
      .every(src => once(src, '@', 'punctuation.shorthand.dir.sfc') && once(src, 'go', directiveScope)));
  // the injections are excluded from that body only: a custom block's embedded HTML (the '*' `html` dialect, the same
  // scope) is a foreign host they reach
  embedCheck('markup body: the injections reach a custom block\'s embedded HTML of the body\'s scope',
    once('<blk lang="html">\n<div @go="a"></div>\n</blk>', '@', 'punctuation.shorthand.dir.sfc'));
  // a `<tpl>` inside a `scr` block's string is the script's text, and a block after it is still a block
  const scr = '<scr>\'<tpl></tpl>\'</scr>\n<tpl>\n<p>y</p>\n</tpl>';
  embedCheck('markup body: `<tpl>` in a `scr` string is script text', !sfcScopes(scr, 'tpl').some(x => x.startsWith('entity.name.tag')) && inBody(scr, 'y'));
}
// A block's default embed applies only to a start tag that does not select a DECLARED dialect. A dialect
// whose grammar the editor lacks (`gone`: nothing resolves `source.gone`) leaves its body plain, not drawn
// as the default (TextMate drops a region whose only pattern is an unresolvable include, so the default
// region would otherwise take the start tag). No `lang`, an unlisted value and a quoted/unquoted variant
// that no dialect rule claims keep the default.
{
  const inDefault = (src: string, text: string, scope: string) => sfcScopes(src, text).includes(scope);
  for (const [shape, open] of [['one-line start tag', '<tpl lang="gone">'], ['multi-line start tag', '<tpl\n lang="gone">']])
    embedCheck(`dialect without a grammar (${shape}): the body is not the default embed`, !inDefault(`${open}\n<p>y</p>\n</tpl>`, 'y', 'text.html.basic'));
  embedCheck('dialect without a grammar (forceClose body): the body is not the default embed', !inDefault('<scr lang="gone">\nfoo\n</scr>', 'foo', 'variable.expr'));
  embedCheck('dialect without a grammar: a single-line block is not the default embed either', !inDefault('<scr lang="gone">foo</scr>', 'foo', 'variable.expr'));
  embedCheck('default embed: no `lang` attribute', inDefault('<scr>\nfoo\n</scr>', 'foo', 'variable.expr') && inDefault('<tpl>\n<p>y</p>\n</tpl>', 'y', 'text.html.basic'));
  embedCheck('default embed: an unlisted `lang` value', inDefault('<scr lang="zzz">\nfoo\n</scr>', 'foo', 'variable.expr') && inDefault('<tpl lang="zzz">\n<p>y</p>\n</tpl>', 'y', 'text.html.basic'));
  // the body stays INSIDE the block's region: a `<` and a tag-looking line in it are text, the block ends at its own close
  for (const [shape, src] of [
    ['raw block, forceClose', '<scr lang="gone">\na < b "<tpl>"\n<qq lang="x">\n</scr>\nafter'],
    ['raw block, nesting default tag', '<tpl lang="gone">\na < b "<scr>"\n<qq lang="x">\n</tpl>\nafter'],
    ['raw block, multi-line start tag', '<tpl\n lang="gone">\na < b "<scr>"\n<qq lang="x">\n</tpl>\nafter'],
    ['custom block', '<blk lang="cgone">\na < b "<tpl>"\n<qq lang="x">\n</blk>\nafter'],
  ]) {
    const t = sfcScopes(src, 'qq');
    embedCheck(`dialect without a grammar (${shape}): a tag-looking body line is no tag`, !t.some(x => x.startsWith('entity.name.tag') || x.startsWith('meta.tag')));
    embedCheck(`dialect without a grammar (${shape}): the block ends at its own close (what follows is the host's)`, !sfcScopes(src, 'after').some(x => x.startsWith('meta.') && !x.startsWith('meta.tag')));
  }
  // a root block of any tag that no `lang` value selects: raw, its body the '*' entry's `language`; a void name and a
  // self-closed start tag open no block (the lexer's root list), so the next line's tag is a tag
  const custom = '<blk a="1">\n<qq lang="x">\n</blk>\nafter';
  embedCheck('custom block without a listed `lang`: the body is raw (the \'*\' default), the block ends at its close',
    inDefault(custom, 'qq', 'source.raw') && !sfcScopes(custom, 'qq').some(x => x.startsWith('entity.name.tag')) && !sfcScopes(custom, 'after').some(x => x.startsWith('meta.')));
  embedCheck('a void name or a self-closed start tag at the root opens no block',
    ['<br>\n<qq>', '<blk/>\n<qq>', '<blk lang="yamlish" />\n<qq>'].every(src => sfcScopes(src, 'qq').some(x => x.startsWith('entity.name.tag'))));
  // a custom block in a language that leaves a region open at the close (pugish's `div(`): it ends at its own close tag, on one
  // line, over lines, with the start tag across lines, and when another element's close is in it
  for (const [shape, src] of [
    ['over lines', '<blk lang="pugish">\ndiv(\n</blk>\nafter'], ['on one line', '<blk lang="pugish">div(</blk>\nafter'],
    ['close on a line with content', '<blk lang="pugish">\ndiv(\nx</blk>\nafter'], ['`>` of the close on the next line', '<blk lang="pugish">\ndiv(\n</blk\n>\nafter'],
    ['start tag across lines', '<blk\n lang="pugish"\n>\ndiv(\n</blk>\nafter'],
  ])
    embedCheck(`custom block, forceClose (${shape}): its language, and nothing after its close`,
      sfcScopes(src, 'div').includes('text.pugish') && !sfcScopes(src, 'after').some(x => x.startsWith('meta.') || x === 'text.pugish') && sfcScopes(src, 'blk', 1).includes('entity.name.tag.blk.sfc'));
  embedCheck('custom block, forceClose: another element\'s close tag does not end it', sfcScopes('<blk lang="pugish">\n</qq>\ndiv(\n</blk>\nafter', 'div').includes('text.pugish'));
  // ... and a named tag that reads the `lang` value itself, or whose default is that language, keeps its own rules
  embedCheck('custom block languages: a named tag\'s own `lang` value is its own', sfcScopes('<tpl lang="pugish">\ndiv(\n</tpl>', 'div').includes('meta.tpl.sfc'));
  embedCheck('custom block languages: a named tag\'s own default is its own', sfcScopes('<scr lang="exprish">\nfoo\n</scr>', 'foo').includes('meta.scr.sfc'));
  embedCheck('default embed: other attributes around no `lang`', inDefault('<scr a="b" c>\nfoo\n</scr>', 'foo', 'variable.expr'));
  embedCheck('default embed: a `>` inside another attribute\'s value does not hide a following dialect', !inDefault('<scr a="x>y" lang="gone">\nfoo\n</scr>', 'foo', 'variable.expr'));
}
// Injected directives in a host whose attributes are a `(a, b)` list (the injection's host.attributeDelimiters):
// a directive right after `(` or `,` is recognised and ends before `,` / `)`.
{
  const src = '<tpl lang="pugish">\ndiv(@go="a",v-if)\n</tpl>';
  embedCheck('attributeDelimiters: `@` right after `(` is the directive shorthand', sfcScopes(src, '@').includes('punctuation.shorthand.dir.sfc'));
  embedCheck('attributeDelimiters: `v-if` right after `,` and before `)` is the control directive', sfcScopes(src, 'v-if').includes('keyword.control.dir.sfc'));
}
// An attribute whose value embeds a language, in the markup body's tags.
embedCheck('attribute embed: `css="color: red"` in the template body embeds its language',
  sfcScopes('<tpl>\n<div css="color: red"></div>\n</tpl>', 'color').includes('source.cssish'));
// A directive's value over several lines whose expression is still open (`[[`) at the closing quote (`forceClose`).
{
  const src = '<tpl>\n<i @go="\n [[ qa\n" b="after"></i>\n</tpl>';
  embedCheck('directive value, forceClose: an expression left open ends with the value',
    sfcScopes(src, 'qa').includes('meta.open.expr') && !sfcScopes(src, 'after').includes('meta.open.expr') && sfcScopes(src, 'after').some(x => x.startsWith('string.quoted')));
}
// A raw-text element in the markup body has its own token's embeds: a block's `lang` dialects do not follow it there.
{
  const src = '<tpl>\n<sty lang="scssish">\nqa\n</sty>\n<sty lang="scssish">qb</sty>\n</tpl>\n<sty lang="scssish">\nqc\n</sty>';
  embedCheck('raw-text element in the markup body: `lang` selects no dialect (the default language, over lines and on one line)',
    ['qa', 'qb'].every(t => sfcScopes(src, t).includes('source.cssish') && !sfcScopes(src, t).includes('source.scssish')));
  embedCheck('a root block: `lang` selects its dialect', sfcScopes(src, 'qc').includes('source.scssish'));
  // a `type` value that selects this document's own markup: the markup body's rules draw it (its directives, once), on one
  // line, over lines and with the start tag across lines; its close ends it and the markup body goes on after it
  const own = (open: string, body: string) => `<tpl>\n${open}${body}</scr>\n<p>{{ y }}</p>\n</tpl>`;
  const dir = (src: string) => sfcScopes(src, '@').filter(x => x === 'punctuation.shorthand.dir.sfc').length === 1 && sfcScopes(src, '@').includes('meta.embedded.block.html');
  embedCheck('raw-text element in the markup body: a `type` selecting the own markup is drawn by the body\'s rules and ends at its close',
    [['<scr type="tmpl">', '<i @go="a"></i>'], ['<scr type="tmpl">', '\n<i @go="a"></i>\n'], ['<scr\n type="tmpl">', '\n<i @go="a"></i>\n']]
      .every(([open, body]) => dir(own(open, body)) && sfcScopes(own(open, body), '<p>').includes('text.html.basic') && !sfcScopes(own(open, body), '<p>').includes('meta.embedded.block.html')));
}
// The block tag's attributes are the inherited markup's (attributeLanguage: html.ts declares 'html').
embedCheck('attributeLanguage: a block tag\'s attribute value is `string.quoted.double.html` in the dialect',
  sfcScopes('<tpl lang="raw">\n</tpl>', 'raw').includes('string.quoted.double.html'));
// Tag-name scopes (`highlight.tagName`, `root.highlight.tagName`): a block's name is in its scope, in every rule that
// draws a root tag; in the `tpl` body a nested `tpl` is the grammar's own tag (`.sfc`), `div` html's.
{
  const src = '<sty lang="scssish">qa</sty>\n<sty lang="scssish">\nqb\n</sty>\n<cb lang="yamlish">qc</cb>\n<tpl>\n<tpl v-if="x"><div></div></tpl>\n</tpl>';
  const name = (text: string, nth: number) => sfcScopes(src, text, nth).at(-1);
  // a dialect's rule has one more capture group (the `lang` quote) before the close tag's name
  embedCheck('root tag names: a block\'s open and close names hold its name (a dialect rule, one line and over lines; a custom block)',
    [0, 1, 2, 3].every(n => name('sty', n) === 'entity.name.tag.sty.sfc') && [0, 1].every(n => name('cb', n) === 'entity.name.tag.cb.sfc'));
  embedCheck('region tag names: a nested `tpl` is the grammar\'s own (name and punctuation), `div` the markup\'s',
    name('tpl', 1) === 'entity.name.tag.tpl.sfc' && sfcScopes(src, '<tpl v-if').at(-1) === 'punctuation.definition.tag.begin.sfc'
    && name('div', 0) === 'entity.name.tag.html' && sfcScopes(src, '<div').at(-1) === 'punctuation.definition.tag.begin.html');
}
// A content embed's `head` on the top-level comment: a comment that begins with it is the embed's language after it, the
// head's pieces in their scopes; another top-level comment and a comment in the `tpl` body stay plain.
{
  const src = '<!-- @key a -->\n<!-- note a -->\n<tpl>\n<!-- @key a -->\n</tpl>';
  const at = (nth: number) => sfcScopes(src, 'a', nth);
  embedCheck('comment head: `@` and the name in their scopes, the rest the embed\'s language',
    sfcScopes(src, '@').includes('punctuation.definition.option.sfc') && sfcScopes(src, 'key').includes('keyword.other.option.sfc') && at(0).includes('variable.expr'));
  embedCheck('comment head: a comment without the head, and a comment in the markup body, are plain',
    !at(1).includes('variable.expr') && !at(2).includes('variable.expr') && at(2).includes('comment.block.html'));
}
// An attribute embed's `valueScope` is over its value, the quotes and the content, on one line and over lines.
{
  const src = '<scr generic="T extends U">\n</scr>\n<scr generic="T,\n U">\n</scr>';
  const value = (text: string, nth = 0) => sfcScopes(src, text, nth).includes('meta.type.parameters.html');
  embedCheck('attribute embed valueScope: over the quotes and the content of a one-line and a multi-line value',
    value('"T') && value('T e') && value('U"') && value('"', 1) && value('"T,') && value('U"', 1) && value('"', 3) && !value('generic'));
}
// A `valueScope` that is the content's own scope (`css`: `source.cssish`) is over the quotes too, and in the content's stack
// once, on one line and over lines.
{
  const src = '<tpl>\n<div css="color: red"></div>\n<div css="color:\n red"></div>\n</tpl>';
  const n = (text: string, nth = 0) => sfcScopes(src, text, nth).filter(x => x === 'source.cssish').length;
  embedCheck('attribute embed valueScope equal to its language: the quotes are in it, the content in it once',
    n('"c') === 1 && n('"></') === 1 && n('color') === 1 && n('"', 2) === 1 && n('color', 1) === 1 && n('red', 1) === 1 && n('"', 3) === 1);
}
// A comment's scope at the top level is the entry rule's contextual one (`comment.block.sfc`), its delimiters in that
// language; in the `tpl` body it is the comment token's, html's.
{
  const src = '<!-- a -->\n<tpl>\n<!-- b -->\n</tpl>\n<!--\nc\n-->';
  embedCheck('root comment: the entry rule\'s contextual scope at the top level, the token\'s in the markup body',
    sfcScopes(src, '<!--').join(' ').endsWith('comment.block.sfc punctuation.definition.comment.sfc') && sfcScopes(src, ' a').at(-1) === 'comment.block.sfc'
    && sfcScopes(src, 'c').at(-1) === 'comment.block.sfc'
    && sfcScopes(src, '<!--', 1).join(' ').endsWith('comment.block.html punctuation.definition.comment.html') && sfcScopes(src, ' b').at(-1) === 'comment.block.html');
}
// A directive's argument may contain the argument separator, and modifiers follow (the rules' `:` / `.` parts).
{
  const src = '<tpl>\n<div v-a:b:c.d="x" @e.f></div>\n</tpl>';
  embedCheck('argument: the second argument part `c` of `v-a:b:c` is the argument', sfcScopes(src, 'c').includes(directiveScope));
  embedCheck('modifier: `d` of `v-a:b:c.d` and `f` of `@e.f` are modifiers', sfcScopes(src, 'd', 1).includes(directiveScope) && sfcScopes(src, 'f').includes(directiveScope));
  embedCheck('modifier: the `.` of a modifier is the separator', sfcScopes(src, '.').includes(dirPunct));
}

// The pieces of an element on different lines: each element ends at its own end tag (as the parser reads it), and what
// follows is the host's.
{
  // a start tag across lines with the body and the close on the `>` line: the body is bounded at the close even when the
  // embedded language leaves a construct open there (a JS block comment; the raw text ends at `</script` all the same)
  const toks = embedToks('<script\n type="module">a /* c</script>\n<p>y</p>');
  embedCheck('start tag across lines, body and close on the `>` line: the close and the next tag are HTML, outside source.js',
    !!findTok(toks, 'p', s => s.includes('entity.name.tag') && !s.includes('source.js')));
  const outside = (src: string) => !sfcScopes(src, 'after').some(x => x.startsWith('meta.') || x === 'text.html.basic');
  // a close tag whose `>` is on a later line ends its element: a raw block with a start tag across lines, a custom block, a
  // nested markup tag of the block's own name (the enclosing block still ends at its own close)
  embedCheck('close tag `>` on the next line: a raw block whose start tag is across lines ends', outside('<sty\n a="1">\nqa\n</sty\n>\nafter'));
  embedCheck('close tag `>` on the next line: a custom block ends', outside('<blk a="1">\nqq\n</blk\n>\nafter'));
  embedCheck('close tag `>` on the next line: a nested `<tpl>` ends, and the block after it',
    outside('<tpl>\n<tpl a="1">x</tpl\n>\n</tpl>\nafter') && outside('<tpl>\n<tpl a="1">\n<i />\n</tpl\n  >\n<tpl />\n</tpl>\nafter'));
  // the content before the close on its line, after a body over lines, is the body's language
  embedCheck('start tag across lines: the content before the close on its line is the body\'s language',
    sfcScopes('<sty\n a="1">\nqa\nqb</sty>', 'qb').includes('source.cssish') && sfcScopes('<scr\n a="1">\nqa\nqb</scr>', 'qb').includes('variable.expr'));
  // a body bounded by a lookahead end (an embed that cannot hold the close) draws the close's line in the state the earlier
  // lines left, whatever the start tag's shape: a `{` opened on a line before is still open there
  embedCheck('a lookahead-end body: the close line keeps the state of earlier lines (start tag on one line, across lines, a dialect)',
    ['<sty a="1">', '<sty\n a="1">', '<sty\n lang="scssish">'].every(open => sfcScopes(`${open}\n.b {\nqa }</sty>\nafter`, 'qa').includes('meta.block.cssish')
      && outside(`${open}\n.b {\nqa }</sty>\nafter`)));
  // a dialect whose language can hold the close mid-line is a force-close body (its entry's verdict), beside its tag's
  // lookahead-end default: the element ends at the close's line though the dialect's region is open there
  embedCheck('a force-close dialect of a lookahead-end tag ends at the close (start tag on one line, across lines)',
    ['<tpl lang="pugish">', '<tpl\n lang="pugish">'].every(open => outside(`${open}\ndiv(\nqq</tpl>\nafter`)));
  // a block of any tag (the '*' entry) ends at its own close: on one line though its language opens a construct before the
  // close; with the start tag across lines in its `lang`'s language (the close line in the state earlier lines left, a
  // close on the `>` line), or raw in the '*' default (a tag-looking line in it is no tag)
  const yaml = (src: string, text: string) => sfcScopes(src, text).includes('source.yamlish');
  embedCheck('custom block on one line: a construct its language opens before the close does not hold the close', outside('<cb lang="yamlish">{ qa</cb>\nafter'));
  embedCheck('custom block, start tag across lines: the body is its `lang`\'s language and keeps state to the close line, which ends it',
    yaml('<cb\n lang="yamlish">\n{ qa\nqb }</cb>\nafter', 'qb') && sfcScopes('<cb\n lang="yamlish">\n{ qa\nqb }</cb>\nafter', 'qb').includes('meta.flow.yamlish')
    && outside('<cb\n lang="yamlish">\n{ qa\nqb }</cb>\nafter') && yaml('<cb\n lang="yamlish">{ qa</cb>\nafter', 'qa') && outside('<cb\n lang="yamlish">{ qa</cb>\nafter'));
  embedCheck('custom block without a listed `lang`, start tag across lines: the body is raw (the \'*\' default), the block ends at its close',
    sfcScopes('<blk\n a="1">\n<qq lang="x">\n</blk>\nafter', 'qq').includes('source.raw') && !sfcScopes('<blk\n a="1">\n<qq lang="x">\n</blk>\nafter', 'qq').some(x => x.startsWith('entity.name.tag'))
    && outside('<blk\n a="1">\n<qq lang="x">\n</blk>\nafter'));
  // a body that shares its line with the close is captured (the close bounds it), and read as a body begun there: a
  // construct anchored at the body's start (`\G`) holds on the start tag's line, and one anchored at the line start (`^`)
  // on a close line, indentation included
  const sect = (src: string, l: string) => sfcScopes(src, 'qh').includes(`entity.name.section.${l}`) && outside(src);
  embedCheck('a body on its start tag\'s line, up to the close: a construct anchored at its start holds (custom block, start tag across lines, named block)',
    sect('<cb lang="yamlish"># qh</cb>\nafter', 'yamlish') && sect('<cb\n lang="yamlish"># qh</cb>\nafter', 'yamlish') && sect('<sty lang="scssish"># qh</sty>\nafter', 'scssish'));
  embedCheck('a force-close body\'s close line: a construct anchored at the line start holds, indentation included (start tag on one line, across lines)',
    sfcScopes('<scr>\na\n  :: b</scr>\nafter', '::').includes('keyword.line.expr') && outside('<scr>\na\n  :: b</scr>\nafter')
    && sfcScopes('<tpl\n lang="pugish">\nqa(x)\n  qb(y)</tpl>\nafter', 'qb').includes('meta.tag.other.pugish') && outside('<tpl\n lang="pugish">\nqa(x)\n  qb(y)</tpl>\nafter'));
  // a self-closed start tag at the root opens no block, whatever line its `/>` is on
  embedCheck('a self-closed start tag across lines at the root opens no block (a custom block, a raw block)',
    ['<blk\n a="1" />\n<qq>', '<scr\n a="1" />\n<qq>', '<cb\n lang="yamlish"\n/>\n<qq>'].every(src => sfcScopes(src, 'qq').some(x => x.startsWith('entity.name.tag'))));
}

// An unquoted `lang` value is a value: it selects the dialect like a quoted one (and the default does not take it), in a
// block on one line, over lines, with the start tag across lines, a custom block and a markup tag's raw body; a longer
// value does not.
{
  const has = (src: string, text: string, scope: string) => sfcScopes(src, text).includes(scope);
  embedCheck('unquoted `lang`: selects the dialect (block over lines, on one line, start tag across lines)',
    has('<sty lang=scssish>\nqa\n</sty>', 'qa', 'source.scssish') && has('<sty lang=scssish>qb</sty>', 'qb', 'source.scssish')
    && has('<sty\n lang=scssish>\nqc\n</sty>', 'qc', 'source.scssish') && has('<sty\n lang=scssish>qd</sty>', 'qd', 'source.scssish'));
  embedCheck('unquoted `lang`: selects a custom block\'s language and a markup tag\'s raw dialect',
    has('<cb lang=yamlish>\nqe\n</cb>', 'qe', 'source.yamlish') && has('<tpl lang=raw>\nqf\n</tpl>', 'qf', 'source.raw'));
  embedCheck('unquoted `lang`: a dialect without a grammar is not the default embed; a longer value is the default',
    !has('<scr lang=gone>\nfoo\n</scr>', 'foo', 'variable.expr') && has('<sty lang=scssishx>\nqa\n</sty>', 'qa', 'source.cssish'));
  // only an attribute whose whole name is `lang` selects (Vue reads no other): a name ending in `-lang` / `:lang` keeps the
  // default, in a block over lines, on one line, with the start tag across lines, and a custom block
  embedCheck('a longer attribute name ending in `lang` (`data-lang`, `:lang`, `v-bind:lang`, `xml:lang`) selects no dialect',
    ['data-lang', ':lang', 'v-bind:lang', 'xml:lang'].every(n => has(`<sty ${n}="scssish">\nqa\n</sty>`, 'qa', 'source.cssish')
      && has(`<sty ${n}="scssish">qa</sty>`, 'qa', 'source.cssish') && has(`<sty\n ${n}="scssish">\nqa\n</sty>`, 'qa', 'source.cssish')
      && has(`<cb ${n}="yamlish">\nqa\n</cb>`, 'qa', 'source.raw')));
}

// Where a markup tag's raw default (an unlisted `lang`, drawn by the body patterns) meets the two above: an unquoted
// unlisted value is the raw default, an unquoted listed one its dialect; over lines its close-line content is the body's,
// and a close whose `>` is on the next line ends it.
{
  const dir = (src: string) => sfcScopes(src, '@').filter(x => x === 'punctuation.shorthand.dir.sfc').length === 1;
  embedCheck('markup tag, unquoted `lang`: an unlisted value is drawn by the body patterns, a listed one is its dialect',
    dir('<tpl lang=zzz>\n<Div @go="a" />\n</tpl>') && dir('<tpl\n lang=zzz><Div @go="a" /></tpl>') && sfcScopes('<tpl lang=pugish>\nqa\n</tpl>', 'qa').includes('text.pugish'));
  const src = '<tpl\n lang="zzz">\n<i />\n<Div @go="a" /></tpl\n>\nafter';
  embedCheck('markup tag, unlisted `lang`, start tag across lines: the close line\'s content is the body, a deferred `>` ends it',
    dir(src) && !sfcScopes(src, 'after').some(x => x.startsWith('meta.') || x === 'text.html.basic'));
}

console.log(`  ${embedChecks} <script>-embed / block checks · ${embedChecks - embedFails.length} ok`);

if (wrong || embedFails.length) {
  if (wrong) console.error(`\n  RAW-TEXT-CASE REGRESSION — mixed-case raw-text element tokenised as markup: ${fails.join(' · ')}`);
  if (embedFails.length) console.error(`\n  <script> EMBED REGRESSION: ${embedFails.join(' · ')}`);
  process.exit(1);
}
console.log('  ✓ every raw-text element (all casings) keeps its body raw (no invented tag) and its close name a tag — matching the lexer\'s case fold; a <script> body is Monogram\'s JS.');
