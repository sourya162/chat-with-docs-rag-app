import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentsPanel } from "@/components/DocumentsPanel";
import { setToken } from "@/lib/session";
import type { DocumentItem } from "@/lib/types";

const doc = (over: Partial<DocumentItem>): DocumentItem => ({
  id: "11111111-1111-4111-8111-111111111111",
  filename: "report.pdf",
  version: 1,
  status: "ready",
  error: null,
  size: 2048,
  created_at: "2026-12-01T10:00:00.000Z",
  ...over,
});

const listResponse = (documents: DocumentItem[]) =>
  new Response(JSON.stringify({ documents }), { status: 200, headers: { "content-type": "application/json" } });

describe("DocumentsPanel", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    setToken("t");
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.useRealTimers());

  it("rejects a non-PDF before sending anything", async () => {
    fetchMock.mockResolvedValue(listResponse([]));
    render(<DocumentsPanel onDocumentsRemoved={() => {}} />);
    await screen.findByText("No documents yet");
    const input = screen.getByLabelText("Upload PDF");
    fireEvent.change(input, { target: { files: [new File(["hi"], "notes.txt", { type: "text/plain" })] } });
    expect(await screen.findByText("Choose a PDF file.")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1); // only the initial list
  });

  it("shows the server's upload error text", async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "file must be a PDF" }), { status: 400 }));
    render(<DocumentsPanel onDocumentsRemoved={() => {}} />);
    await screen.findByText("No documents yet");
    fireEvent.change(screen.getByLabelText("Upload PDF"), {
      target: { files: [new File(["not really"], "fake.pdf", { type: "application/pdf" })] },
    });
    expect(await screen.findByText("file must be a PDF")).toBeTruthy();
  });

  it("shows the error reason and the re-upload notes", async () => {
    fetchMock.mockResolvedValue(
      listResponse([
        doc({ id: "a", version: 2, status: "processing" }),
        doc({ id: "b", version: 1, status: "ready" }),
        doc({ id: "c", filename: "scan.pdf", status: "error", error: "no extractable text (scanned PDF?)" }),
      ]),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<DocumentsPanel onDocumentsRemoved={() => {}} />);
    expect(await screen.findByText("Could not process: no extractable text (scanned PDF?)")).toBeTruthy();
    expect(screen.getByText("New version: replaces v1 when ready.")).toBeTruthy();
    expect(screen.getByText("Current version, searchable until v2 is ready.")).toBeTruthy();
  });

  it("polls every 2 s only while something is processing, and reports the replaced version", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const onRemoved = vi.fn();
    fetchMock
      .mockResolvedValueOnce(listResponse([doc({ id: "new", version: 2, status: "processing" }), doc({ id: "old" })]))
      .mockResolvedValueOnce(listResponse([doc({ id: "new", version: 2, status: "processing" }), doc({ id: "old" })]))
      .mockResolvedValue(listResponse([doc({ id: "new", version: 2, status: "ready" })]));
    render(<DocumentsPanel onDocumentsRemoved={onRemoved} />);
    await screen.findByText("New version: replaces v1 when ready.");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(screen.getByText("Updated to v2. The old version was removed.")).toBeTruthy());
    expect(onRemoved).toHaveBeenCalledTimes(1);

    // Nothing processing any more: no further polls.
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("deletes only after the explicit confirm step, then refreshes chat", async () => {
    const onRemoved = vi.fn();
    fetchMock
      .mockResolvedValueOnce(listResponse([doc({ id: "a" })]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(listResponse([]));
    render(<DocumentsPanel onDocumentsRemoved={onRemoved} />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete report.pdf version 1" }));
    expect(fetchMock).toHaveBeenCalledTimes(1); // nothing deleted yet
    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    await screen.findByText("No documents yet");
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/documents/a");
    expect(init.method).toBe("DELETE");
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });
});
