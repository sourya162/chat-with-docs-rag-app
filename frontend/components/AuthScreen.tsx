"use client";
import { type FormEvent, useId, useState } from "react";
import { useAuth } from "@/lib/auth";
import { buttonPrimary, card, errorText, input, label } from "./ui";

type Mode = "login" | "register";

export function AuthScreen({ notice }: { notice: string | null }) {
  const { login, register } = useAuth();
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const emailId = useId();
  const passwordId = useId();
  const hintId = useId();

  const switchMode = (next: Mode) => {
    setMode(next);
    setError(null);
  };

  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); // never a GET: the password must not end up in the URL
    setBusy(true);
    setError(null);
    try {
      if (mode === "login") await login(email, password);
      else await register(email, password);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
      setPassword("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-12">
      <div className="w-full max-w-sm">
        <h1 className="mb-1 text-xl font-semibold tracking-tight">Chat with your documents</h1>
        <p className="mb-8 text-sm text-stone-600">Upload PDFs, ask questions, get answers with page citations.</p>

        <div className={`${card} p-6`}>
          <div role="tablist" aria-label="Account" className="mb-6 grid grid-cols-2 rounded-lg bg-stone-100 p-1 text-sm">
            {(["login", "register"] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                onClick={() => switchMode(m)}
                className={`rounded-md py-1.5 font-medium ${mode === m ? "bg-white text-stone-900 shadow-sm" : "text-stone-600 hover:text-stone-900"}`}
              >
                {m === "login" ? "Log in" : "Create account"}
              </button>
            ))}
          </div>

          {notice && mode === "login" && !error && (
            <p className="mb-4 rounded-lg bg-accent-soft px-3 py-2 text-sm text-accent-strong" role="status">
              {notice}
            </p>
          )}

          <form method="post" onSubmit={onSubmit} className="space-y-4" noValidate>
            <div>
              <label htmlFor={emailId} className={label}>
                Email
              </label>
              <input
                id={emailId}
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={input}
              />
            </div>
            <div>
              <label htmlFor={passwordId} className={label}>
                Password
              </label>
              <input
                id={passwordId}
                type="password"
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-describedby={mode === "register" ? hintId : undefined}
                className={input}
              />
              {mode === "register" && (
                <p id={hintId} className="mt-1 text-xs text-stone-500">
                  At least 8 characters.
                </p>
              )}
            </div>

            <div aria-live="polite">{error && <p className={errorText}>{error}</p>}</div>

            <button type="submit" disabled={busy || !email || !password} className={`${buttonPrimary} w-full`}>
              {busy ? "Please wait…" : mode === "login" ? "Log in" : "Create account"}
            </button>
          </form>
        </div>
      </div>
    </main>
  );
}
