
// ---- what bench-tail.rs times, for the parser that builds a CST (`emitParser(grammar, rustTarget)`) ----
/// (until the landing after 2026-12's `Result` one is measured: a base built before it answers Option)
trait Accepted { fn accepted(&self) -> bool; }
impl<T> Accepted for Option<T> { fn accepted(&self) -> bool { self.is_some() } }
impl<T, E> Accepted for Result<T, E> { fn accepted(&self) -> bool { self.is_ok() } }
type Built<'s> = CstBuilder;
fn build(src: &str) -> Option<Built<'_>> {
    let mut b = CstBuilder::default();
    std::hint::black_box(parse_with(src, &mut b)).accepted().then_some(b)
}
fn build_into(src: &str, kept: &mut CstBuilder) -> bool { std::hint::black_box(parse_with(src, kept)).accepted() }
fn size_of_built(b: &CstBuilder) -> String { format!("rule_nodes={} kid_slots={} tokens={}", b.nodes.len(), b.kids.len(), b.toks.len()) }
