import { Fragment } from "react";
import Prism from "prismjs";
import "prismjs/components/prism-go";
import "prismjs/components/prism-typescript";
import "prismjs/components/prism-json";

export type DiffRow = { kind: "meta" | "hunk" | "context" | "added" | "removed"; before: number | null; after: number | null; text: string; mark: string; file: string | null };

export function parseDiff(patch: string, fallbackFile: string | null = null): DiffRow[] {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  let file = fallbackFile;
  let hunk: { before: number; after: number; oldLeft: number; newLeft: number } | null = null;
  return lines.map((line) => {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      hunk = { before: Number(header[1]), after: Number(header[3]), oldLeft: Number(header[2] ?? 1), newLeft: Number(header[4] ?? 1) };
      return { kind: "hunk", before: null, after: null, text: line, mark: "", file };
    }
    const mark = line.charAt(0);
    if (hunk) {
      const takesBefore = (mark === " " || mark === "-") && hunk.oldLeft > 0;
      const takesAfter = (mark === " " || mark === "+") && hunk.newLeft > 0;
      if (takesBefore || takesAfter) {
        const before = takesBefore ? hunk.before++ : null;
        const after = takesAfter ? hunk.after++ : null;
        if (takesBefore) hunk.oldLeft--;
        if (takesAfter) hunk.newLeft--;
        return { kind: mark === "+" ? "added" : mark === "-" ? "removed" : "context", before, after, text: line.slice(1), mark, file };
      }
      if (mark !== "\\") hunk = null;
    }
    if (!hunk && line.startsWith("--- ")) {
      const beforeFile = line.slice(4).split("\t", 1)[0] ?? "";
      file = beforeFile === "/dev/null" ? fallbackFile : beforeFile;
    }
    if (!hunk && line.startsWith("+++ ")) {
      const afterFile = line.slice(4).split("\t", 1)[0] ?? "";
      if (afterFile !== "/dev/null") file = afterFile;
    }
    return { kind: "meta", before: null, after: null, text: line, mark: "", file };
  });
}

function grammar(file: string | null): Prism.Grammar | undefined {
  const extension = file?.split(".").at(-1)?.toLowerCase();
  if (extension === "go") return Prism.languages.go;
  if (extension === "ts" || extension === "tsx" || extension === "mts" || extension === "cts") return Prism.languages.typescript;
  if (extension === "js" || extension === "jsx" || extension === "mjs" || extension === "cjs") return Prism.languages.javascript;
  if (extension === "json") return Prism.languages.json;
  return undefined;
}

function tokens(items: Array<string | Prism.Token>) {
  return items.map((item, index) => typeof item === "string" ? <Fragment key={index}>{item}</Fragment> :
    <span key={index} className={`token ${item.type}`}>{tokens(Array.isArray(item.content) ? item.content : [item.content])}</span>);
}

export function UnifiedDiff({ patch, file }: { patch: string; file: string | null }) {
  return <div className="scroll-frame diff-frame" role="region" aria-label="Unified diff, scrollable" tabIndex={0}>
    <table className="diff-table">
      <thead><tr><th scope="col" title="Before line number">Before</th><th scope="col" title="After line number">After</th><th scope="col">Patch</th></tr></thead>
      <tbody>{parseDiff(patch, file).map((row, index) => {
        const language = row.kind === "added" || row.kind === "removed" || row.kind === "context" ? grammar(row.file) : undefined;
        return <tr className={`diff-${row.kind}`} key={index}>
          <td>{row.before}</td><td>{row.after}</td><td><code>{row.mark}{language ? tokens(Prism.tokenize(row.text, language)) : row.text}</code></td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
