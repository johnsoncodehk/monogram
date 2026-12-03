// fixtures/vuetpl.ts with Vue's `v-pre` (`elements.inert`): an element whose start tag carries `v-pre` is not compiled,
// nor is its subtree: every attribute of its tags is HTML's (one name token and a value; `:a="b"` is an attribute
// named `:a`), `{{ }}` is text. STAGED: beside test/fixtures/ (whose every grammar the portable gates generate) while
// the portable lexers still refuse `elements.inert` (docs/REGIONS.md "Owed"); when they read it, this declaration
// moves into fixtures/vuetpl.ts and this file goes.
import { rule, defineGrammar, seq, oneOf, noneOf, star, plus, optPattern, token } from '../src/api.ts';
import type { ElementRegion } from '../src/grammar/types.ts';
import { tokens as H, rules as htmlRules, markupRules } from '../html.ts';
import vuetpl, { tokens as V, rules as R, elements as vueElements, markup, scopes, contextualScopes, embeds } from './fixtures/vuetpl.ts';

const space = oneOf('\t', '\n', '\f', '\r', ' ');
// An attribute: HTML's (the only one a tag of an inert element holds: its name is one token, which is lexed nowhere
// else), or the template's. HTML's is first: a name token whose text is a keyword of the template's (`v-if`) is a name.
const Attr = rule(() => [htmlRules.Attr, R.Attr]);
const { Element, Node, Document } = markupRules({ TagName: H.Name, Attr, text: [V.Interpolation, H.Doctype] });

export const elements: ElementRegion = {
  ...vueElements,
  inert: {
    attributeName: seq('v-pre', optPattern(oneOf(':', '.'), star(noneOf(space, '/', '>', '=')))),
    attributeRule: 'PlainAttr',
    textTokens: [{ token: 'Comment' }, { token: 'Doctype' }],
  },
};

export default defineGrammar({
  name: 'vuetpl-inert',
  scopeName: 'text.html.vue',
  tokens: { ...V, AttrName: H.AttrName },
  rules: { Value: R.Value, DynamicArg: R.DynamicArg, Arg: R.Arg, Shorthand: R.Shorthand, SlotRest: R.SlotRest, DirHead: R.DirHead, Directive: R.Directive, VueAttr: R.Attr, PlainAttr: htmlRules.Attr, Attr, Node, Element, Document },
  entry: Document,
  scopes,
  contextualScopes,
  embeds,
  manifest: vuetpl.manifest,
  elements,
  markup,
});

// The same in a file of blocks (vuesfc.ts's root list: the root frame also counts the open elements).
const BlockText = token(plus(noneOf('<')));
const S = markupRules({ TagName: H.Name, Attr, text: [V.Interpolation], rawText: [H.RawText, BlockText] });
export const sfc = defineGrammar({
  name: 'vuesfc-inert',
  scopeName: 'source.vuesfc',
  tokens: { ...V, AttrName: H.AttrName, BlockText },
  rules: { Value: R.Value, DynamicArg: R.DynamicArg, Arg: R.Arg, Shorthand: R.Shorthand, SlotRest: R.SlotRest, DirHead: R.DirHead, Directive: R.Directive, VueAttr: R.Attr, PlainAttr: htmlRules.Attr, Attr, Node: S.Node, Element: S.Element, Document: S.Document },
  entry: S.Document,
  scopes: { 'punctuation.definition.tag': ['<', '>', '/'] },
  elements: {
    ...elements,
    rawText: [{ tags: ['script', 'style', 'textarea', 'title'], token: 'RawText' }],
    root: { rawText: [
      { tags: ['template'], token: 'BlockText', unlessAttribute: { name: 'lang', values: [null, '', 'html'] } },
      { tags: '*', token: 'BlockText' },
    ] },
  },
});
