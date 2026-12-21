import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { parseDiff, UnifiedDiff } from "./diff";

afterEach(cleanup);

describe("unified diff", () => {
  it("counts old and new lines independently across files, hunks and zero-length ranges", () => {
    const patch = [
      "diff --git a/a.go b/a.go", "--- a/a.go", "+++ b/a.go", "@@ -3,3 +7,2 @@", " common", "-gone", "-old", "+new", "\\ No newline at end of file",
      "@@ -16,0 +25 @@", "+later", "diff --git a/b.go b/b.go", "--- a/b.go", "+++ /dev/null", "@@ -1 +0,0 @@", "-last", "",
    ].join("\r\n");
    const rows = parseDiff(patch);
    expect(rows.filter(({ before, after }) => before !== null || after !== null).map(({ kind, before, after, file }) => [kind, before, after, file])).toEqual([
      ["context", 3, 7, "b/a.go"], ["removed", 4, null, "b/a.go"], ["removed", 5, null, "b/a.go"], ["added", null, 8, "b/a.go"],
      ["added", null, 25, "b/a.go"], ["removed", 1, null, "a/b.go"],
    ]);
    expect(rows.filter(({ kind }) => kind === "hunk")).toHaveLength(3);
    expect(rows.find(({ text }) => text.startsWith("\\"))?.kind).toBe("meta");
  });

  it("preserves raw text safely, highlighting supported syntax without interpreting HTML", () => {
    const { container } = render(<UnifiedDiff patch={'@@ -1 +1 @@\n-var n = "previous"\n+var n = "<img src=none>"'} file="counter.go" />);
    const diff = screen.getByRole("region", { name: /unified diff/i });
    expect(within(diff).getAllByText("var", { selector: ".token.keyword" })).toHaveLength(2);
    expect(within(diff).getByText('"<img src=none>"')).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    expect(diff.tabIndex).toBe(-1);
    const focus = screen.getByRole("button", { name: "Focus scroll area: Unified diff" });
    expect(focus.tagName).toBe("BUTTON");
    expect(focus.getAttribute("aria-controls")).toBe(diff.id);
    expect(document.getElementById(focus.getAttribute("aria-describedby")!)?.textContent).toMatch(/arrow keys.*Tab/);
    focus.focus();
    expect(document.activeElement).toBe(focus);
    fireEvent.click(focus);
    expect(document.activeElement).toBe(diff);
  });
});
