// PROBE (reading aid): the SFC shape vue.monogram.ts declares (template as a raw-text block, `nests` set) —
// what does the PARSER do with a nested `<template>`? `nests` is read only by gen-textmate.
import html from '../html.ts';
import { createParser } from '../src/interpreter/interpreter.ts';
const sfc = { ...html, name: 'sfc', markup: { ...html.markup!, rawText: { tags: ['template', 'script', 'style'], token: 'RawText',
  embed: { template: { default: 'text.html.derivative', nests: true } } } } } as any;
const p = createParser(sfc);
const show = (n: any, src: string, d = 0): string => n.tokenType !== undefined ? `${'  '.repeat(d)}${n.tokenType} ${JSON.stringify(src.slice(n.offset, n.end))}\n`
  : `${'  '.repeat(d)}${n.rule}\n` + (n.children ?? []).map((c: any) => show(c, src, d + 1)).join('');
for (const src of ['<template><template v-if="x">a</template><p></p></template>', '<template><Div /></template>']) {
  try { console.log(show(p.parse(src), src)); } catch (e) { console.log('REJECT', (e as Error).message, JSON.stringify(src)); }
}
