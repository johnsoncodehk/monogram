
// ---- bench driver (appended to the emitted library and its adapter, bench-cst.rs or bench-typed.rs, which defines
// `Built`, `build`, `build_into`; mirrors test/oxc-parse-bench/src/main.rs) ----
// Timed work per iteration: lex + parse into what the parser builds. Nothing is serialized. BENCH_MODE:
//   fresh (default)  a new builder each iteration (as oxc gets a fresh Allocator), dropped at its end (as oxc drops its Allocator);
//   reuse            one builder for the warm-up and every timed iteration, as oxc then keeps one Allocator and reset()s it;
//   once             ONE parse, the first of this process, no warm-up; the clock stops when the tree is there, before it is
//                    dropped. What a command that parses a file and exits pays: every page of code and heap is new.
fn mono_bench_one(path: &str, src: &str) {
    let mode = std::env::var("BENCH_MODE").unwrap_or_default();
    let (ms, n) = if mode == "once" {
        let start = std::time::Instant::now();
        let built = std::hint::black_box(build(src));
        let ms = start.elapsed().as_secs_f64() * 1000.0;
        drop(built);
        (ms, 1)
    } else {
        let mut kept = Built::default();
        let mut one = |kept: &mut _| {
            if mode == "reuse" { std::hint::black_box(build_into(src, kept)); } else { drop(std::hint::black_box(build(src))); }
        };
        // warmup (allocator, caches)
        for _ in 0..3 { one(&mut kept); }
        // timed: run until >= 1s elapsed, min 5 iters
        let mut n = 0u64;
        let start = std::time::Instant::now();
        loop {
            one(&mut kept);
            n += 1;
            if n >= 5 && start.elapsed().as_millis() >= 1000 { break; }
        }
        (start.elapsed().as_secs_f64() * 1000.0 / n as f64, n)
    };
    let mbps = src.len() as f64 / 1_000_000.0 / (ms / 1000.0);
    println!("{:30} {:7.0}KB  {:8.4} ms/parse  {:8.1} MB/s  (n={})", path, src.len() as f64 / 1024.0, ms, mbps, n);
}

// --check: one untimed parse; prints whether the input is accepted and the size of what was built.
fn mono_check_one(path: &str, src: &str) {
    match build(src) {
        Some(b) => println!("ACCEPT {} {}", path, size_of_built(&b)),
        None => println!("REJECT {}", path),
    }
}

// On the process's main thread, as oxc's driver: glibc gives a thread its own heap, and a parse on one took
// up to 10% longer. The parser recurses per nesting level, so run.sh raises the main thread's stack limit.
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let check = args.len() > 1 && args[1] == "--check";
    let files = if check { &args[2..] } else { &args[1..] };
    if files.is_empty() {
        eprintln!("usage: mono-bench [--check] <file.ts>...");
        std::process::exit(1);
    }
    for path in files {
        let src = match std::fs::read_to_string(path) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("read {}: {}", path, e);
                continue;
            }
        };
        if check { mono_check_one(path, &src) } else { mono_bench_one(path, &src) }
    }
}
