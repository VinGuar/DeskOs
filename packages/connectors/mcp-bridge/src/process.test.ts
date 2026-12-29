import { writeFileSync } from "node:fs";
import path from "node:path";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpClient } from "./client.ts";
import { endpoints } from "./endpoints.ts";
import { startServer } from "./process.ts";

const FIXTURE = path.join(import.meta.dirname, "server.fixture.ts");
const signal = new AbortController().signal;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup(mode = "", env: Record<string, string> = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const args = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
  const ends: Promise<void>[] = [];
  const client = new McpClient({
    start: () => {
      const server = startServer(
        { command: process.execPath, args: [...args, FIXTURE, mode], cwd: t.dir, env },
        { ...process.env, DESKOS_TEST_PRIVATE: "not for servers" },
      );
      ends.push(new Promise((resolve) => server.onExit(() => resolve())));
      return server;
    },
  });
  // Windows cannot delete the folder a server still runs in.
  cleanups.push(() => {
    client.close();
    return Promise.all(ends);
  });
  return { client, dir: t.dir };
}

async function ask(client: McpClient): Promise<Record<string, string>> {
  const { items } = await client.get(endpoints.resources(), signal);
  return Object.fromEntries(items.map((r) => [r.uri.slice("test:".length), r.name]));
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const gone = (pid: number) =>
  vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 10_000, interval: 50 });

describe("startServer", () => {
  it("runs a real server in its folder, with only the environment it is given", async () => {
    const { client, dir } = setup("", { SERVER_SETTING: "for this one" });
    const { env = "{}", cwd } = await ask(client);
    expect(cwd).toBe(dir);
    const seen = JSON.parse(env) as Record<string, string>;
    expect(seen.SERVER_SETTING).toBe("for this one");
    expect(seen.DESKOS_TEST_PRIVATE).toBeUndefined();
    expect(Object.keys(seen).map((k) => k.toUpperCase())).toContain("PATH");
  });

  it("ends a server by closing its input", async () => {
    const { client } = setup();
    const pid = Number((await ask(client)).pid);
    expect(isRunning(pid)).toBe(true);
    client.close();
    await gone(pid);
  });

  it("kills a server that goes on, also one a launcher started", async () => {
    for (const mode of ["deaf", "both"]) {
      const { client } = setup(mode);
      const pid = Number((await ask(client)).pid);
      client.close();
      await gone(pid);
    }
  });

  // On Windows the server ends with its launcher.
  it.skipIf(process.platform === "win32")(
    "kills a server whose launcher ended first and left it running",
    async () => {
      const { client } = setup("both");
      const { pid: server, launcher } = await ask(client);
      // Ended by the test once the server has answered: one that ends by itself can be
      // gone before a slow machine has started the server, and then nothing is answered.
      process.kill(Number(launcher), "SIGTERM");
      await vi.waitFor(() => expect(isRunning(Number(launcher))).toBe(false), {
        timeout: 10_000,
        interval: 50,
      });
      // Nothing more can be asked: Node closes the input of a process that ended.
      expect(isRunning(Number(server))).toBe(true);
      client.close();
      await gone(Number(server));
    },
  );

  it("says when the program does not exist", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const client = new McpClient({
      start: () => startServer({ command: "deskos-no-such-program", args: [], cwd: t.dir }),
    });
    await expect(client.get(endpoints.resources(), signal)).rejects.toThrow(
      /program not found|could not start the MCP server \(ENOENT\)/,
    );
  });

  it.runIf(process.platform === "win32")(
    "does not quote an argument that a .cmd program cannot be given",
    () => {
      const t = makeTempDir();
      cleanups.push(t.cleanup);
      const command = path.join(t.dir, "tool.cmd");
      writeFileSync(command, "@echo off\r\n");
      const start = () => startServer({ command, args: ["50%private"], cwd: t.dir });
      expect(start).toThrow(/an argument for the MCP server has a character/);
      expect(start).not.toThrow(/private/);
    },
  );
});
