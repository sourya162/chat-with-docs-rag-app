import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, SESSION_ENDED, listDocuments, login, setUnauthorizedHandler, uploadDocument } from "@/lib/api";
import { getToken, setToken } from "@/lib/session";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("api client", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let onUnauthorized: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    onUnauthorized = vi.fn<() => void>();
    setUnauthorizedHandler(onUnauthorized);
  });

  it("sends the token only as a Bearer header, never in the URL", async () => {
    setToken("tok.en.value");
    fetchMock.mockResolvedValue(jsonResponse(200, { documents: [] }));
    await listDocuments();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/documents");
    expect(url).not.toContain("tok.en.value");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer tok.en.value");
  });

  it("a 401 on a protected call clears the token and logs out", async () => {
    setToken("expired");
    fetchMock.mockResolvedValue(jsonResponse(401, { error: "unauthorized" }));
    const err = await listDocuments().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect((err as ApiError).message).toBe(SESSION_ENDED);
    expect(getToken()).toBeNull();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("a 401 from login is a credentials error, not a logout", async () => {
    setToken("still-here");
    fetchMock.mockResolvedValue(jsonResponse(401, { error: "invalid email or password" }));
    const err = await login("a@b.co", "wrong-password").catch((e: unknown) => e);
    expect((err as ApiError).message).toBe("invalid email or password");
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(getToken()).toBe("still-here");
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get("authorization")).toBeNull();
  });

  it("login stores the token", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { token: "new.jwt" }));
    await login("a@b.co", "password1");
    expect(getToken()).toBe("new.jwt");
  });

  it("shows the server's {error} text (413)", async () => {
    setToken("t");
    fetchMock.mockResolvedValue(jsonResponse(413, { error: "file too large (max 20 MB)" }));
    const file = new File(["%PDF-"], "a.pdf", { type: "application/pdf" });
    await expect(uploadDocument(file)).rejects.toMatchObject({ status: 413, message: "file too large (max 20 MB)" });
  });

  it("a non-JSON error body gets a generic message", async () => {
    setToken("t");
    fetchMock.mockResolvedValue(new Response("<html>Bad Gateway</html>", { status: 502 }));
    await expect(listDocuments()).rejects.toMatchObject({ status: 502, message: "Request failed (502)." });
  });

  it("a dropped upload connection explains the likely cause", async () => {
    setToken("t");
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const file = new File(["%PDF-"], "a.pdf", { type: "application/pdf" });
    await expect(uploadDocument(file)).rejects.toMatchObject({ status: 0, message: expect.stringContaining("20 MB") });
  });
});
