
// ---- count driver of the typed shape build (appended, after count-alloc.rs, to the emitted shape-building parser; NOT the profiled build) ----
//   shape-count F             one parse_shape + drop: heap traffic (as count-tail.rs's COUNT), the nodes of the tree
//   shape-count --reuse F     3 warm-up parses into one Ast, then the mean of 10: allocator calls and bytes, minor faults
/// The nodes of the tree, by its JSON: every node writes its kind (the parser of another commit may keep them otherwise).
fn nodes_of(json: &str) -> usize { json.matches("{\"kind\":").count() }
fn shape_count(path: &str, reuse: bool) {
    let src = std::fs::read_to_string(path).unwrap();
    if reuse {
        let mut a = Ast::default();
        for _ in 0..3 { let _ = std::hint::black_box(parse_shape_into(&src, &mut a)); }
        let (f0, _, _) = rusage();
        ARMED.store(true, Relaxed);
        let mut ok = true;
        for _ in 0..10 { ok &= std::hint::black_box(parse_shape_into(&src, &mut a)).is_ok(); }
        ARMED.store(false, Relaxed);
        let (f1, _, rss) = rusage();
        println!("SHAPEREUSE {} built={} allocs_per_parse={:.1} alloc_bytes_per_parse={:.0} minflt_per_parse={:.1} maxrss_kb={}", path, ok,
            (A_MALLOC.load(Relaxed) + A_REALLOC.load(Relaxed)) as f64 / 10.0, A_BYTES.load(Relaxed) as f64 / 10.0, (f1 - f0) as f64 / 10.0, rss);
        return;
    }
    ARMED.store(true, Relaxed);
    let r = parse_shape(&src);
    ARMED.store(false, Relaxed);
    let retained = A_LIVE.load(Relaxed);
    let nodes = r.as_ref().map_or(0, |a| nodes_of(&a.to_json()));
    let (ok, slab) = (r.is_ok(), r.as_ref().map_or(0, |a| a.slab.len()));
    ARMED.store(true, Relaxed);
    drop(r);
    ARMED.store(false, Relaxed);
    println!("SHAPECOUNT {} built={} bytes={} nodes={} list_words={} slot_size={} malloc={} realloc={} free={} alloc_bytes={} peak_live_bytes={} retained_after_parse_bytes={}",
        path, ok, src.len(), nodes, slab, std::mem::size_of::<Slot>(),
        A_MALLOC.load(Relaxed), A_REALLOC.load(Relaxed), A_FREE.load(Relaxed), A_BYTES.load(Relaxed), A_PEAK.load(Relaxed), retained);
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (reuse, path) = if args[1] == "--reuse" { (true, args[2].clone()) } else { (false, args[1].clone()) };
    std::thread::Builder::new().stack_size(1 << 30).spawn(move || shape_count(&path, reuse)).unwrap().join().unwrap();
}
