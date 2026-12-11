import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPanel } from "@/components/ChatPanel";
import { setToken } from "@/lib/session";
import type { ChatExchange } from "@/lib/types";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const exchange = (id: string, question: string): ChatExchange => ({
  id,
  question,
  answer: `answer to ${question} [1]`,
  found: true,
  createdAt: "2026-12-01T10:00:00.000Z",
  citations: [{ n: 1, documentId: "d", filename: "a.pdf", version: 1, page: 3, snippet: "s" }],
});

describe("ChatPanel", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    setToken("t");
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  async function ready(messages: ChatExchange[] = []) {
    fetchMock.mockResolvedValueOnce(json(200, { messages }));
    const utils = render(<ChatPanel epoch={0} />);
    const box = await screen.findByLabelText("Your question");
    await waitFor(() => expect(screen.queryByLabelText("Loading chat history")).toBeNull());
    return { ...utils, box: box as HTMLTextAreaElement };
  }

  it("shows history in server order (newest last)", async () => {
    const { container } = await ready([exchange("1", "first"), exchange("2", "second")]);
    const text = container.textContent ?? "";
    expect(text.indexOf("first")).toBeLessThan(text.indexOf("second"));
  });

  it("counts emoji as one character each: 500 allowed, 501 blocked", async () => {
    const { box } = await ready();
    const ask = screen.getByRole("button", { name: "Ask" }) as HTMLButtonElement;
    fireEvent.change(box, { target: { value: "😀".repeat(500) } });
    expect(screen.getByText(/^500 \/ 500/)).toBeTruthy();
    expect(ask.disabled).toBe(false);
    fireEvent.change(box, { target: { value: "😀".repeat(501) } });
    expect(screen.getByText(/^501 \/ 500 \(too long\)/)).toBeTruthy();
    expect(ask.disabled).toBe(true);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(fetchMock).toHaveBeenCalledTimes(1); // history only
  });

  it("Enter sends the trimmed question, Shift+Enter does not", async () => {
    const { box } = await ready();
    fireEvent.change(box, { target: { value: "  what is the total?  " } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(json(200, { found: true, answer: "It is 42 [1].", citations: exchange("x", "y").citations }));
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByRole("button", { name: "Source 1" })).toBeTruthy();
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/chat");
    expect(JSON.parse(init.body as string)).toEqual({ question: "what is the total?" });
    expect(box.value).toBe("");
  });

  it("503 shows the busy message and gives the question back", async () => {
    const { box } = await ready();
    fireEvent.change(box, { target: { value: "hello?" } });
    fetchMock.mockResolvedValueOnce(json(503, { error: "answer service is busy, try again" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "answer service is busy, try again. Please try again in a moment.",
    );
    expect(box.value).toBe("hello?");
  });

  it("not-found answers are styled differently", async () => {
    const { box, container } = await ready();
    fireEvent.change(box, { target: { value: "unrelated?" } });
    fetchMock.mockResolvedValueOnce(json(200, { found: false, answer: "I couldn't find this in your documents.", citations: [] }));
    fireEvent.keyDown(box, { key: "Enter" });
    await screen.findByText("I couldn't find this in your documents.");
    expect(container.querySelector('[data-not-found="true"]')).not.toBeNull();
  });

  it("reloads history when epoch changes (a document was deleted)", async () => {
    const { rerender } = await ready([exchange("1", "about the deleted doc")]);
    expect(screen.getByText("about the deleted doc")).toBeTruthy();
    fetchMock.mockResolvedValueOnce(json(200, { messages: [] }));
    rerender(<ChatPanel epoch={1} />);
    await screen.findByText("No questions yet");
  });
});
