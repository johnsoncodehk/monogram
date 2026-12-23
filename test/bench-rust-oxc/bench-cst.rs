
// ---- what bench-tail.rs times, for the parser that builds a CST (`emitParser(grammar, rustTarget)`) ----
type Built<'s> = CstBuilder;
fn build(src: &str) -> Option<Built<'_>> {
    let mut b = CstBuilder::default();
    std::hint::black_box(parse_with(src, &mut b)).is_ok().then_some(b)
}
fn build_into(src: &str, kept: &mut CstBuilder) -> bool { std::hint::black_box(parse_with(src, kept)).is_ok() }
fn size_of_built(b: &CstBuilder) -> String { format!("rule_nodes={} kid_slots={} tokens={}", b.nodes.len(), b.kids.len(), b.toks.len()) }
