// PROBE: the parser on the same samples compare.ts highlights (accept / reject), plus `@ click` (glue).
import { createParser } from '../src/interpreter/interpreter.ts';
const p = createParser((await import('./vue-template.grammar.ts')).default);
for (const src of [
  '<div @update:show.once="open = $event"></div>', '<div v-model:title.trim="title"></div>', '<div :[key]="v"></div>',
  '<div v-on:click.stop.prevent="go(1)" :xlink:href="u" .prop="p" #item="{ a }"></div>', '<div @click = "x" v-model="y" class="c"></div>',
  '<div v-for="item in\n  items" :a="b"></div>', '<div\n  @click="x"\n  v-else\n  :a.b>x</div>', '<div data-v-x="1" a:b="2" @c.d #e v-f:g></div>',
  '<div :a="x as T" :style="{ a: 1 }"></div>', '<div @ click="x"></div>', '<div v-model . trim="x"></div>',
]) { let r = 'accept'; try { p.parse(src); } catch (e) { r = 'REJECT ' + (e as Error).message; } console.log(r.padEnd(8), JSON.stringify(src)); }
