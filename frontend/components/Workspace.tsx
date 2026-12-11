"use client";
import { useAuth } from "@/lib/auth";
import { buttonQuiet } from "./ui";

export function Workspace({ email }: { email: string }) {
  const { logout } = useAuth();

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
      <main className="mx-auto grid max-w-6xl gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[2fr_3fr] lg:py-8" />
    </div>
  );
}
