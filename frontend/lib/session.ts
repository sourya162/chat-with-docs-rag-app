// The only place the JWT lives: sessionStorage, so it survives a reload but not closing the tab,
// and is not shared with other tabs. Readable by any script on this origin (XSS), which is why
// nothing the server sends is ever rendered as HTML.
const KEY = "ragapp.token";

export function getToken(): string | null {
  try {
    return window.sessionStorage.getItem(KEY);
  } catch {
    return null; // storage disabled
  }
}

export function setToken(token: string): void {
  window.sessionStorage.setItem(KEY, token);
}

export function clearToken(): void {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // storage disabled: nothing stored
  }
}
