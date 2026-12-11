"use client";
import { AuthScreen } from "@/components/AuthScreen";
import { Skeleton } from "@/components/Skeleton";
import { Workspace } from "@/components/Workspace";
import { AuthProvider, useAuth } from "@/lib/auth";

function Gate() {
  const { state } = useAuth();
  if (state.status === "checking") {
    return (
      <main className="mx-auto max-w-sm px-4 py-24" aria-busy="true" aria-label="Loading">
        <Skeleton className="mb-3 h-6 w-2/3" />
        <Skeleton className="h-48 w-full" />
      </main>
    );
  }
  if (state.status === "anonymous") return <AuthScreen notice={state.notice} />;
  return <Workspace email={state.email} />;
}

export default function Home() {
  return (
    <AuthProvider>
      <Gate />
    </AuthProvider>
  );
}
