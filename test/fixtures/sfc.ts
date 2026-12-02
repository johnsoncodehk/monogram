// An SFC-shaped markup on html.ts's pieces, for the highlighter options no repository grammar
// declares (Vue's grammar, in vuejs/language-tools, does): a `tpl` block whose body is HTML (or, with
// `lang="pugish"`, a stub template language whose tags are `name(attr, attr)`), a force-close `scr`
// block, a `sty` block with dialects, custom blocks, an attribute embed tokenized by an explicit
// pattern list, directives injected, and a `contributes` manifest. It states every kind of embed
// that `vue.monogram.ts` states. Read by test/raw-text-case-sites.ts.
import grammar from '../../html.ts';
import { range, seq, star } from '../../src/api.ts';
import type { Grammar } from '../../src/grammar/types.ts';

export const directiveScope = 'entity.other.attribute-name.dir', dirPunct = 'punctuation.separator.dir';
const sfc: Grammar = { ...grammar, name: 'sfc', scopeName: 'text.sfc', elements: { ...grammar.elements!,
  rawText: [{ tags: ['tpl', 'scr', 'sty'], token: 'RawText', ignoreCase: true, ignoreSelfClose: true, embed: { tpl: { default: 'text.html.basic', lang: { raw: 'source.raw', pugish: 'text.pugish', gone: 'source.gone' }, nests: true,
    componentName: seq(range('A', 'Z'), star(range('a', 'z'))) },
    // a force-close block (begin/while body) whose default is `source.expr`; `gone` is a declared dialect whose grammar is absent
    scr: { default: 'source.expr', lang: { gone: 'source.gone' }, forceClose: true },
    // a lookahead-end block with dialects (Vue's `<style lang="scss">`)
    sty: { default: 'source.cssish', lang: { scssish: 'source.scssish' } } } }] },
  markup: { ...grammar.markup!,
  // an attribute whose value is tokenized by an explicit pattern list (Vue's `generic="…"`)
  attributeEmbed: [...grammar.markup!.attributeEmbed!, { namePattern: 'generic', embed: 'source.expr',
    valuePatterns: [{ include: 'source.expr#comment' }, { name: 'storage.modifier.expr', match: '\\b(extends|in|out)\\b' }, { include: 'source.expr' }] }],
  customBlockEmbed: { cgone: 'source.cgone', yamlish: 'source.yamlish' },   // `cgone`: a custom-block dialect whose grammar is absent
  inject: { exprEmbed: 'source.expr.embedded', exprInclude: 'source.expr', directives: {
    scopeName: 'sfc.directives', repoKey: 'sfc-directives', selector: [{ scope: 'meta.tag' }],
    control: [{ match: 'v-if', scope: 'keyword.control.dir' }], shorthand: [{ char: '@', scope: 'punctuation.shorthand.dir' }],
    prefix: 'v-', nameScope: directiveScope, eqScope: dirPunct, attributeDelimiters: ['(', ',', ')'], argumentSeparator: ':', modifier: '.',
    attributeEmbed: [{ namePattern: 'css', embed: 'source.cssish' }] } } },
  manifest: { extensions: ['.sfc'], injectTo: ['text.sfc'], embeddedLanguages: { 'source.expr': 'javascript', 'source.cssish': 'css' } } };
export default sfc;
