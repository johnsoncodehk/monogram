// What a shape-building TypeScript-target parser (emitParser(g, tsTarget, { shape })) built of one text, read through its
// observeBuilt seam: the statements it has a value for, and what stopped the others. The profile's covered inputs
// (shape-inputs.ts) and the gate against tsc (test/shape-typed-tsc.ts) read the same thing, so a share is one number.
export type ShapeModule = {
  shapeArms: { rule: string; arm: string }[];
  ShapeMissing: new (...a: never[]) => Error & { where: string };
  observeBuilt(f: ((id: number, off: number, end: number, v: unknown) => void) | null): void;
  parse(src: string): unknown;
};
export type Unit = { off: number; end: number; value: unknown };
export type Built = {
  /** The whole text's value; undefined when some of it has none. */
  root: unknown;
  /** The outermost statements and declarations (a value of the rules Stmt / Decl) that have a value, in source order. */
  units: Unit[];
  /** The characters the outermost statements hold, built or not (comments between statements are in none). */
  statements: number;
  /** What has no value and is not merely around such a thing: `<rule>.<arm>` with its reason -> how many places. */
  gaps: Map<string, number>;
};
/** Null: the parser rejects the text. */
export function builtOf(m: ShapeModule, src: string): Built | null {
  const all: (Unit & { ok: boolean })[] = [], places = new Set<string>(), gaps = new Map<string, number>(), around = new Map<number, number>();
  m.observeBuilt((id, off, end, value) => {
    const { rule, arm } = m.shapeArms[id]!, ok = !(value instanceof m.ShapeMissing);
    if (rule === 'Stmt' || rule === 'Decl') all.push({ off, end, value, ok });
    if (ok) return;
    const why = (value as { where: string }).where, own = `${rule}.${arm}`;
    if (rule === 'Decl') around.set(end, Math.min(off, around.get(end) ?? off));
    if (why.startsWith(own) && !/^\w/.test(why.slice(own.length)) && !places.has(`${why}@${off}`)) { places.add(`${why}@${off}`); gaps.set(why, (gaps.get(why) ?? 0) + 1); }
  });
  let root: unknown;
  try { root = m.parse(src); if (root == null) return null; } catch (e) { if (!(e instanceof m.ShapeMissing)) return null; } finally { m.observeBuilt(null); }
  // The declaration that ends a declaration without a value (after `export`, `declare`, a decorator) is no statement of the text by itself; what is inside it is.
  const alone = all.filter((u) => u.ok && !(u.off > (around.get(u.end) ?? Infinity)));
  const outermost = (us: typeof all): typeof all => {
    const out: typeof all = [];
    for (const u of us.sort((a, b) => a.off - b.off || b.end - a.end)) if (out.length === 0 || u.off >= out[out.length - 1]!.end) out.push(u);
    return out;
  };
  return { root, units: outermost(alone), statements: outermost(all).reduce((n, u) => n + u.end - u.off, 0), gaps };
}
/** The covered part of a text as a text of its own: every unit whole, in source order. A unit is cut out of the function,
 * loop or generator it stood in, and `yield`, `return`, `break` are read by where they stand: the units go into the body of
 * one `async function*` with a loop around them, except an `import` / `export` / `declare`, which stays at the top level. */
export function coveredText(src: string, units: Unit[]): string {
  const top: string[] = [], body: string[] = [];
  for (const { off, end } of units) { const t = src.slice(off, end); (/^(import|export|declare)\b/.test(t) ? top : body).push(/[;}]$/.test(t) ? t : t + ';'); }
  return `${top.join('\n')}\nasync function* covered() {\nfor (;;) {\n${body.join('\n')}\n}\n}\n`;
}
