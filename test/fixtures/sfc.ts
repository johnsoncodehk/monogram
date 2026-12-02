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
  rawText: [{ tags: ['tpl', 'scr', 'sty'], token: 'RawText', ignoreCase: true, ignoreSelfClose: true }],
  // every top-level block is raw text (the custom blocks the `tag: '*'` embed selects a language for)
  root: { rawText: [{ tags: '*', token: 'RawText' }] } },
  embeds: [
    // the `on*` / `style` attribute embeds the markup inherits from html.ts
    ...grammar.embeds!.filter(e => e.when),
    // an attribute whose value is tokenized by an explicit pattern list (Vue's `generic="…"`)
    { token: 'AttrValue', when: { sibling: 'AttrName', text: 'generic' }, language: 'source.expr',
      valuePatterns: [{ include: 'source.expr#comment' }, { name: 'storage.modifier.expr', match: '\\b(extends|in|out)\\b' }, { include: 'source.expr' }] },
    { token: 'RawText', tag: ['tpl'], language: 'text.html.basic', lang: { raw: 'source.raw', pugish: 'text.pugish', gone: 'source.gone' } },
    // a force-close block (begin/while body) whose default is `source.expr`; `gone` is a declared dialect whose grammar is absent
    { token: 'RawText', tag: ['scr'], language: 'source.expr', lang: { gone: 'source.gone' }, forceClose: true },
    // a lookahead-end block with dialects (Vue's `<style lang="scss">`)
    { token: 'RawText', tag: ['sty'], language: 'source.cssish', lang: { scssish: 'source.scssish' } },
    // custom blocks: any tag whose `lang` selects one; `cgone`: a dialect whose grammar is absent
    { token: 'RawText', tag: '*', lang: { cgone: 'source.cgone', yamlish: 'source.yamlish' } },
  ],
  // (no optional end tags: the root's raw list counts open elements)
  markup: { ...withoutOptionalEnds(grammar.markup!),
  // TRANSITION (TemplateBody): the `tpl` body is markup in which `tpl` nests and a capitalised tag is a component
  templateBody: { tpl: { nests: true, componentName: seq(range('A', 'Z'), star(range('a', 'z'))) } },
  inject: { exprEmbed: 'source.expr.embedded', exprInclude: 'source.expr', directives: {
    scopeName: 'sfc.directives', repoKey: 'sfc-directives', selector: [{ scope: 'meta.tag' }],
    control: [{ match: 'v-if', scope: 'keyword.control.dir' }], shorthand: [{ char: '@', scope: 'punctuation.shorthand.dir' }],
    prefix: 'v-', nameScope: directiveScope, eqScope: dirPunct, attributeDelimiters: ['(', ',', ')'], argumentSeparator: ':', modifier: '.',
    attributeEmbed: [{ namePattern: 'css', embed: 'source.cssish' }] } } },
  manifest: { extensions: ['.sfc'], injectTo: ['text.sfc'], embeddedLanguages: { 'source.expr': 'javascript', 'source.cssish': 'css' } } };
function withoutOptionalEnds({ optionalEndTags: _, ...facts }: NonNullable<Grammar['markup']>): NonNullable<Grammar['markup']> { return facts; }
export default sfc;
