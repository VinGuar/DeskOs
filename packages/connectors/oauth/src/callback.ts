import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Clock } from "@deskos/core";
import { sameText } from "./pkce.ts";

/** What the service's redirect said. */
export type CallbackResult = { readonly code: string } | { readonly error: string };

export interface CallbackListener {
  readonly redirectUri: string;
  /** Settles once, with the first redirect that carries the right `state`. */
  readonly result: Promise<CallbackResult>;
  close(): Promise<void>;
}

const MAX_CODE = 4096;

/**
 * Waits for the browser to come back from the sign-in page, on a free port of
 * this machine only. Any page or program can call that port, so a request
 * without the right `state` is refused and the wait goes on: it can neither
 * hand in its own code nor cancel the owner's sign-in.
 */
export async function listenForCallback(
  state: string,
  clock: Clock,
  /** What the redirect address calls this machine. It listens on 127.0.0.1 either way. */
  name: "127.0.0.1" | "localhost" = "127.0.0.1",
): Promise<CallbackListener> {
  let settle: (result: CallbackResult) => void = () => {};
  const result = new Promise<CallbackResult>((resolve) => {
    settle = resolve;
  });
  let done = false;
  let host = "";
  const server = createServer((req, res) => {
    // The Host check keeps out pages that point their own domain at this machine.
    if (req.headers.host !== host) return answer(res, 400, "Wrong address.");
    if (req.method !== "GET") return answer(res, 405, "Not allowed.");
    const target = req.url ?? "/";
    // Some malformed targets do not parse, and a throw here would end the process.
    if (!URL.canParse(target, `http://${host}`)) return answer(res, 400, "Wrong address.");
    const url = new URL(target, `http://${host}`);
    if (url.pathname !== "/") return answer(res, 404, "Nothing here.");
    const given = only(url.searchParams, "state");
    if (given === null || !sameText(given, state)) {
      return answer(res, 400, "This does not belong to the sign-in DeskOS started.");
    }
    if (done) return answer(res, 400, "This sign-in was already used.");
    const code = only(url.searchParams, "code");
    const error = only(url.searchParams, "error");
    if (error !== null) {
      done = true;
      answer(res, 200, "The sign-in did not go through. You can close this tab.");
      return settle({ error });
    }
    if (code === null || code === "" || code.length > MAX_CODE) {
      return answer(res, 400, "The answer has no usable code.");
    }
    done = true;
    answer(res, 200, "DeskOS has the answer. Close this tab and go back to DeskOS.");
    settle({ code });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  host = `${name}:${(server.address() as AddressInfo).port}`;
  return {
    redirectUri: `http://${host}`,
    result,
    // Answers say `connection: close`, so the last page still arrives; idle connections go now.
    close: () =>
      new Promise((resolve) => {
        const force = clock.setTimeout(() => server.closeAllConnections(), 1000);
        server.close(() => {
          force.cancel();
          resolve();
        });
        server.closeIdleConnections();
      }),
  };
}

/** Null when missing or given twice. */
function only(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? (values[0] ?? null) : null;
}

/** Fixed texts only: nothing from the request is repeated. */
function answer(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    connection: "close",
  });
  res.end(`${text}\n`);
}
