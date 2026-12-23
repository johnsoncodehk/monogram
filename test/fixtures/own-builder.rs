// A builder of your own: it prints the nodes of a text as an outline.
// `parser` is the generated file: a package of its own, or (with `mod parser;` here) a module.
use parser::{parse_with, Builder, Tok, RULE_NAMES};

#[derive(Default)]
struct Outline {
    nodes: Vec<Item>,
    toks: Vec<Tok>, // filled by the parser: the tokens of the text
}
struct Item { rule: u16, start: u32, end: u32, toks: (u32, u32), kids: Vec<usize> }

/// What the parser holds for a child: its node (none for a leaf), its text, the end of its first leaf, its tokens.
#[derive(Clone, Copy, Default)]
struct Part { node: Option<usize>, start: u32, end: u32, head_end: u32, toks: (u32, u32) }

impl Builder for Outline {
    type H = Part;
    fn leaf(&mut self, stack: &mut Vec<Part>, _kind: u16, tok: u32, start: u32, end: u32) -> bool {
        stack.push(Part { node: None, start, end, head_end: end, toks: (tok, tok + 1) });
        true
    }
    // The node's children are stack[from..]: the node takes their place.
    fn node(&mut self, stack: &mut Vec<Part>, from: usize, rule: u16, start: u32, end: u32, tok_start: u32, tok_end: u32) {
        let head_end = stack.get(from).map_or(end, |first| first.head_end);
        let toks = (tok_start, tok_end);
        let kids = stack.drain(from..).filter_map(|kid| kid.node).collect();
        stack.push(Part { node: Some(self.nodes.len()), start, end, head_end, toks });
        self.nodes.push(Item { rule, start, end, toks, kids });
    }
    fn span_of(&self, part: Part, _: &[Tok]) -> (u32, u32) { (part.start, part.end) }
    fn head_span(&self, part: Part, _: &[Tok]) -> (u32, u32) { (part.start, part.head_end) }
    fn tok_range(&self, part: Part) -> (u32, u32) { part.toks }
    fn dummy_h() -> Part { Part::default() }
    fn toks_mut(&mut self) -> Option<&mut Vec<Tok>> { Some(&mut self.toks) }
}

impl Outline {
    fn print(&self, src: &str, root: usize) {
        // (a list, not a recursion: the tree of `a + b + c + …` is as deep as the sum is long)
        let mut todo = vec![(root, 0)];
        while let Some((node, depth)) = todo.pop() {
            let n = &self.nodes[node];
            print!("{:depth$}{} {:?}", "", RULE_NAMES[n.rule as usize], &src[n.start as usize..n.end as usize]);
            if n.toks.0 < n.toks.1 {
                let first = &self.toks[n.toks.0 as usize];
                print!(" begins with {:?} {:?}", first.kind(), &src[first.offset() as usize..first.end() as usize]);
            }
            println!();
            todo.extend(n.kids.iter().rev().map(|&kid| (kid, depth + 1)));
        }
    }
}

fn main() {
    for path in std::env::args().skip(1) {
        let src = std::fs::read_to_string(path).unwrap();
        let mut outline = Outline::default();
        match parse_with(&src, &mut outline) {
            Ok(root) => outline.print(&src, root.node.unwrap()), // (the root is always a node)
            Err(e) => println!("{e}"),
        }
    }
}
