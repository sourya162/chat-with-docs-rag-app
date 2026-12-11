"use client";
import { type FormEvent, useId, useState } from "react";
import { useAuth } from "@/lib/auth";
import { type AuthMode, validateEmail, validatePassword } from "@/lib/validation";
import { buttonPrimary, card, errorText, fieldErrorText, input, label } from "./ui";

type Mode = AuthMode;
type FieldErrors = { email: string | null; password: string | null };
const NO_FIELD_ERRORS: FieldErrors = { email: null, password: null };

export const ACCOUNT_CREATED = "Account created. Log in now.";

export function AuthScreen({ notice }: { notice: string | null }) {
  const { login, register } = useAuth();
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>(NO_FIELD_ERRORS);
  const emailId = useId();
  const passwordId = useId();
  const hintId = useId();
  const emailErrorId = useId();
  const passwordErrorId = useId();

  const switchMode = (next: Mode) => {
    setMode(next);
    setError(null);
    setSuccess(null);
    setFieldErrors(NO_FIELD_ERRORS);
  };

  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); // never a GET: the password must not end up in the URL
    setError(null);
    setSuccess(null);
    const checked = { email: validateEmail(email), password: validatePassword(password, mode) };
    setFieldErrors(checked);
    if (checked.email || checked.password) return; // nothing is sent
    setBusy(true);
    try {
      if (mode === "login") await login(email, password);
      else {
        await register(email, password);
        setMode("login");
        setEmail(email.trim());
        setPassword("");
        setSuccess(ACCOUNT_CREATED);
      }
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
                className={`press rounded-md py-1.5 font-medium ${mode === m ? "bg-white text-stone-900 shadow-sm" : "text-stone-600 hover:text-stone-900"}`}
              >
                {m === "login" ? "Log in" : "Create account"}
              </button>
            ))}
          </div>

          {/* keyed by mode: remounts, so the panel fades in on every tab switch */}
          <div key={mode} className="anim-fade-in">
            {success && mode === "login" && !error && (
              <p className="mb-4 rounded-lg bg-accent-soft px-3 py-2 text-sm text-accent-strong" role="status">
                {success}
              </p>
            )}

            {notice && !success && mode === "login" && !error && (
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
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setFieldErrors((f) => ({ ...f, email: null }));
                  }}
                  aria-invalid={fieldErrors.email ? true : undefined}
                  aria-describedby={fieldErrors.email ? emailErrorId : undefined}
                  className={input}
                />
                {fieldErrors.email && (
                  <p id={emailErrorId} className={fieldErrorText}>
                    {fieldErrors.email}
                  </p>
                )}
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
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setFieldErrors((f) => ({ ...f, password: null }));
                  }}
                  aria-invalid={fieldErrors.password ? true : undefined}
                  aria-describedby={
                    [mode === "register" ? hintId : null, fieldErrors.password ? passwordErrorId : null].filter(Boolean).join(" ") ||
                    undefined
                  }
                  className={input}
                />
                {fieldErrors.password && (
                  <p id={passwordErrorId} className={fieldErrorText}>
                    {fieldErrors.password}
                  </p>
                )}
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
      </div>
    </main>
  );
}
