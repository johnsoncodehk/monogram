package main

// go-edit <open|keys> <doc|total> <file> <at> <rounds> <open> <typed>: one edit session of
// test/bench-targets/edit-sessions.ts through the Go target's document, under Callgrind
// (test/bench-rust-profile/run.sh, phase edit-sessions), collection toggled on and off around the
// measured part by a client request (vg_amd64.s; go-main.go says why a request and not
// --toggle-collect, and why the build tag and environment run.sh gives it).
//   keys: the document opened on the file (not measured), then every keystroke of the session (typed
//         at <at> one character per edit, deleted again one per edit, <rounds> times) measured.
//   open: the document of the same kind opened on the session's open state (the first <open> characters
//         of <typed> inserted): what the session's edits stand in for, a fresh parse. A state of the other
//         kind (accepted for a total document, rejected for a strict one) panics: edit-sessions.ts says why.
// Prints "<ACCEPT|REJECT> keys=<n> mallocs=<n> bytes=<n>": ACCEPT when the document's last text has a tree
// and no diagnostic;
// mallocs / bytes are the heap objects and bytes allocated inside the measured part
// (runtime.MemStats, read outside it; GOGC=off, so nothing is freed in between).
import (
	"fmt"
	"os"
	"runtime"
	"strconv"

	"consumer/parser"
)

var sink any

// toggleCollect is CALLGRIND_TOGGLE_COLLECT (callgrind.h: VG_USERREQ_TOOL_BASE('C','T') + 2).
func toggleCollect() { vgRequest(&[6]uint64{0x43540002}) }

type doc interface {
	edit(e parser.Edit)
	ok() bool
}
type sdoc struct{ d *parser.Doc }

func (s sdoc) edit(e parser.Edit) { s.d.Edit([]parser.Edit{e}) }
func (s sdoc) ok() bool           { return s.d.Root() >= 0 }

type tdoc struct{ d *parser.TotalDoc }

func (s tdoc) edit(e parser.Edit) { s.d.Edit([]parser.Edit{e}) }
func (s tdoc) ok() bool           { return len(s.d.Errors()) == 0 }

func open(kind, text string) doc {
	if kind == "doc" {
		return sdoc{parser.NewDoc(text)}
	}
	return tdoc{parser.NewTotalDoc(text)}
}

//go:noinline
func measuredOpen(kind, text string) doc {
	toggleCollect()
	d := open(kind, text)
	toggleCollect()
	return d
}

//go:noinline
func measuredKeys(d doc, at, rounds int, typed string) int {
	n := 0
	toggleCollect()
	for r := 0; r < rounds; r++ {
		for i := 0; i < len(typed); i++ {
			d.edit(parser.Edit{Start: at + i, End: at + i, Text: typed[i : i+1]})
			n++
		}
		for i := len(typed) - 1; i >= 0; i-- {
			d.edit(parser.Edit{Start: at + i, End: at + i + 1, Text: ""})
			n++
		}
	}
	toggleCollect()
	return n
}

// growStack grows this goroutine's stack to about 16 MB before anything is measured: a stack that grows
// inside the measured part is copied (runtime.newstack / copystack, walking the frames), and Callgrind,
// which tracks calls by the stack pointer, attributes the instructions around that switch differently
// from run to run (measured: about 1,000 instructions of a parse moved between functions and in or out
// of the count). With GOGC=off the stack is never shrunk again.
//
//go:noinline
func growStack(n int) byte {
	var buf [64 << 10]byte
	if n > 0 {
		buf[n%len(buf)] = growStack(n - 1)
	}
	return buf[0]
}

func main() {
	sink = growStack(256)
	if len(os.Args) != 8 {
		fmt.Fprintln(os.Stderr, "usage: go-edit <open|keys> <doc|total> <file> <at> <rounds> <open> <typed>")
		os.Exit(2)
	}
	mode, kind, path, typed := os.Args[1], os.Args[2], os.Args[3], os.Args[7]
	at, err1 := strconv.Atoi(os.Args[4])
	rounds, err2 := strconv.Atoi(os.Args[5])
	openN, err3 := strconv.Atoi(os.Args[6])
	b, err := os.ReadFile(path)
	if err != nil || err1 != nil || err2 != nil || err3 != nil || openN <= 0 || openN >= len(typed) || (kind != "doc" && kind != "total") {
		panic(fmt.Sprint("bad arguments ", os.Args[1:], err, err1, err2, err3))
	}
	text := string(b)
	var ms0, ms1 runtime.MemStats
	var d doc
	n := 0
	switch mode {
	case "keys":
		d = open(kind, text)
		runtime.ReadMemStats(&ms0)
		n = measuredKeys(d, at, rounds, typed)
		runtime.ReadMemStats(&ms1)
	case "open":
		state := text[:at] + typed[:openN] + text[at:]
		runtime.ReadMemStats(&ms0)
		d = measuredOpen(kind, state)
		runtime.ReadMemStats(&ms1)
		if d.ok() != (kind == "doc") {
			panic(fmt.Sprintf("the open state is accepted=%v, not a state of a %s session", d.ok(), kind))
		}
	default:
		panic("unknown mode " + mode)
	}
	sink = d
	v := "REJECT"
	if d.ok() {
		v = "ACCEPT"
	}
	fmt.Printf("%s keys=%d mallocs=%d bytes=%d\n", v, n, ms1.Mallocs-ms0.Mallocs, ms1.TotalAlloc-ms0.TotalAlloc)
}
