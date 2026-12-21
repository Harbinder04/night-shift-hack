import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SnapshotFile } from "../tools/local-snapshot.js";

export const functionalTest = "TestNightShiftCounterContract";

const functionalSource = `package counter

import (
    "sync"
    "sync/atomic"
    "testing"
)

func TestNightShiftCounterContract(t *testing.T) {
    var counter Counter
    requireValue := func(want int64) {
        t.Helper()
        var got int64
        switch value := any(&counter.value).(type) {
        case *int: got = int64(*value)
        case *int32: got = int64(*value)
        case *int64: got = *value
        case *atomic.Int32: got = int64(value.Load())
        case *atomic.Int64: got = value.Load()
        default: t.Fatalf("unsupported counter value representation: %T", value)
        }
        if got != want { t.Fatalf("counter after %d increments: got %d", want, got) }
    }
    requireValue(0)
    for n := int64(1); n <= 17; n++ {
        counter.Increment()
        requireValue(n)
    }
    var workers sync.WaitGroup
    start := make(chan struct{})
    for range 4 {
        workers.Add(1)
        go func() {
            defer workers.Done()
            <-start
            for range 1000 { counter.Increment() }
        }()
    }
    close(start)
    workers.Wait()
    requireValue(4017)
}
`;

// This trusted program parses candidate source; it does not build or load the candidate package.
// Limit the fixture to ordinary in-process counter implementations, not test/process hooks.
const sourceGuard = `package main

import (
    "fmt"
    "go/ast"
    "go/parser"
    "go/token"
    "strconv"
    "strings"
)

func check() string {
    file, err := parser.ParseFile(token.NewFileSet(), "counter.go", nil, parser.ParseComments)
    if err != nil { return "invalid Go source" }
    if file.Name.Name != "counter" { return "unexpected package" }
    for _, imp := range file.Imports {
        path, err := strconv.Unquote(imp.Path.Value)
        if err != nil || (path != "sync" && path != "sync/atomic") {
            return "unsupported import; only sync and sync/atomic are allowed"
        }
    }
    for _, group := range file.Comments {
        for _, comment := range group.List {
            body := strings.TrimSpace(comment.Text[2:])
            for _, prefix := range []string{"go:", "+build", "line ", "line\\t", "extern ", "export "} {
                if strings.HasPrefix(body, prefix) { return "compiler or build directive is not allowed" }
            }
        }
    }
    for _, decl := range file.Decls {
        switch d := decl.(type) {
        case *ast.FuncDecl:
            if d.Body == nil || (d.Recv == nil && (d.Name.Name == "init" || d.Name.Name == "TestMain")) {
                return "external declarations and test or initialization hooks are not allowed"
            }
        case *ast.GenDecl:
            if d.Tok == token.VAR {
                for _, spec := range d.Specs {
                    if len(spec.(*ast.ValueSpec).Values) != 0 { return "package variable initializers are not allowed" }
                }
            }
        }
    }
    allowed := ast.Inspect
    bad := false
    allowed(file, func(node ast.Node) bool {
        if id, ok := node.(*ast.Ident); ok {
            switch id.Name {
            case "print", "println", "panic": bad = true
            }
        }
        return !bad
    })
    if bad { return "test output and panic hooks are not allowed" }
    return ""
}

func main() {
    if why := check(); why != "" {
        fmt.Println("NIGHT_SHIFT_SOURCE_REJECTED: " + why)
    } else {
        fmt.Println("NIGHT_SHIFT_SOURCE_ALLOWED")
    }
}
`;

const smokeSource = `package smoke
import "testing"
func TestRaceToolchain(t *testing.T) {}
`;

export const preflightCommand = ["/bin/sh", "-ec", [
  "result=$(go run ../control/guard.go)",
  'printf "%s\\n" "$result"',
  '[ "$result" = NIGHT_SHIFT_SOURCE_ALLOWED ] || exit 3',
  "go test -race -count=1 ../control/smoke_test.go",
].join("\n")] as const;

export const raceSmokeCommand = ["go", "test", "-race", "-count=1", "../control/smoke_test.go"] as const;

export async function makeVerificationWorkspace(files: readonly SnapshotFile[], local = false) {
  const root = await mkdtemp(join(local ? "/tmp" : tmpdir(), "night-shift-verify-"));
  const input = join(root, "input");
  const cwd = join(input, "source");
  const control = join(input, "control");
  const runtimeConfig = join(root, "runtime-config");
  const close = () => rm(root, { recursive: true, force: true });
  try {
    await mkdir(input, { mode: 0o755 });
    await mkdir(cwd, { mode: 0o755 });
    await mkdir(control, { mode: 0o755 });
    await mkdir(runtimeConfig, { mode: 0o700 });
    for (const { name, contents } of files) {
      const destination = join(cwd, name);
      if (local) await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
      await writeFile(destination, contents, { flag: "wx", mode: 0o444 });
    }
    const controls = local ? { "smoke_test.go": smokeSource } : {
      "guard.go": sourceGuard, "functional_test.go": functionalSource, "smoke_test.go": smokeSource,
      "overlay.json": JSON.stringify({ Replace: { "nightshift_verifier_test.go": "../control/functional_test.go" } }),
    };
    for (const [name, source] of Object.entries(controls)) await writeFile(join(control, name), source, { flag: "wx", mode: 0o444 });
    return { root, input, cwd, runtimeConfig, close, ...(local ? { local } : {}) };
  } catch (error) {
    await close();
    throw error;
  }
}

export type VerificationWorkspace = Awaited<ReturnType<typeof makeVerificationWorkspace>>;
