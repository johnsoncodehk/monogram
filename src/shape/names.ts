// The value of a `names` attribute of a checks spec (src/shape/shape2-schema.ts): a BAG of name
// occurrences, in the order it was put together, repeats kept. Immutable; a union is one pair of its two
// parts, so building one costs the same whatever they hold, and only a question reads them.
//
// How it lowers: a bag is an integer (0: empty), an index into an arena of leaves (name id, start, end)
// and pairs (left, right, size); names are interned to ids once, so a question marks an array over the ids.

/** Where a name stands: its value (escapes decoded) and its span. `first`: in an answer, the other
 * occurrence that makes it an error. */
export type Occurrence = { name: string; start: number; end: number; first?: Occurrence };
export type Names = null | { leaf: Occurrence } | { left: NonNullable<Names>; right: NonNullable<Names>; size: number; index?: Map<string, Occurrence> };

export const NO_NAMES: Names = null;
export const nameAt = (name: string, start: number, end: number): Names => ({ leaf: { name, start, end } });
export const union = (a: Names, b: Names): Names => (a === null ? b : b === null ? a : { left: a, right: b, size: size(a) + size(b) });
/** How many occurrences a bag has, repeats counted. */
export const size = (bag: Names): number => (bag === null ? 0 : 'leaf' in bag ? 1 : bag.size);

/** The occurrences of a bag, in its order. */
export function* occurrences(bag: Names): Generator<Occurrence> {
  const open: Names[] = [bag];
  for (let b; open.length;) {
    if ((b = open.pop()!) === null) continue;
    if ('leaf' in b) yield b.leaf;
    else open.push(b.right, b.left);
  }
}
/** Each name of a bag with its first occurrence. */
function index(bag: NonNullable<Names>): Map<string, Occurrence> {
  if ('leaf' in bag) return new Map([[bag.leaf.name, bag.leaf]]);
  if (!bag.index) {
    bag.index = new Map();
    for (const o of occurrences(bag)) if (!bag.index.has(o.name)) bag.index.set(o.name, o);
  }
  return bag.index;
}
const bagOf = (os: Occurrence[]): Names => os.reduce<Names>((b, o) => union(b, { leaf: o }), NO_NAMES);

/** The occurrences whose name occurs earlier in the bag. */
export function repeated(bag: Names): Names {
  if (bag === null || 'leaf' in bag) return NO_NAMES;
  const seen = index(bag), out: Occurrence[] = [];
  for (const o of occurrences(bag)) { const first = seen.get(o.name)!; if (first !== o) out.push({ ...o, first }); }
  return bagOf(out);
}
/** The occurrences of `of` whose name is (`within`) or is not (`without`) in `names`. */
export function within(of: Names, names: Names): Names {
  if (of === null || names === null) return NO_NAMES;
  const has = index(names), out: Occurrence[] = [];
  for (const o of occurrences(of)) { const first = has.get(o.name); if (first) out.push({ ...o, first }); }
  return bagOf(out);
}
export function without(of: Names, names: Names): Names {
  if (of === null || names === null) return of;
  const has = index(names);
  return bagOf([...occurrences(of)].filter((o) => !has.has(o.name)));
}
