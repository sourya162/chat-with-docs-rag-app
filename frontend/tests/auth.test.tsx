import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "@/lib/auth";
import { getToken } from "@/lib/session";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function Probe() {
  const { state, login } = useAuth();
  const [error, setError] = useState("");
  return (
    <>
      <p>{state.status}</p>
      <p>{error}</p>
      <button type="button" onClick={() => login("a@b.co", "password1").catch((e: Error) => setError(`failed: ${e.message}`))}>
        log in
      </button>
    </>
  );
}

async function renderAndLogin() {
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );
  await screen.findByText("anonymous");
  fireEvent.click(screen.getByRole("button", { name: "log in" }));
}

describe("AuthProvider login", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  it("clears the token when the post-login /auth/me check fails (5xx)", async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { token: "valid.jwt" }))
      .mockResolvedValueOnce(json(500, { error: "internal error" }));
    await renderAndLogin();
    await screen.findByText("failed: internal error");
    expect(getToken()).toBeNull();
    expect(screen.getByText("anonymous")).toBeTruthy();
  });

  it("clears the token when the post-login check can't reach the server", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { token: "valid.jwt" })).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await renderAndLogin();
    await screen.findByText(/^failed: Could not reach the server/);
    expect(getToken()).toBeNull();
  });

  it("clears the token when the post-login check returns 401", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { token: "valid.jwt" })).mockResolvedValueOnce(json(401, { error: "unauthorized" }));
    await renderAndLogin();
    await screen.findByText(/^failed: /);
    expect(getToken()).toBeNull();
    expect(screen.getByText("anonymous")).toBeTruthy();
  });

  it("keeps the token and logs in when the check succeeds", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { token: "valid.jwt" })).mockResolvedValueOnce(json(200, { id: "u", email: "a@b.co" }));
    await renderAndLogin();
    await screen.findByText("authenticated");
    expect(getToken()).toBe("valid.jwt");
  });
});
