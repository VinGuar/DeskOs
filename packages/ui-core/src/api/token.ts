export const TOKEN_STORAGE_KEY = "deskos.token";

/** The parts of `window` token handling touches, so tests can pass plain objects. */
export interface TokenWindow {
  location: { hash: string; pathname: string; search: string };
  history: { replaceState(data: unknown, unused: string, url?: string): void };
  sessionStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
}

const TOKEN = /^[A-Za-z0-9_-]{20,200}$/;

/**
 * Takes the daemon token from `#token=...`, keeps it in sessionStorage, and
 * removes it from the address bar so it does not linger in history or get
 * copied with the URL. Falls back to a token stored earlier in this tab.
 */
export function takeToken(win: TokenWindow): string | null {
  const hash = win.location.hash.startsWith("#") ? win.location.hash.slice(1) : win.location.hash;
  const params = new URLSearchParams(hash);
  const fromHash = params.get("token");
  if (fromHash !== null) {
    params.delete("token");
    const rest = params.toString();
    win.history.replaceState(
      null,
      "",
      `${win.location.pathname}${win.location.search}${rest ? `#${rest}` : ""}`,
    );
    if (TOKEN.test(fromHash)) {
      win.sessionStorage.setItem(TOKEN_STORAGE_KEY, fromHash);
      return fromHash;
    }
  }
  const stored = win.sessionStorage.getItem(TOKEN_STORAGE_KEY);
  return stored !== null && TOKEN.test(stored) ? stored : null;
}

/** Forget the token, for example after the daemon rejects it. */
export function forgetToken(win: Pick<TokenWindow, "sessionStorage">): void {
  win.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
}
