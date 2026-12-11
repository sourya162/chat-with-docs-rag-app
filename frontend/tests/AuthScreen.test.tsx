import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthScreen } from "@/components/AuthScreen";
import { AuthProvider } from "@/lib/auth";
import { getToken } from "@/lib/session";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;

async function renderScreen() {
  render(
    <AuthProvider>
      <AuthScreen notice={null} />
    </AuthProvider>,
  );
  // let the provider's restore() settle (no token -> no fetch)
  await Promise.resolve();
}

const emailInput = () => screen.getByLabelText("Email") as HTMLInputElement;
const passwordInput = () => screen.getByLabelText("Password") as HTMLInputElement;
const tab = (name: string) => screen.getByRole("tab", { name });

function fill(email: string, password: string) {
  fireEvent.change(emailInput(), { target: { value: email } });
  fireEvent.change(passwordInput(), { target: { value: password } });
}

function submit() {
  fireEvent.submit(emailInput().form!);
}

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

describe("AuthScreen register", () => {
  it("does not log in: switches to Log in, prefills the email, shows the message", async () => {
    fetchMock.mockResolvedValueOnce(json(201, { id: "u", email: "new@b.co" }));
    await renderScreen();
    fireEvent.click(tab("Create account"));
    fill("  new@b.co ", "password1");
    submit();

    expect(await screen.findByText("Account created. Log in now.")).toBeTruthy();
    expect(tab("Log in").getAttribute("aria-selected")).toBe("true");
    expect(emailInput().value).toBe("new@b.co");
    expect(passwordInput().value).toBe("");
    expect(getToken()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/auth/register");
  });

  it("clears the message on a tab switch", async () => {
    fetchMock.mockResolvedValueOnce(json(201, { id: "u", email: "new@b.co" }));
    await renderScreen();
    fireEvent.click(tab("Create account"));
    fill("new@b.co", "password1");
    submit();
    await screen.findByText("Account created. Log in now.");
    fireEvent.click(tab("Create account"));
    fireEvent.click(tab("Log in"));
    expect(screen.queryByText("Account created. Log in now.")).toBeNull();
  });

  it("shows the server error and stays on Create account on failure", async () => {
    fetchMock.mockResolvedValueOnce(json(409, { error: "email already registered" }));
    await renderScreen();
    fireEvent.click(tab("Create account"));
    fill("dup@b.co", "password1");
    submit();
    expect(await screen.findByText(/email already registered/)).toBeTruthy();
    expect(tab("Create account").getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByText("Account created. Log in now.")).toBeNull();
  });
});
