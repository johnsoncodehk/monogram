// A Vue single-file component's lexing on html.ts's pieces (first cut: html's elements and
// attributes; the template language's directives come with the template grammar). What it states
// beyond html, each Vue's (@vue/compiler-core 3.5, SFC parse mode):
// - a tag opened while no element is open has a raw body (the root's own raw list), ended by
//   `</` + its name, unless it is a `<template>` whose `lang` is absent, empty or `html`: that
//   one is markup and ends at its MATCHING `</template>` (a nested `<template v-if>` inside);
// - void and raw-text names are case-sensitive (`<Input>` is a component, `<input>` void).
// No optional end tags (Vue's template has none; the root's list counts open elements).
import { defineGrammar } from '../../src/api.ts';
import { tokens, rules, elements as html } from '../../html.ts';

export default defineGrammar({
  name: 'vuesfc',
  scopeName: 'source.vuesfc',
  tokens,
  rules,
  entry: rules.Document,
  scopes: { 'punctuation.definition.tag': ['<', '>', '/'] },
  elements: {
    ...html,
    voidTags: { ...html.voidTags!, ignoreCase: false },
    rawText: [{ tags: ['script', 'style', 'textarea', 'title'], token: 'RawText' }],
    root: { rawText: [
      { tags: ['template'], token: 'RawText', unlessAttribute: { name: 'lang', values: [null, '""', "''", 'html', '"html"', "'html'"] } },
      { tags: '*', token: 'RawText' },
    ] },
  },
});
