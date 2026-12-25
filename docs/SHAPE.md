# Shape mapping — declarative AST on top of the CST

> A shape binds the grammar's stable NAMES and
> is written with `defineShape` (`monogram/shape`, [`src/shape.ts`](../src/shape.ts)); it is a
> closed calculus of plain data ([`src/shape/shape2-schema.ts`](../src/shape/shape2-schema.ts)) with no escape
> to code. **What v2 does today:** it is checked against its grammar when it is defined, and
> EVALUATED over the interpreter's CST ([`src/shape/shape2-eval.ts`](../src/shape/shape2-eval.ts), the
> reference). `emitParser(g, tsTarget, { shape })` builds its AST directly in the parse
> ([`src/shape/shape-plan.ts`](../src/shape/shape-plan.ts)); `emitParser(g, rustTarget, { shape })` builds it as
> TYPED data ([`src/shape/shape-types.ts`](../src/shape/shape-types.ts) derives the types: a struct per node
> kind, an enum per union of kinds, closed string enums, lists, records; any site with no typed
> form is a `ShapeTypeError` listing every one; [`src/targets/rust-shape.ts`](../src/targets/rust-shape.ts) prints
> them: `Id<Kind>`, `parse_shape(src)` -> `Result<Ast, ShapeError>`, the `Ast` with `root()`, `get(id)`, `items(list)`, `text(string)` and
> `to_json()`; see "Reading the typed Rust AST"), for a shape with no inherited attribute (the typed target refuses variants; tsc's shape has none).
> Gate `shape-typed-rust`: the typed AST's JSON ≡ the evaluator. The first generation (a
> positional spec taken by `emitTs` / `emitRust` with `{ shape }`) is deleted; git history has it.

## Writing a shape with defineShape

A shape maps each (rule, arm) of a grammar to a TERM over the arm's named children. Half of
those names are derived from the syntax (`binaryOp`, `led_dot`, `left`, `expr`), so start from
the grammar's own list of them:

1. **Print the skeleton.** `node src/cli.ts calc.ts --shape-skeleton > calc-shape.ts` prints a
   complete shape module: every arm of every rule, mapped to a node `Rule.arm` that holds its
   named children (the CST as a shape), each arm with its children and their multiplicity in a
   comment (`left: Expr, op: leaf, right: Expr`; `x?` optional, `x[]` a list). It loads as it is, when `calc.ts` and
   `calc-shape.ts` stand inside a clone of monogram: it imports `monogram/shape`, which resolves only there.
2. **Fill it in.** Replace each term with the node you want; delete the arms you do not map yet.
3. **Check it.** `node src/cli.ts calc.ts --shape calc-shape.ts` loads the shape (every problem
   is reported at once, `<where>: <what>`, with the names that do exist: in full when there are
   few, else the nearest) and prints its COVERAGE: the arms it maps, the arms it leaves out that
   evaluation from the grammar's entry rule can reach (each with a skeleton term to start from),
   and the arms it leaves out that nothing mapped reaches. `shapeCoverage(shape)` returns the same
   as data. Reachability is computed from the grammar and the spec, not from inputs.

The example below is `test/fixtures/shape-namedcalc.ts`, on the grammar
`test/fixtures/namedcalc.ts`; the gate `shape2-eval` checks that this page holds it verbatim and
that it evaluates to the value shown.

<!-- shape-example:start -->
```ts
// The shape docs/SHAPE.md shows ("Writing a shape with defineShape"): the gate shape2-eval checks
// that the document holds this file verbatim and that it evaluates to the value shown there.
import grammar from './namedcalc.ts';
import { defineShape, child, cook, node, text, typeByText } from 'monogram/shape';

export default defineShape(grammar, {
  name: 'calc-ast',
  total: true,   // every arm of a mapped rule must be mapped: a left-out arm is a load error
  rules: {
    Program: { program: node('Program', { body: child('statement') }) },
    Stmt: {
      letDeclaration: node('Let', { name: text('binding'), init: child('initializer') }),
      expression: node('ExpressionStatement', { expression: child('expression') }),
    },
    Expr: {
      number: node('Num', { value: cook('numberValue', 'number') }),
      name: node('Name', { name: text('ident') }),
      parenthesized: child('expression'),   // pass-through: written, never implied
      binaryOp: node(typeByText('op', { '+': 'Add', '-': 'Sub', '*': 'Mul', '/': 'Div' }), { left: child('left'), right: child('right') }),
      prefixOp: node('Neg', { operand: child('operand') }),
      postfixOp: child('operand'),   // calc has no postfix operator: the arm never occurs
    },
  },
});
```
<!-- shape-example:end -->

<!-- shape-example-value:start -->
```js
evaluateShape(shape, parse("let x = -(1 + y);", { arms: true }), "let x = -(1 + y);")
// =>
{ "kind": "Program", "start": 0, "end": 17, "body": [
  { "kind": "Let", "start": 0, "end": 17, "name": "x", "init":
    { "kind": "Neg", "start": 8, "end": 16, "operand":
      { "kind": "Add", "start": 10, "end": 15,
        "left": { "kind": "Num", "start": 10, "end": 11, "value": 1 },
        "right": { "kind": "Name", "start": 14, "end": 15, "name": "y" } } } } ] }
```
<!-- shape-example-value:end -->

With `{ arms: true }` the tree says what the parser took, and the value is that of the parse. Without it the arm and the choices
inside it are read off the children, and children can fit in two ways: after `opt(opt(Sub), Word), many(Word)`, where `Sub` can read
what a `Word` is, one word is the list's for the parser (it took `Sub`, found no `Word` behind it and gave the option up), and
the option's for whoever sees one `Word`. The matchers that `node src/cli.ts` writes read a tree this second way too.

A node is ONE flat object: its kind and span under the shape's node keys, then its fields in the
term's order (an absent one left out). The keys default to `kind`, `start`, `end`; a shape declares
its own with `node: { kind, start, end }` (ESTree: `node: { kind: 'type' }`, so the value IS an
ESTree node), and a node term with a field of one of those names is a load error.

(`parse` is the interpreter's: `createParser(grammar).parse(src)` from `src/interpreter/interpreter.ts`. The
parenthesised `1 + y` passes through: the Add node spans `1 + y`, not its parentheses.)

What is checked, and where:
- **By TypeScript:** rule names. `defineGrammar`'s type carries its rule names (`Grammar<R>`), so
  `Exprr: { ... }` in `rules` (or in an attribute's `rules`) is a type error. Arm and child names
  are strings to TypeScript: half of them are derived at load time (below), and the type system
  would have to re-run that derivation.
- **When the shape is defined** (`defineShape` throws `ShapeSpecError`, listing every problem):
  rule / arm / child / branch / attribute / record-field names; a term outside the calculus (a
  function, an unknown operator or cooking function); a term reading a child the arm does not have
  or reading it the wrong way (`child` of a leaf, `text` of a list, `present` of a required child,
  `get` of a rule that is not record-valued); attribute types (a `bool` attribute's equation, a
  copy of a `string` attribute into a `bool` one); an inherited equation outside its allowed forms
  (a constant, a copy, a scalar over the parent's own leaves, a thread, or a nodes list built from
  what is LEFT of the child); with `total: true`, a left-out arm of a mapped rule.
- **An arm with no term is UNMAPPED**, never passed through implicitly: evaluating one throws
  `ShapeUnmapped` naming it (a pass-through is written: `parenthesized: child('expression')`).
  `--shape` lists every left-out arm evaluation can reach.

- **When a parser is emitted with the shape** (`emitParser(g, target, { shape })`): that the parser finds each child your terms name, and
  finds it only where it is, in every form the arm can take (an optional there or not, each branch, a repetition with none, one and
  two items). It is computed from the shape ([`src/shape/slot-proof.ts`](../src/shape/slot-proof.ts)), needs no text, and an emission that fails it
  throws with the arm and the child: a fault of monogram, please report it.

### Reading the typed Rust AST

`ast.get(id)` gives the node an id names, as the struct of its kind; the type of the id decides which. A field that holds one of
several kinds is an enum of ids. For the calc shape above:

```rust
fn eval(ast: &Ast, e: Expr) -> f64 {
    match e {
        Expr::Num(id) => ast.get(id).value,
        Expr::Add(id) => { let n = ast.get(id); eval(ast, n.left) + eval(ast, n.right) }
        Expr::Sub(id) => { let n = ast.get(id); eval(ast, n.left) - eval(ast, n.right) }
        Expr::Mul(id) => { let n = ast.get(id); eval(ast, n.left) * eval(ast, n.right) }
        Expr::Div(id) => { let n = ast.get(id); eval(ast, n.left) / eval(ast, n.right) }
        Expr::Neg(id) => -eval(ast, ast.get(id).operand),
        Expr::Name(id) => panic!("{} has no value", ast.text(ast.get(id).name)),
        Expr::Missing => unreachable!(),
    }
}
fn values(ast: &Ast) -> Vec<f64> {
    let ProgramValue::Program(program) = ast.root();
    ast.items(ast.get(program).body).filter_map(|s| match s {
        Stmt::ExpressionStatement(id) => Some(eval(ast, ast.get(id).expression)),
        Stmt::Let(_) => None,
    }).collect()
}
```

Before 2026-12-22 every kind had its own list with a number for a name, and the same line was `let n = &ast.a2[id.0 as usize];`.

- The structs, enums, lists and ids are small `Copy` values: pass them by value. `get` reads the node out of one buffer that holds
  all nodes; there is nothing to borrow but the `Ast`.
- An operator, member or call chain is a tree as deep as it has links, and a source may have 100,000. A function that calls itself
  on it, as `eval` above, overflows the stack there, which ends a Rust process: keep a list of nodes still to visit where the text
  is not yours. `to_json` takes any depth.
- An id belongs to the tree it was read from. Two mistakes the compiler cannot see: an id given to the `Ast` of another text, and an
  id kept over a `parse_shape_into` that filled its `Ast` again. In a build with debug assertions (`cargo build`, `cargo test`) `get`
  finds nearly all of them and panics with a message that says so. A release build does not check: `get` panics, or gives a node whose
  fields mean nothing, whose ids may lead in a circle, so a walk that starts there may not end. It is never undefined behaviour. An
  id cannot be made by hand: its number is private.
- A debug build needs far more stack than an optimised one: a text nested deeply (some from about 66 levels) aborts a test of `cargo test`, which has 2 MB.
  Two lines in your `Cargo.toml` avoid that ([Errors and tokens](TARGETS.md#errors-and-tokens)).
- `Id` is `Eq` and `Hash`, for a table with facts about nodes beside the tree. Two ids are comparable only within one tree and one kind.
- A tool that parses many texts keeps one `Ast` and calls `parse_shape_into`: its buffers are reused. With `parse_shape` the C library may give
  the memory back to the system after every parse and fetch it again, which costs up to half of the time, depending on the size of the text.

### Names a shape depends on, and what renames them

A shape is a contract against the grammar's names ([`src/grammar/grammar-names.ts`](../src/grammar/grammar-names.ts)).
A name the grammar author WRITES, `arm('letDeclaration', ...)` or `field('binding', Ident)`, never
changes unless the author changes it. A DERIVED name changes when:
- an arm's first significant item changes (an arm is named from it: `if`, `led_dot` for a led
  starting `.`, `binaryOp` / `prefixOp` / `postfixOp` for the operator forms);
- a child's reference changes (a child is named from what it references: `expr`, `block`; a
  keyword leading an optional group is `<kw>Tok`, a keyword alternation `<first>Kw`, a structural
  alternation `alt`);
- an earlier arm or child with the same derived name is added or removed: a repeated derived
  name gets a numeric suffix (`export2`, `expr2`), which is POSITIONAL. `nameReport` in
  `src/grammar/grammar-names.ts` lists every such name.

To pin a name, write it in the grammar (`arm(name, ...)` / `field(name, item)`): naming is
transparent (every generated parser and highlighter is byte-identical with or without names:
gate `grammar-names-transparent`), so pinning costs nothing. A renamed name is a load error of
every shape that uses it, with the names that exist now.

## v2: the parts the fused end state needs

The two v2 specs are `test/fixtures/shape-v2-estree-expr.ts` (ESTree, against acorn) and
`test/fixtures/shape-v2-tsc-expr.ts` (tsc's AST, against tsc). Both are built from the same
grammar names.

### Template literals

A template reference (a `template` token) is read as a fixed inline alternation. It is a
structure the calculus reads, not a new operator (`TemplateView` in `src/shape/shape2-eval.ts`):

| branch | children |
|---|---|
| `noSubstitution` | `quasi`: the whole token (a leaf) |
| `substitution` | `head` (a leaf), then one iteration per hole: `expr` (the hole's rule node) and `part`, an alternation `middle` / `tail`, each holding the leaf `literal` |

- **A template hole is a fresh expression context.** Its node takes every inherited
  attribute's DEFAULT, whatever the arm holding the template hands its other children.
- The hole's rule is the reference's `withHoles` rule, else the grammar's expression rule.
- A part's values come from five cooking functions over the part's token text:
  `templateCooked`, `templateRaw`, `tsTemplateText`, `tsTemplateRawText`, `tsTemplateFlags`.
  `hasExtendedUnicodeEscape` reads a valid `\u{…}` in a part as it does in a string.
- The span `{ inside: X }` is the part X without its delimiters (ESTree's TemplateElement). The
  delimiters come from the token's `template` config when the spec is loaded. X must be a
  template part; any other leaf is a load error.

### Inherited equations: what they may read, and which are right-dependent

An inherited equation (the context a parent arm hands a named child) is one of:
- a constant;
- a copy of the parent's own attribute (`inh`);
- a scalar over the parent arm's own LEAVES (`text`, `cook`, `present`, and `armOf` / `branch`
  of an alternation of leaves) and the parent's inherited attributes, combined with `match` /
  `if` / `and` / `or` / `not` / `orElse`.

It never reads `syn` of a sibling node, or anything else inside a sibling subtree. So at worst,
ONE LEAF to the right of the child decides the child's context.

The loader classifies every equation (`Shape.rightDependent`):
- **L-attributed**: it reads nothing to the right of the child it feeds;
- **RIGHT-DEPENDENT**: it reads a leaf that comes after the child.

| spec | right-dependent equations |
|---|---|
| ESTree | `Expr.binaryOp.left` → `pattern`, read from the operator leaf `op` (`=`) |
| tsc | it has no inherited attribute: a parent restates the child it was given (below) |

A **node-valued** inherited attribute (`type: 'nodes'`, `NodesAttr` in `src/shape/shape2-schema.ts`) is
the one attribute type that is not a scalar: an immutable list of nodes, default the empty list.
- **What it is for** (tsc's shape did this until it could restate a child, below; no shape of this repository uses it
  now). tsc puts the `export` / `declare` words and the outer decorators on the
  INNER declaration node (`export declare function f(): void;` is one FunctionDeclaration whose
  modifiers are [ExportKeyword, DeclareKeyword]; `@d export class C {}` is one ClassDeclaration at
  0 whose modifiers are [Decorator, ExportKeyword]), while in the grammar those words sit in the
  Decl arms that wrap the declaration. A scalar label cannot carry nodes with their own spans.
- **Its equations.** A value term (list, spread, child, inh, node, a leaf's token, and the
  scalar operators over leaves; no `syn`, `get`, `fold`, `let`) that reads only children strictly
  to the LEFT of the child it feeds. The loader rejects a read at or to the right of it (a branch
  that holds the child counts as "at"), so every such equation is **L-attributed by construction**
  and is never on the right-dependent list.
- **Immutable.** `inh` of it, and a `let` variable bound to it, appears only as a `spread` item of
  a list, a span endpoint, or under `present` (whether it is non-empty). Anything else (a field, a
  condition, a scalar equation) is a load error.
- **The receiver says where it starts.** A list-valued variable spans its first element's start to
  its last element's end, as a list-valued child does, so a receiver writes "I start at the first
  inherited node when there is one" itself: `let_('m', inh('modifiers'), iff(present('m'),
  node(T, { modifiers: list(spread(v('m')), …) }, { from: 'm', to: … }), node(T, …)))`.
- **Placed or loud.** A node handed a non-empty list whose arm does not read it is outside the
  subset (`with(stmt, modifiers) of a …`), never a node without them.
- **Reuse.** A receiver's node depends on the nodes its wrappers built to its left: `dependencies`
  marks every receiver (and every arm that hands the list on) context-dependent, so it is reused
  only where its inherited list is unchanged.

### A parent restates the child it was given: `onKind`, `field`, `with_`

Where a node depends on what stands AROUND it, the parent can also change the finished child instead of telling
the child beforehand. Nothing is handed down, so every target builds it, in one pass:

- `onKind(child, { Kind: term, ... }, else?)`: the term of the kind the child's node has. The heritage element
  `Base` becomes an ExpressionWithTypeArguments, and `Base<T>`, which is one already, stays.
- `field(child, f)`: that field of the child's node, under an `onKind` that says which kind it is.
- `with_(child, { f: term, ... }, span?)`: the child's node with those fields (and that span) replaced. The Rust AST
  changes the node in place, so the child is used by this term alone. Every term that builds a node of that
  kind writes these fields, `absent` when it has nothing for them: a node never gains a field.

`export declare function f(): void;` is so one FunctionDeclaration: the arm of `export` takes the declaration it
wraps and gives it `modifiers` and the start of `export`. The left-nested `(A | B) | C` of the grammar is flattened by
the parent, which reads `field('left', 'types')` when the left side is a UnionType. A list that begins with all items of another one
(`list(spread(field('left', 'types')), child('type'))`, and a `fold` that gathers a list) extends that list and does not copy it, so a union costs the same for
each member however long it is.

A template with holes is built the same way in every target: its head, then each hole's expression with the text
after it (the `substitution` case of the template's `branch`), as an arm of its own.

ESTree's `pattern` is the cover grammar. A literal on the left of `=`, or in a `for … in / of`
head's left (a constant equation, so L-attributed), is an assignment pattern there:
ArrayPattern / ObjectPattern / RestElement / AssignmentPattern. tsc keeps the literal as it is.

The SPINE of `pattern` is derived by `spineOf`:
- arms that read it: `Expr.array`, `Expr.binaryOp`, `Expr.object`, `Expr.spread`, `Prop.spread`;
- children it is copied into: `Expr.array.element` / `elementRest`, `Expr.object.property`,
  `Expr.spread.expr`, `Prop.init.value`, `Prop.spread.argument`.

Whether a pattern is VALID (`[a + b] = c`) is the grammar's or the early errors' business, not
the shape's.

### How a generated parser builds the two Pratt-left attributes (no variants)

The left operand of a led is built before the led is seen, so an inherited attribute a led hands
its LEFT is not known when the left is built. The plan (`src/shape/shape-plan.ts`) derives one of two
treatments from the spec; neither is a term the author writes:

- **A reader-applied top** (`topForm`; ESTree `chainTop`). An
  inherited attribute read only in a term's outermost layer `iff(c, W[X], X)`, with X not reading
  it and c, W reading only it, the arm's own synthesized attributes and X: the construct builds X
  (and keeps c under the attribute = true, one bit per slot); each reader of the slot applies the
  layer with its own equation value. It is legal because the layer is a function of what the
  reader knows (its equation value) and of what the child synthesized (X and its attributes), so
  the attribute's last use moves up into the reader: the same L-attributed question answered from
  the other side. A chain link is built once (`a?.b.c`: `.c` reads `a?.b` with `chainTop` false,
  the statement reads `a?.b.c` with true and wraps it in ChainExpression).
- **Re-parse on demand** (ESTree `pattern`, which the literals copy into their elements: a spine,
  not a top). The attribute is context, as an rd rule's is: set at every call of the rule, read
  where an arm reads it. At a led (or the binary operator) whose value for its left differs from
  the value the left was built under, and whose left's arm reads or copies the attribute (a SPINE
  arm), the parser restores to the Pratt invocation's mark and parses the left again under the
  led's value, up to the led's token, then goes on. Only destructuring assignments pay: 7 of 8,908
  `=` in the real JavaScript corpus have a literal on their left (72 constructions rebuilt, against
  26,622 pairs if both readings of every spine node were built). Bound: one re-parse per Pratt
  invocation in a valid program (nested destructuring re-parses once per nesting level); the gate
  `shape2-oracle` fails when an invocation re-parses more than once. The trigger "the left's arm is a
  spine arm" is one plan predicate per led (`Restart.spine`); the engine's assignment-target form
  bits (`form & formPass(i)`) are the exact form of the same test.

### Classes

- **ESTree.** Block is RECORD-VALUED (its `body`): a block statement, a function body and a
  static block share the grammar's one Block rule, and each parent builds the node it needs
  (StaticBlock holds the statements itself and spans from `static`).
- **tsc.** A heritage element is an ExpressionWithTypeArguments around its top ClassHeritage node.
  The class arms put it around their `base` child unless that is one already (`onKind`). A method named `constructor` (the identifier, or a string with that value) is tsc's
  Constructor: synthesized `constructorName` on MemberName. A modifier word is its keyword token
  (`match` on the word's text), and `modifiers` is absent when it would be empty.
- **Elements** (TSX: [`test/fixtures/shape-tsc-tsx.ts`](../test/fixtures/shape-tsc-tsx.ts), over `typescriptreact.ts`: the shape of
  TypeScript plus the element rules). A name with hyphens (`data-id`) is several tokens in the grammar and one Identifier in tsc:
  `text('name', 'more')` is the text from the start of one child to the end of another. JsxAttributes without an attribute is an
  empty node at the end of the token before it (`{ after: X }`). A JsxText starts where its text does (tsc's `pos`; `getStart()` would skip
  its leading blanks). `<a.b-c>` is a name by the JSX specification, and its AST is built; tsc rejects the text.
- **Types.** A TypeReference's name is an EntityName: `A.B<T>` is built from the TypeReference `A`, whose name the
  parent reads (`field`; over a `typeof`, the TypeQuery with its type arguments). A union / intersection is
  left-nested in the grammar and flat in tsc: the parent takes over the members of its left operand.
- **Not in the subset (tsc).** A text that holds one of these has no AST, and the parser says which it is; never a wrong node:
  - an optional chain in a decorator (`@a?.b`), a decorator on an object's member, a JSDoc function type (`function(x): T`),
    `implements` of a class expression after `new` or `extends`, `extends new C<T>` without
    parentheses (whose type arguments tsc gives to `new` or to the class, by whether a line ends there), a template after an optional chain, `declare let` with no name.

  Of the 6,125 conformance files in TypeScript that are compared, nine are not equal to tsc; of the 241 in TSX and JSX, none.
  - No AST, five files: a modifier before an accessor of an object (`{ public get foo() {} }`: parserAccessors10,
    parserComputedPropertyName5), an optional chain in a decorator (esDecorators-decoratorExpression.1), a template after an optional
    chain (taggedTemplateChain), JSDoc types in TypeScript (jsdocDisallowedInTypescript).
  - Another tree than tsc's, four files, each a text that the grammar reads in another way: `a ?? b || c` without parentheses
    (nullishCoalescingOperator5), `a ? (b) : c => (d) : e => f` (parserArrowFunctionExpression10), and `for (await using of x)`
    (awaitUsingDeclarationsInForOf.5, awaitUsingDeclarationsInForAwaitOf.3).

  [`test/shape-typed-tsc-record.json`](../test/shape-typed-tsc-record.json) lists each with the number of places, and how much of
  each input is built and equal to tsc.

### Modules

- **ESTree.** ImportDeclaration (ImportDefaultSpecifier, ImportSpecifier, ImportNamespaceSpecifier;
  an import clause is its specifier list), ExportNamedDeclaration (of a declaration, or of
  specifiers with or without a source), ExportDefaultDeclaration (a function / class declaration
  spans its own branch; an expression is itself), ExportAllDeclaration, ImportAttribute,
  ImportExpression and `import.meta` (MetaProperty). An unrenamed specifier holds its one name twice.
- **tsc.** ImportDeclaration with ImportClause (RECORD-VALUED in the grammar's ImportClause rule:
  tsc's node also spans a `type` that the Decl arm reads), NamedImports / NamespaceImport, the
  `type` / `defer` phases, ImportEqualsDeclaration (ExternalModuleReference, QualifiedName chains),
  ExportDeclaration (NamedExports, NamespaceExport, `isTypeOnly`), ExportAssignment (`export =`,
  `export default x`), NamespaceExportDeclaration, ImportAttributes. The `export` / `declare` /
  prefix arms are pass-through; they hand `modifiers` down.

### Arms that begin alike

Two arms of a rule can begin with the same steps: `<a b={…}/>` and `<a b={…}></a>`. A generated parser reads that start
once (`AltShare`, `src/ir/parser-ir.ts`), also when it builds a shape: the arm whose end matched is noted, and its node
is built from what the start and the end left. Read once per arm instead, the start would be read twice at each level
where it nests in itself (2^depth). What the parser does while it reads the start (slot tags, iteration markers,
inherited attributes, thread states) must be the same for every arm of the group; where a shape makes it differ, the
emitter refuses the shape and names the rule and the arms (`shapeShares`).

### What a generated parser must have at hand, per operator (the parser-emit table)

| operator | at the construct site |
|---|---|
| `child`, `get`, `present`, `armOf`, `branch` | the arm's named finish sites; a record-valued rule's function returns a value struct with no node and no builder call |
| `text`, `cook`, span endpoints | the named leaf's offsets (and its text for `cook`) |
| `syn` | a scalar returned beside the node |
| `inh` | a scalar parameter of the rule function |
| `thread` | a loop-local scalar |
| `map`, `fold`, `foldRight` | the repetition's loop (`foldRight`: from its last iteration to its first, `namespace A.B {}`); a fold's accumulator is a loop-local |
| `dropLastIf(cond, list)` | one loop-local "last element was a hole" bit (the fold), and a conditional pop at the loop's end |
| span `{ after: X }` | the end offset of the consumed leaf X, which the parser holds when it consumes it |
| template parts (`noSubstitution` / `substitution`) | the head / middle / tail leaves the parser consumes; a hole's value is built by the hole rule's function, called with the default context |
| span `{ inside: X }` | X's offsets, and the static widths of its part kind's delimiters (from the token's template config at generation time) |
| an L-attributed inherited equation | its scalar, computed at the call site from leaves already consumed and the parent's attributes |
| a node-valued inherited attribute | a handle to an immutable list of nodes already built to the child's left, passed as a parameter of the child's rule function; the receiving arm places it and takes its span start from its first element. Arena: the nodes precede the child's mark, so a losing candidate's reset never frees them |
| `present(v)` of a nodes variable, a span endpoint at it | the handle's length; its first node's start |
| a right-dependent inherited equation | the child is built under the invocation's context. When the deciding leaf arrives and the value differs and the child's arm is a spine arm, the parser re-parses the child under the new value (above: re-parse on demand) |
| an inherited attribute read only in the top layer | the child's value without the layer and the layer's condition bit; the reader applies the layer (above: a reader-applied top) |

## Gates

| Gate | Question |
|---|---|
| [`test/shape2-oracle.ts`](../test/shape2-oracle.ts) `--check` (shape vs reference parser) | The ESTree shape against acorn on node_modules, and the tsc shape against tsc on 20 conformance folders (`TSC_FOLDERS`, single-file cases), recorded per folder in `test/shape2-oracle-record.json`: top-level statements 28,975 identical of 29,028 compared of 34,353; whole files 2,425 identical of 2,437 compared of 3,928. It fails on a regression against the record, never on a difference. |
| [`test/shape2-oracle.ts`](../test/shape2-oracle.ts) `--check` (built boards) | The TypeScript shape-building parser ≡ the evaluator, per expression statement, top-level statement and file, on node_modules (ESTree) and conformance/expressions (tsc). What the tsc board does NOT reach: every class / function declaration and import (the `modifiers` nodes attribute is not built yet, so they are outside what the plans build), and templates; the witnesses the corpus misses are in [`test/fixtures/shape-built-witnesses.ts`](../test/fixtures/shape-built-witnesses.ts) (a class expression's heritage clause). |
| [`test/shape-typed-rust.ts`](../test/shape-typed-rust.ts) | The typed Rust AST ≡ the evaluator: namedcalc, string and number attributes read across operators, a losing candidate, and the tsc expression shape's synthesized subset (every inherited attribute at its default: [`test/fixtures/shape-tsc-synthesized.ts`](../test/fixtures/shape-tsc-synthesized.ts)) on conformance/expressions files (whole files: most hold a type annotation, which the shape does not map, so they compare as missing on both sides). |
| [`test/shape-typed-tsc.ts`](../test/shape-typed-tsc.ts) | The typed AST of TypeScript and of TSX ≡ `tsc`'s tree (kinds, positions, fields, the order of the children) on `checker.ts`, `parser.ts`, `gen-tm.ts`, `typescript.ts`, `jsx-corpus.tsx` (the element input of the profile) and the whole conformance corpus, the parts of a file with several each on its own; and what has no typed AST is exactly the list [`shape-typed-tsc-record.json`](../test/shape-typed-tsc-record.json) (`--write` records it) |

It runs under `npm run check` (see [`docs/TESTING.md`](TESTING.md)).
