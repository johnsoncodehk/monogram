// Prints the tree of a text, depth first: a node's rule, a leaf's kind and its text.
// `parser` is the generated file: a package of its own, or (with `mod parser;` here) a module.
use parser::{parse_with, Cst, CstBuilder};

fn main() {
    for path in std::env::args().skip(1) {
        let src = std::fs::read_to_string(path).unwrap();
        let mut b = CstBuilder::new();
        let root = match parse_with(&src, &mut b) {
            Ok(root) => root,
            Err(e) => { println!("{e}"); continue; }
        };
        // (a list, not a recursion: the tree of `a + b + c + …` is as deep as the sum is long)
        let mut todo = vec![(b.cst(root), 0)];
        while let Some((at, depth)) = todo.pop() {
            match at {
                Cst::Node(n) => {
                    println!("{:depth$}{}", "", n.rule());
                    todo.extend(n.children().rev().map(|kid| (kid, depth + 1)));
                }
                Cst::Leaf(l) => println!("{:depth$}{} {:?}", "", l.token_type(), &src[l.offset() as usize..l.end() as usize]),
            }
        }
    }
}
