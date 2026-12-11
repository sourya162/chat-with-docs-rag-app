import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AnswerText } from "@/components/AnswerText";
import { Exchange } from "@/components/Exchange";
import { splitMarkers } from "@/lib/citations";
import type { Citation } from "@/lib/types";

function renderAnswer(text: string, ns: number[] = [1, 2]) {
  const onSelect = vi.fn();
  const { container } = render(<AnswerText text={text} citationNumbers={ns} activeN={null} onSelect={onSelect} />);
  return { container, onSelect, p: container.querySelector("p")! };
}

/** Every element the renderer produced: only the wrapper <p> and chip <button>s are allowed. */
function tagsUnder(container: HTMLElement): string[] {
  return [...container.querySelectorAll("*")].map((el) => el.tagName);
}

describe("AnswerText with hostile input", () => {
  it.each([
    "<img src=x onerror=alert(1)>",
    "<script>alert(1)</script>",
    '<a href="javascript:alert(1)">click</a> [1]',
    "**bold** ![x](https://evil.example/x.png) <b>hi</b>",
    "&lt;img src=x&gt; &amp; [1]",
  ])("renders %j as literal text", (text) => {
    const { container, p } = renderAnswer(text);
    expect(container.querySelector("img, script, a, b, strong, iframe")).toBeNull();
    expect(tagsUnder(container).every((t) => t === "P" || t === "BUTTON")).toBe(true);
    // The visible text is the input, character for character (chips show only the number).
    expect(p.textContent).toBe(text.replace("[1]", "1"));
  });

  it("[9] with no matching citation stays plain text", () => {
    const { container, p } = renderAnswer("See [9].");
    expect(container.querySelector("button")).toBeNull();
    expect(p.textContent).toBe("See [9].");
  });

  it("[1, 2] becomes two chips", () => {
    const { container } = renderAnswer("Revenue grew [1, 2].");
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["1", "2"]);
    expect(tagsUnder(container)).toEqual(["P", "BUTTON", "BUTTON"]);
  });

  it("[1] becomes one chip that reports its number", () => {
    const { container, onSelect } = renderAnswer("Total is 42 [1].");
    const buttons = container.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    expect(onSelect).toHaveBeenCalledWith(1);
  });

  it("a chip whose text is markup is still text", () => {
    const { container } = renderAnswer("<script>x</script>[1]<img src=x onerror=alert(1)>");
    expect(container.querySelector("script, img")).toBeNull();
    expect(container.querySelectorAll("button")).toHaveLength(1);
  });
});

describe("splitMarkers", () => {
  it("keeps unknown numbers of a mixed group as text", () => {
    expect(splitMarkers("x [1, 9]", new Set([1]))).toEqual([
      { kind: "text", text: "x " },
      { kind: "chip", n: 1 },
      { kind: "text", text: "[9]" },
    ]);
  });

  it("ignores non-markers", () => {
    expect(splitMarkers("[a] [] [1,] [2026] [ 1 ]", new Set([1, 2026]))).toEqual([
      { kind: "text", text: "[a] [] [1,] [2026] [ 1 ]" },
    ]);
  });
});

describe("Exchange", () => {
  const citations: Citation[] = [
    { n: 1, documentId: "d1", filename: "<img src=x onerror=alert(1)>.pdf", version: 2, page: 4, snippet: "<script>alert(1)</script>" },
    { n: 2, documentId: "d2", filename: "b.pdf", version: 1, page: 9, snippet: "| Year | Revenue |\n| 2024 | 10 |" },
  ];

  it("clicking a chip highlights the matching citation; filenames and snippets are text", () => {
    const { container } = render(<Exchange question="<b>q</b>" answer="It was 10 [2]." found citations={citations} />);
    expect(container.querySelector("img, script, b")).toBeNull();
    expect(screen.getByText("<img src=x onerror=alert(1)>.pdf")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Source 2" }));
    const current = container.querySelector('li[aria-current="true"]');
    expect(current?.textContent).toContain("b.pdf");
    expect(current?.textContent).toContain("page 9");
  });

  it("not-found answers get their own style and no sources", () => {
    const { container } = render(
      <Exchange question="q" answer="I couldn't find this in your documents." found={false} citations={[]} />,
    );
    expect(container.querySelector('[data-not-found="true"]')?.textContent).toContain("I couldn't find this in your documents.");
    expect(container.querySelector('ol[aria-label="Sources"]')).toBeNull();
  });
});
