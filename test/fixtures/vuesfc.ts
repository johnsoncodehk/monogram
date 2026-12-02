// A Vue single-file component on the template language's pieces (test/fixtures/vuetpl.ts, itself on
// html.ts's): a plain `<template>` block's body IS the template language (its directives, `{{ }}`, its
// elements). What the SFC states beyond the template language, each Vue's (@vue/compiler-core 3.5, SFC
// parse mode):
// - a tag opened while no element is open has a raw body (the root's own raw list), ended by
//   `</` + its name, unless it is a `<template>` whose `lang` is absent, empty or `html`: that
//   one is markup and ends at its MATCHING `</template>` (a nested `<template v-if>` inside);
// - inside a template, raw-text names are case-sensitive and a self-close ends no raw text (Vue's
//   tokenizer: a self-closed special tag resets its state).
// No optional end tags (Vue's template has none; the root's list counts open elements).
import { defineGrammar } from '../../src/api.ts';
import { tokens, rules, elements as template } from './vuetpl.ts';

export default defineGrammar({
  name: 'vuesfc',
  scopeName: 'source.vuesfc',
  tokens,
  rules,
  entry: rules.Document,
  scopes: { 'punctuation.definition.tag': ['<', '>', '/'] },
  elements: {
    ...template,
    rawText: [{ tags: ['script', 'style', 'textarea', 'title'], token: 'RawText' }],
    root: { rawText: [
      { tags: ['template'], token: 'RawText', unlessAttribute: { name: 'lang', values: [null, '', 'html'] } },
      { tags: '*', token: 'RawText' },
    ] },
  },
});
