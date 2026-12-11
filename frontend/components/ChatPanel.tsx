"use client";
import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError, ask, chatHistory } from "@/lib/api";
import { MAX_QUESTION_CHARS, codePointLength } from "@/lib/text";
import type { ChatExchange } from "@/lib/types";
import { Exchange } from "./Exchange";
import { Skeleton } from "./Skeleton";
import { buttonPrimary, card, errorText } from "./ui";

function message(err: unknown): string {
  if (err instanceof ApiError && err.status === 503) return `${err.message}. Please try again in a moment.`;
  return err instanceof Error ? err.message : "Something went wrong.";
}

/** `epoch` changes when documents were removed: their cited Q&A is gone server-side, so reload. */
export function ChatPanel({ epoch }: { epoch: number }) {
  const [history, setHistory] = useState<ChatExchange[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const inputId = useId();
  const counterId = useId();

  const applyHistory = useCallback((messages: ChatExchange[]) => {
    setHistory(messages);
    setLoadError(null);
  }, []);
  const applyError = useCallback((err: unknown) => {
    if (!(err instanceof ApiError && err.status === 401)) setLoadError(message(err));
  }, []);

  useEffect(() => {
    chatHistory().then(applyHistory, applyError);
  }, [epoch, applyHistory, applyError]);

  // Newest last: keep the end in view when something is added.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [history, pending]);

  const trimmed = question.trim();
  const count = codePointLength(trimmed);
  const tooLong = count > MAX_QUESTION_CHARS;
  const busy = pending !== null;
  const canSend = !busy && count > 0 && !tooLong;

  const send = async () => {
    if (!canSend) return;
    const q = trimmed;
    setPending(q);
    setAskError(null);
    setQuestion("");
    try {
      const answer = await ask(q);
      const exchange: ChatExchange = { id: `local-${Date.now()}`, question: q, createdAt: new Date().toISOString(), ...answer };
      setHistory((h) => [...(h ?? []), exchange]);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setAskError(message(err));
      setQuestion(q); // nothing was saved: give the question back so a retry is one keypress
    } finally {
      setPending(null);
    }
  };

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void send();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends; Shift+Enter is a newline; Enter while an IME is composing confirms the composition.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <section aria-labelledby={headingId} className={`${card} flex min-h-[28rem] flex-col lg:h-[calc(100dvh-8rem)]`}>
      <div className="border-b border-stone-100 px-5 py-4 sm:px-6">
        <h2 id={headingId} className="text-base font-semibold">
          Ask your documents
        </h2>
        <p className="mt-0.5 text-xs text-stone-500">Each question searches all your ready documents. Answers cite file, version and page.</p>
      </div>

      <div ref={scrollRef} className="flex-1 overflow-y-auto px-5 py-5 sm:px-6" aria-busy={busy}>
        {loadError && <p className={`${errorText} mb-4`}>{loadError}</p>}
        {history === null ? (
          <div aria-label="Loading chat history" className="space-y-4">
            <Skeleton className="ml-auto h-9 w-1/2 rounded-2xl" />
            <Skeleton className="h-20 w-5/6 rounded-2xl" />
          </div>
        ) : history.length === 0 && !pending ? (
          <div className="flex h-full flex-col items-center justify-center py-10 text-center">
            <p className="text-sm font-medium text-stone-700">No questions yet</p>
            <p className="mt-1 max-w-xs text-sm text-stone-500">
              Once a document is ready, ask something like “What was total revenue in 2024?”
            </p>
          </div>
        ) : (
          <ol className="space-y-6">
            {history.map((m) => (
              <Exchange key={m.id} question={m.question} answer={m.answer} found={m.found} citations={m.citations} />
            ))}
            {pending !== null && (
              <li className="space-y-3">
                <div className="ml-auto max-w-[85%] rounded-2xl rounded-br-md bg-stone-100 px-4 py-2.5">
                  <p className="whitespace-pre-wrap break-words text-sm text-stone-900">{pending}</p>
                </div>
                <div className="max-w-[95%] rounded-2xl rounded-bl-md border border-stone-200 px-4 py-3" role="status">
                  <span className="sr-only">Waiting for the answer…</span>
                  <Skeleton className="mb-2 h-3 w-4/5" />
                  <Skeleton className="mb-2 h-3 w-3/5" />
                  <Skeleton className="h-3 w-2/5" />
                </div>
              </li>
            )}
          </ol>
        )}
      </div>

      <form onSubmit={onSubmit} className="border-t border-stone-100 px-5 py-4 sm:px-6">
        {askError && <p className={`${errorText} mb-3`} role="alert">{askError}</p>}
        <label htmlFor={inputId} className="sr-only">
          Your question
        </label>
        <textarea
          id={inputId}
          rows={2}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={busy}
          placeholder="Ask a question about your documents…"
          aria-describedby={counterId}
          aria-invalid={tooLong}
          className="w-full resize-none rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm placeholder:text-stone-400 focus:border-accent disabled:bg-stone-50"
        />
        <div className="mt-2 flex items-center justify-between gap-3">
          <p id={counterId} className={`text-xs ${tooLong ? "font-medium text-red-700" : "text-stone-500"}`}>
            {count} / {MAX_QUESTION_CHARS}
            {tooLong ? " (too long)" : " · Enter to send, Shift+Enter for a new line"}
          </p>
          <button type="submit" disabled={!canSend} className={buttonPrimary}>
            {busy ? "Thinking…" : "Ask"}
          </button>
        </div>
      </form>
    </section>
  );
}
