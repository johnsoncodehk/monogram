// node edit-emit.ts <monogram source tree> <out dir> <grammar>: the three targets of <grammar> from that
// tree emitted with total parsing (the emit option `recovery`, which gives each its total document),
// laid out for the edit sessions of test/bench-rust-profile/run.sh: <out>/ts.mts;
// <out>/go/{go.mod, parser/parser.go, main.go (= go-edit.go), vg_*}; <out>/rs/{Cargo.toml,
// src/main.rs (= the Rust parser + test/bench-rust-profile/edit-tail.rs)}, release profile with
// `debug = true` as run.sh's profiled builds (symbols only; codegen unchanged).
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [root, out, name] = process.argv.slice(2);
if (!root || !out || !name) throw new Error('usage: edit-emit.ts <monogram source tree> <out dir> <grammar>');
const { emitParser, tsTarget, goTarget, rustTarget } = await import(root + '/src/emit.ts');
const grammar = (await import(root + '/' + name + '.ts')).default;
const opts = { recovery: true };
mkdirSync(join(out, 'go', 'parser'), { recursive: true });
mkdirSync(join(out, 'rs', 'src'), { recursive: true });
writeFileSync(join(out, 'ts.mts'), emitParser(grammar, tsTarget, opts));
writeFileSync(join(out, 'go', 'go.mod'), 'module consumer\n\ngo 1.21\n');
writeFileSync(join(out, 'go', 'parser', 'parser.go'), emitParser(grammar, goTarget, opts));
copyFileSync(new URL('./go-edit.go', import.meta.url), join(out, 'go', 'main.go'));
for (const f of ['vg_amd64.go', 'vg_amd64.s', 'vg_other.go']) copyFileSync(new URL('./' + f, import.meta.url), join(out, 'go', f));
const crate = `mono-edit-${name}`;
writeFileSync(join(out, 'rs', 'Cargo.toml'), `[package]\nname = "${crate}"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n\n[profile.release]\ndebug = true\n`);
writeFileSync(join(out, 'rs', 'src', 'main.rs'), emitParser(grammar, rustTarget, opts) + readFileSync(new URL('../bench-rust-profile/edit-tail.rs', import.meta.url), 'utf8'));
