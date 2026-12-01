// PROBE step B check: tokenize directive attributes in Monogram's HTML (text.html.basic, the host)
// with (1) TODAY's injection, built by gen-textmate from `markup.inject.directives` (vue.monogram.ts's
// values), and (2) the injection DERIVED from probe/vue-template.grammar.ts's `Directive` rule.
// Prints, per sample, the per-character scope chains where the two differ.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vsctm from 'vscode-textmate';
import onig from 'vscode-oniguruma';
import html from '../html.ts';
import { generateTmLanguage } from '../src/editor/gen-textmate.ts';
import { deriveAttributeInjection } from './derive-tm.ts';
const probe = (await import('./vue-template.grammar.ts')).default;
const { INITIAL, Registry, parseRawGrammar } = vsctm;
const require = createRequire(import.meta.url);
await onig.loadWASM(readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm')));

const exprEmbed = 'source.ts.embedded.html.vue', exprInclude = 'source.ts#expression';
const nameScope = 'entity.other.attribute-name.html.vue', eqScope = 'punctuation.separator.key-value.html.vue';
// TODAY: the directive part of vue.monogram.ts's `inject` (control directives left out: not the construct).
const todayGrammar = { ...html, name: 'vue', scopeName: 'text.html.vue', markup: { ...html.markup!, inject: { exprEmbed, exprInclude, directives: {
  scopeName: 'vue.directives', repoKey: 'vue-directives', selector: [{ scope: 'meta.tag' }], control: [],
  shorthand: [
    { char: ':', scope: 'punctuation.attribute-shorthand.bind.html.vue' }, { char: '.', scope: 'punctuation.attribute-shorthand.bind.html.vue' },
    { char: '@', scope: 'punctuation.attribute-shorthand.event.html.vue' }, { char: '#', scope: 'punctuation.attribute-shorthand.slot.html.vue' }],
  prefix: 'v-', argumentSeparator: ':', modifier: '.', attributeDelimiters: ['(', ',', ')'], nameScope, eqScope,
  valueString: { begin: 'punctuation.definition.string.begin.html.vue', end: 'punctuation.definition.string.end.html.vue' },
} } } } as any;
const today = generateTmLanguage(todayGrammar).repository['vue-directives'];
const derived = deriveAttributeInjection(probe, {
  rule: 'Directive',
  embeds: [{ token: 'AttrValue', within: 'Directive', scope: exprEmbed, include: exprInclude },
           { token: 'DynArg', within: 'DirArg', scope: exprEmbed, include: exprInclude }],
  hostDelimiters: ['(', ',', ')'], scopeSuffix: 'html.vue',
});
if (process.argv.includes('--dump')) { console.log(JSON.stringify({ today, derived }, null, 1)); process.exit(0); }

const injection = (body: unknown) => ({ scopeName: 'vue.directives', injectionSelector: `L:meta.tag -${exprEmbed}`, patterns: [{ include: '#d' }], repository: { d: body } });
const load = (body: unknown) => new Registry({
  onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new onig.OnigScanner(p), createOnigString: (s: string) => new onig.OnigString(s) }),
  loadGrammar: async (sn: string) =>
    sn === 'text.html.basic' ? parseRawGrammar(readFileSync('html.tmLanguage.json', 'utf8'), 'html.json')
    : sn === 'source.ts' ? parseRawGrammar(readFileSync('typescript.tmLanguage.json', 'utf8'), 'ts.json')
    : sn === 'vue.directives' ? parseRawGrammar(JSON.stringify(injection(body)), 'inj.json') : null,
  getInjections: (sn: string) => sn === 'text.html.basic' ? ['vue.directives'] : undefined,
}).loadGrammar('text.html.basic');
const [gT, gD] = await Promise.all([load(today), load(derived)]);
const chars = (g: vsctm.IGrammar, src: string): string[] => {
  const out: string[] = []; let st = INITIAL; let base = 0;
  for (const line of src.split('\n')) {
    const r = g.tokenizeLine(line, st);
    for (const t of r.tokens) for (let i = t.startIndex; i < t.endIndex; i++) out[base + i] = t.scopes.slice(1).join(' ');
    st = r.ruleStack; base += line.length + 1;
  }
  return out;
};
const samples = [
  '<div @update:show.once="open = $event"></div>',
  '<div v-model:title.trim="title"></div>',
  '<div :[key]="v"></div>',
  '<div v-on:click.stop.prevent="go(1)" :xlink:href="u" .prop="p" #item="{ a }"></div>',
  '<div @click = "x" v-model="y" class="c"></div>',
  '<div v-for="item in\n  items" :a="b"></div>',
  '<div\n  @click="x"\n  v-else\n  :a.b>',
  '<div data-v-x="1" a:b="2" @c.d #e v-f:g></div>',
  '<div :a="x as T" :style="{ a: 1 }"></div>',
];
let diffs = 0;
for (const src of samples) {
  const a = chars(gT!, src), b = chars(gD!, src);
  const bad: string[] = [];
  for (let i = 0; i < src.length; i++) if (src[i] !== '\n' && a[i] !== b[i]) bad.push(`  @${i} '${src[i]}'\n    today:   ${a[i]}\n    derived: ${b[i]}`);
  diffs += bad.length;
  console.log(`${bad.length ? 'DIFF' : 'same'} ${JSON.stringify(src)}${bad.length ? '\n' + bad.slice(0, 6).join('\n') : ''}`);
  if (process.argv.includes('-v')) for (let i = 0; i < src.length; i++) console.log(`   ${JSON.stringify(src[i])} ${b[i]}`);
}
console.log(`characters whose scope chain differs: ${diffs}`);
