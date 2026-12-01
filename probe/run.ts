// PROBE step A: does the parser parse the directive construct from the rule?
import { createParser } from '../src/interpreter/interpreter.ts';
const g = (await import('./vue-template.grammar.ts')).default;
const p = createParser(g);
const show = (n: any, src: string, d = 0): string => n.tokenType !== undefined
  ? `${'  '.repeat(d)}${n.tokenType} ${JSON.stringify(src.slice(n.offset, n.end))}\n`
  : `${'  '.repeat(d)}${n.rule ?? '?'}\n` + (n.children ?? []).map((c: any) => show(c, src, d + 1)).join('');
for (const src of [
  '<Comp @update:show.once="open = $event" v-model:title.trim="title" :[key]="v" v-if="ok" #default xlink:href="a" disabled></Comp>',
]) {
  try { const t = p.parse(src); console.log(show(t, src)); } catch (e) { console.log('REJECT', (e as Error).message); }
}
