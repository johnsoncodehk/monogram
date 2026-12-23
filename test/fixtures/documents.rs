// A document that is edited, and total parsing. `parser`: emitParser(grammar, rustTarget, { recovery: true }) of a
// grammar with `let x = 1;` statements (test/fixtures/calc.ts), a module or a crate of its own. Offsets count bytes.
use parser::{parse_total, CstBuilder, Doc, Edit};

fn main() {
    // (`Doc` alone is a document with the built-in `CstBuilder`; write the type, Rust does not infer it from `new`)
    let mut doc: Doc = Doc::new("let a = 1;".to_string());
    // An edit replaces [start, end) with `text`. The edits of one call apply in order, each to the text the one before left.
    doc.edit(&[Edit { start: 8, end: 9, text: "2 + b".into() }, Edit { start: 4, end: 5, text: "sum".into() }]);
    println!("{}", doc.text());                  // let sum = 2 + b;
    println!("{}", doc.root_handle().is_some()); // true (the tree as JSON: doc.cst_json())

    doc.edit(&[Edit { start: 0, end: 0, text: ")".into() }]); // now the text does not parse: no tree
    println!("{:?} {:?}", doc.root_handle(), doc.lex_error()); // None None (`parse_with` gives the parser's error)

    let mut b = CstBuilder::new();
    let (root, errors, strict) = parse_total("let a = ;", &mut b);
    // strict: the error `parse_with` gives for this text; None when it parses
    println!("{} {} {} {}", root.is_some(), errors.len(), errors[0].offset, strict.is_some()); // true 1 8 true
}
