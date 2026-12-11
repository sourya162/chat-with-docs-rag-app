"use client";
import { useCallback, useState } from "react";
import { useAuth } from "@/lib/auth";
import { ChatPanel } from "./ChatPanel";
import { DocumentsPanel } from "./DocumentsPanel";
import { buttonQuiet } from "./ui";

export function Workspace({ email }: { email: string }) {
  const { logout } = useAuth();
  // Bumped when documents disappear (delete, or a re-upload replacing an old version): the backend
  // removes the Q&A that cited them, so the chat history must be fetched again.
  const [chatEpoch, setChatEpoch] = useState(0);
  const onDocumentsRemoved = useCallback(() => setChatEpoch((n) => n + 1), []);

  return (
    <div className="min-h-dvh">
      <header className="border-b border-stone-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <h1 className="text-base font-semibold tracking-tight">Chat with your documents</h1>
          <div className="flex min-w-0 items-center gap-3">
            <span className="hidden truncate text-sm text-stone-600 sm:inline">{email}</span>
            <button type="button" onClick={logout} className={buttonQuiet}>
              Log out
            </button>
          </div>
        </div>
      </header>
      <main className="mx-auto grid max-w-6xl items-start gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[2fr_3fr] lg:py-8">
        <DocumentsPanel onDocumentsRemoved={onDocumentsRemoved} />
        <ChatPanel epoch={chatEpoch} />
      </main>
    </div>
  );
}
