import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FakeLinuxSystem } from "./fake-desk.ts";
import { launchEnv, realSystem, which } from "./system.ts";

const root = mkdtempSync(path.join(os.tmpdir(), "deskos-linux-")).replace(/\\/g, "/");
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

function write(file: string, text: string) {
  const full = `${root}/${file}`;
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
}

const app = (name: string, extra = "") =>
  `[Desktop Entry]\nType=Application\nName=${name}\nExec=${name.toLowerCase()} %U\n${extra}`;

describe("launchEnv", () => {
  it("keeps the session and drops dev-shell noise and secrets", () => {
    const value = ["not", "real"].join("-");
    const env = launchEnv({
      PATH: "/home/me/x/node_modules/.bin:/usr/local/bin:/usr/bin:/home/me/node_modules/.bin/",
      DISPLAY: ":0",
      XAUTHORITY: "/run/user/1000/gdm/Xauthority",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      HOME: "/home/me",
      LANG: "en_US.UTF-8",
      npm_config_cache: "/x",
      PNPM_HOME: "/x",
      pnpm_config_x: "/x",
      INIT_CWD: "/x",
      NODE_OPTIONS: "--inspect",
      NODE_PATH: "/x",
      COREPACK_HOME: "/x",
      VITEST_WORKER_ID: "1",
      DESKOS_HOME: "/x",
      GITHUB_TOKEN: value,
      OPENAI_API_KEY: value,
      AWS_SECRET_ACCESS_KEY: value,
      MYSQL_PASSWORD: value,
      gh_token: value,
      NOT_SET: undefined,
    });
    expect(env).toEqual({
      PATH: "/usr/local/bin:/usr/bin",
      DISPLAY: ":0",
      XAUTHORITY: "/run/user/1000/gdm/Xauthority",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      HOME: "/home/me",
      LANG: "en_US.UTF-8",
    });
  });

  it("leaves PATH out when there was none", () => {
    expect(launchEnv({ HOME: "/home/me" })).toEqual({ HOME: "/home/me" });
  });
});

describe("which", () => {
  it("finds a program in PATH's full-path folders, in order", () => {
    const system = new FakeLinuxSystem();
    system.executables = new Set(["/usr/bin/code", "/opt/bin/code", "/usr/bin/xterm"]);
    const env = { PATH: "bin:/opt/bin:/usr/bin" };
    expect(which(system, "code", env)).toBe("/opt/bin/code");
    expect(which(system, "xterm", env)).toBe("/usr/bin/xterm");
    expect(which(system, "nope", env)).toBeNull();
    expect(which(system, "./code", env)).toBeNull();
    expect(which(system, "code", {})).toBeNull();
  });
});

describe("realSystem", () => {
  it("reads text files, and nothing that is missing or huge", () => {
    const small = write("text/small.txt", "hello");
    const big = write("text/big.txt", "x".repeat(1024 * 1024 + 1));
    expect(realSystem.readText(small)).toBe("hello");
    expect(realSystem.readText(big)).toBeNull();
    expect(realSystem.readText(`${root}/text/missing.txt`)).toBeNull();
  });

  it("tells programs from folders and missing files", () => {
    expect(realSystem.isExecutable(process.execPath)).toBe(true);
    expect(realSystem.isExecutable(root)).toBe(false);
    expect(realSystem.isExecutable(`${root}/missing`)).toBe(false);
    expect(realSystem.realpath(`${root}/missing`)).toBeNull();
    expect(realSystem.realpath(process.execPath)).toBeTruthy();
  });

  it("reads desktop entries, higher folders first, Hidden ones masking lower ones", () => {
    write("high/applications/a.desktop", app("Alpha"));
    write("high/applications/hidden.desktop", "[Desktop Entry]\nType=Application\nHidden=true\n");
    write("high/applications/kde4/b.desktop", app("Beta"));
    write("high/applications/notes.txt", app("Not an entry"));
    write("high/applications/.cache/x.desktop", app("Dot folder"));
    write("high/applications/big.desktop", app("Big", `Comment=${"x".repeat(70 * 1024)}\n`));
    write("high/applications/link.desktop", "[Desktop Entry]\nType=Link\nName=L\nURL=x\n");
    write("low/applications/a.desktop", app("Alpha (system)"));
    write("low/applications/c.desktop", app("Gamma"));
    write("low/applications/hidden.desktop", app("Masked"));
    const entries = realSystem.scanEntries([
      `${root}/high/applications`,
      `${root}/missing/applications`,
      `${root}/low/applications`,
    ]);
    expect(entries.map((e) => [e.id, e.name])).toEqual([
      ["a", "Alpha"],
      ["kde4-b", "Beta"],
      ["c", "Gamma"],
    ]);
    expect(entries[0]?.exec).toEqual(["alpha", "%U"]);
  });

  it("starts a program on its own and gives its process id", async () => {
    const pid = await realSystem.start(
      // Not the test folder: Windows cannot delete a folder a running program is in.
      { command: process.execPath, args: ["-e", "setTimeout(() => {}, 50)"], cwd: os.tmpdir() },
      process.env,
    );
    expect(pid).toBeGreaterThan(0);
    await expect(
      realSystem.start({ command: `${root}/missing-program`, args: [] }, process.env),
    ).rejects.toThrow(/ENOENT/);
  });
});
