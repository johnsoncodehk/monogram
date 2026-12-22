
// ---- what bench-tail.rs times, for the parser that builds a typed AST (`emitParser(grammar, rustTarget, { shape })`) ----
type Built<'s> = Ast<'s>;
fn build(src: &str) -> Option<Built<'_>> { std::hint::black_box(parse_shape(src)).ok() }
fn build_into<'s>(src: &'s str, kept: &mut Ast<'s>) -> bool { std::hint::black_box(parse_shape_into(src, kept)).is_ok() }
fn size_of_built(a: &Ast) -> String { format!("json={}", a.to_json().len()) }
