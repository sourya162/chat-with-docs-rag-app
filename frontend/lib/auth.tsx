"use client";
// Session state for the whole page. The token itself stays in lib/session.ts; this only tracks
// whether we're logged in, the email to show, and why we were logged out.
import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import * as api from "./api";
import { clearToken, getToken } from "./session";

type AuthState =
  | { status: "checking" }
  | { status: "anonymous"; notice: string | null }
  | { status: "authenticated"; email: string };

interface AuthContextValue {
  state: AuthState;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: "checking" });

  useEffect(() => {
    api.setUnauthorizedHandler(() => setState({ status: "anonymous", notice: api.SESSION_ENDED }));
    let cancelled = false;
    // A stored token from before a reload: confirm it's still valid (and the user still exists).
    const restore = async (): Promise<AuthState> => {
      if (!getToken()) return { status: "anonymous", notice: null };
      try {
        const user = await api.me();
        return { status: "authenticated", email: user.email };
      } catch (err) {
        if (err instanceof api.ApiError && err.status === 401) return { status: "anonymous", notice: api.SESSION_ENDED };
        clearToken();
        return { status: "anonymous", notice: err instanceof Error ? err.message : null };
      }
    };
    void restore().then((next) => {
      if (!cancelled) setState(next);
    });
    return () => {
      cancelled = true;
      api.setUnauthorizedHandler(null);
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    await api.login(email, password);
    let user: { email: string };
    try {
      user = await api.me();
    } catch (err) {
      // Never keep a token while the UI says "logged out" (a 401 already cleared it; 5xx/network didn't).
      clearToken();
      throw err;
    }
    setState({ status: "authenticated", email: user.email });
  }, []);

  // No auto-login: the user goes back to the Log in tab and signs in with what they just chose.
  const register = useCallback(async (email: string, password: string) => {
    await api.register(email, password);
  }, []);

  const logout = useCallback(() => {
    clearToken();
    setState({ status: "anonymous", notice: null });
  }, []);

  const value = useMemo(() => ({ state, login, register, logout }), [state, login, register, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth outside AuthProvider");
  return ctx;
}
