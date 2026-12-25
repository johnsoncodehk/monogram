// An SFC-shaped markup on html.ts's pieces, for the highlighter facts no repository grammar declares
// (Vue's grammar, in vuejs/language-tools, does): a `tpl` block whose body is this grammar's own markup, drawn by its own patterns (or, with
// `lang="pugish"`, a stub template language whose tags are `name(attr, attr)`), a force-close `scr`
// block, a `sty` block with dialects, custom blocks, an attribute embed tokenized by an explicit
// pattern list, a directive syntax stated as attribute rules (drawn in the grammar's own tags, the `tpl` body's included, and
// injected into a foreign host's tags), and a `contributes` manifest. It states every kind of embed
// that `vue.monogram.ts` states. Read by test/raw-text-case-sites.ts.
import { tokens as H, elements, embeds, markup, markupRules, scopes } from '../../html.ts';
import type { MarkupFacts } from '../../src/grammar/types.ts';
import { type EmbedDecl, adjacent, alt, defineGrammar, followedBy, many, noneOf, notFollowedBy, oneOf, opt, plus, range, rule, seq, star, token } from '../../src/api.ts';

export const directiveScope = 'entity.other.attribute-name.dir', dirPunct = 'punctuation.separator.dir';
const { Name, VoidName, AttrValue, UnquotedValue, Text, RawText, Comment, Doctype } = H;
const space = oneOf('\t', '\n', '\f', '\r', ' ');
// The parts of an attribute's name (`:` and `.` separate a directive's argument parts and modifiers).
const Part = token(seq(oneOf(range('a', 'z'), range('A', 'Z'), '_'), star(oneOf(range('a', 'z'), range('A', 'Z'), range('0', '9'), '_', '-'))));
const DirName = token(seq('v-', plus(oneOf(range('a', 'z'), range('0', '9'), '-'))));
const Other = token(seq(noneOf(space, '/', '>', '=', '"', "'", '<', range('a', 'z'), range('A', 'Z'), '_', ':', '.', '@'), star(noneOf(space, '/', '>', '=', '"', "'", '<'))));

const Value = rule(() => [['=', alt(AttrValue, UnquotedValue)]]);
const Arg = rule(() => [[Part, many(adjacent, ':', adjacent, Part)]]);
const DirHead = rule(() => [['v-if'], [DirName, opt(adjacent, ':', adjacent, Arg)], ['@', adjacent, Arg]]);
const Directive = rule(() => [[DirHead, many(adjacent, '.', adjacent, Part), opt(Value)]]);
const Attr = rule(() => [Directive, [Part, many(adjacent, ':', adjacent, Part), opt(Value)], [Other, opt(Value)]]);
// a top-level block's body: the root's own raw list lexes it (a raw-text element's body in the `tpl` markup is RawText)
const BlockText = token(plus(noneOf('<')), { scope: 'source.embedded' });
// html's text tokens (its `elements`); a DOCTYPE is a node anywhere, as Vue drops one anywhere without an error
const { Element, Node, Document } = markupRules({ TagName: Name, Attr, text: [Doctype], rawText: [RawText, BlockText] });

export default defineGrammar({
  name: 'sfc', scopeName: 'text.sfc',
  tokens: { Name, VoidName, DirName, Part, Other, AttrValue, UnquotedValue, Text, RawText, BlockText, Comment, Doctype },
  rules: { Value, Arg, DirHead, Directive, Attr, Node, Element, Document },
  entry: Document,
  scopes: { ...scopes, 'keyword.control.dir': ['v-if'] },
  contextualScopes: [
    { literal: '@', within: DirHead, scope: 'punctuation.shorthand.dir' },
    { literal: ':', within: [DirHead, Arg], scope: dirPunct },
    { literal: '.', within: Directive, scope: dirPunct },
    { literal: '=', within: Value, scope: dirPunct },
    { token: DirName, within: DirHead, scope: directiveScope },
    { token: Part, within: [Arg, Directive], scope: directiveScope },
    // a comment between the blocks (the entry rule's) is this grammar's; one in the `tpl` body html's
    { token: Comment, within: Document, scope: 'comment.block.sfc' },
  ],
  // html.ts's root region; the attribute names are the rules' tokens (no one attribute-name token)
  elements: { ...elements, tagTokens: [{ token: 'UnquotedValue', after: '=' }],
    rawText: [{ tags: ['scr', 'sty'], token: 'RawText', ignoreCase: true, ignoreSelfClose: true }],
    // every top-level block is raw text (the custom blocks the `tag: '*'` embed selects a language for), but a `tpl`
    // without `lang` (or `lang=""` / `lang="html"`): its body is markup, ending at its MATCHING `</tpl>`
    // in the `tpl` body a nested `tpl` is this grammar's tag (its name in its scope), another tag html's
    highlight: { tagName: [{ match: seq('tpl', notFollowedBy(noneOf(space, '/', '>'))), scope: 'entity.name.tag', withName: true }] },
    root: { rawText: [{ tags: ['tpl'], token: 'BlockText', unlessAttribute: { name: 'lang', values: [null, '', 'html'] } }, { tags: '*', token: 'BlockText' }],
      // a block's name scope holds its name
      highlight: { tagName: [{ scope: 'entity.name.tag', withName: true }] } } },
  embeds: [
    // the `on*` / `style` attribute embeds of html.ts, on this grammar's attribute name
    ...embeds.flatMap((e): EmbedDecl[] => e.when ? [{ ...e, when: { ...e.when, sibling: Part } }] : []),
    // an attribute whose value is tokenized by an explicit pattern list (Vue's `generic="…"`)
    // (its value, quotes included, under a scope of its own)
    { token: AttrValue, when: { sibling: Part, text: 'generic' }, language: 'source.expr', valueScope: 'meta.type.parameters',
      valuePatterns: [{ include: 'source.expr#comment' }, { name: 'storage.modifier.expr', match: '\\b(extends|in|out)\\b' }, { include: 'source.expr' }] },
    // an attribute value in the injected tags whose value is CSS
    { token: AttrValue, when: { sibling: Part, text: 'css' }, language: 'source.cssish', valueScope: 'source.cssish' },
    // the `tpl` body's scope: drawn by this grammar when markup and when raw with a `lang` no dialect lists
    { token: BlockText, tag: ['tpl'], language: 'text.html.basic', lang: { raw: 'source.raw', gone: 'source.gone' } },
    // a dialect whose language can hold the close mid-line (its `(` region reads past `</tpl>`), so it is a force-close
    // body beside the lookahead-end bodies of its tag (Vue's `<template lang="pug">`)
    { token: BlockText, tag: ['tpl'], lang: { pugish: 'text.pugish' }, forceClose: true },
    // a force-close block (begin/while body) whose default is `source.expr`; `gone` is a declared dialect whose grammar is absent
    { token: BlockText, tag: ['scr'], language: 'source.expr', lang: { gone: 'source.gone' }, forceClose: true },
    // a lookahead-end block with dialects (Vue's `<style lang="scss">`)
    { token: BlockText, tag: ['sty'], language: 'source.cssish', lang: { scssish: 'source.scssish' } },
    // in the `tpl` markup, `scr` / `sty` are raw-text elements: no `lang` selects their language (Vue reads a block's)
    // (its `type` selects: none or `expr` the expression language, `tmpl` this grammar's own markup, another value nothing)
    { token: RawText, tag: ['scr'], language: 'source.expr', forceClose: true, languageWhen: { attribute: 'type', values: ['', 'expr'], select: [{ values: ['tmpl'], markup: true }] } },
    { token: RawText, tag: ['sty'], language: 'source.cssish' },
    // custom blocks: any tag whose `lang` selects one (`html`: the value a `tpl` with a markup body may carry);
    // `cgone`: a dialect whose grammar is absent; another block's body is `source.raw`
    { token: BlockText, tag: '*', language: 'source.raw', lang: { cgone: 'source.cgone', yamlish: 'source.yamlish', html: 'text.html.basic' } },
    // ... in a language that can hold the close: a force-close body. `pugish` is a value `tpl` lists itself, `exprish` names `scr`'s default
    { token: BlockText, tag: '*', lang: { pugish: 'text.pugish', exprish: 'source.expr' }, forceClose: true },
    // a directive's value is an expression
    { token: AttrValue, within: Directive, language: 'source.expr', scope: 'source.expr.embedded', forceClose: true },
    // a top-level comment `<!-- @name value -->`: `@` and the name in their scopes, the value an expression (another is plain)
    { token: Comment, within: Document, language: 'source.expr', head: [{ pattern: star(space) }, { pattern: '@', scope: 'punctuation.definition.option' },
      { pattern: plus(oneOf(range('a', 'z'))), scope: 'keyword.other.option' }, { pattern: followedBy(space) }] },
  ],
  // (no optional end tags: the root's raw list counts open elements)
  markup: withoutOptionalEnds(markup),
  manifest: { extensions: ['.sfc'], embeddedLanguages: { 'source.expr': 'javascript', 'source.cssish': 'css' },
    injections: [{ scopeName: 'sfc.directives', repoKey: 'sfc-directives', contribute: [{ embed: 'css' }, 'Directive'], injectTo: ['text.sfc'],
      selector: [{ scope: 'meta.tag' }], host: { attributeDelimiters: ['(', ',', ')'] } }] },
});
function withoutOptionalEnds({ optionalEndTags: _, ...facts }: MarkupFacts): MarkupFacts { return facts; }
