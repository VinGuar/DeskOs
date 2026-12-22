import type { IconName } from "./icons.tsx";

/**
 * Agent tool calls in plain words: "Read src/a.js", "Ran npm test". The input
 * is untrusted agent output; this only picks fields to show as text.
 */

export type StepKind = "read" | "list" | "edit" | "run" | "search" | "web" | "plan" | "other";

export interface ToolStep {
  kind: StepKind;
  icon: IconName;
  /** What the agent did, such as "Read" or "Ran". */
  verb: string;
  /** What it did it to, such as a path or a command. May be empty. */
  target: string;
}

const MAX_TARGET = 160;

function record(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

function clipEnd(text: string): string {
  return text.length > MAX_TARGET ? `${text.slice(0, MAX_TARGET - 1)}…` : text;
}

function clipStart(text: string): string {
  return text.length > MAX_TARGET ? `…${text.slice(-(MAX_TARGET - 1))}` : text;
}

/** A path inside the sandbox, shown from the sandbox folder. Others stay whole. */
export function shortPath(path: string, root?: string): string {
  if (path.length === 0) return "";
  const p = path.replace(/\\/g, "/");
  if (root) {
    const r = root.replace(/\\/g, "/").replace(/\/+$/, "");
    if (p.toLowerCase() === r.toLowerCase()) return ".";
    if (p.toLowerCase().startsWith(`${r.toLowerCase()}/`)) return clipStart(p.slice(r.length + 1));
  }
  return clipStart(p);
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return clipEnd(text.trim().includes("\n") ? `${line} …` : line);
}

function quoted(text: string): string {
  return text.length > 0 ? `"${clipEnd(text)}"` : "";
}

function within(what: string, where: string): string {
  return where && where !== "." ? `${what} in ${where}` : what;
}

/** The first short text field, for tools this list does not know. */
function anyText(input: Record<string, unknown>): string {
  for (const v of Object.values(input)) {
    if (typeof v === "string" && v.trim().length > 0) return firstLine(v);
  }
  return "";
}

export function describeTool(tool: string, input: unknown, root?: string): ToolStep {
  const i = record(input);
  const text = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : "");
  const path = (k: string) => shortPath(text(k), root);
  switch (tool) {
    case "Read":
    case "NotebookRead":
      return {
        kind: "read",
        icon: "file",
        verb: "Read",
        target: path("file_path") || path("notebook_path") || path("path"),
      };
    case "Write":
      return { kind: "edit", icon: "edit", verb: "Wrote", target: path("file_path") };
    case "Edit":
    case "MultiEdit":
      return { kind: "edit", icon: "edit", verb: "Edited", target: path("file_path") };
    case "NotebookEdit":
      return { kind: "edit", icon: "edit", verb: "Edited", target: path("notebook_path") };
    case "LS":
      return { kind: "list", icon: "folder", verb: "Listed", target: path("path") || "." };
    case "Glob":
      return {
        kind: "search",
        icon: "search",
        verb: "Found files",
        target: within(clipEnd(text("pattern")), path("path")),
      };
    case "Grep":
      return {
        kind: "search",
        icon: "search",
        verb: "Searched for",
        target: within(quoted(text("pattern")), path("path")),
      };
    case "Bash":
      return { kind: "run", icon: "terminal", verb: "Ran", target: firstLine(text("command")) };
    case "BashOutput":
      return { kind: "run", icon: "terminal", verb: "Read command output", target: "" };
    case "KillShell":
    case "KillBash":
      return { kind: "run", icon: "terminal", verb: "Stopped a command", target: "" };
    case "WebFetch":
      return { kind: "web", icon: "globe", verb: "Opened", target: clipEnd(text("url")) };
    case "WebSearch":
      return {
        kind: "search",
        icon: "globe",
        verb: "Searched the web for",
        target: quoted(text("query")),
      };
    case "TodoWrite": {
      const todos = Array.isArray(i.todos) ? i.todos.length : 0;
      return {
        kind: "plan",
        icon: "list",
        verb: "Updated its plan",
        target: todos > 0 ? `${todos} ${todos === 1 ? "step" : "steps"}` : "",
      };
    }
    case "Task":
    case "Agent":
      return {
        kind: "other",
        icon: "layers",
        verb: "Started a helper",
        target: firstLine(text("description")),
      };
    default:
      return { kind: "other", icon: "tool", verb: tool || "Used a tool", target: anyText(i) };
  }
}

const PHRASES: Record<Exclude<StepKind, "plan">, [string, string]> = {
  read: ["read", "file"],
  list: ["listed", "folder"],
  edit: ["edited", "file"],
  run: ["ran", "command"],
  search: ["searched", "time"],
  web: ["opened", "page"],
  other: ["used", "other tool"],
};

/** "Read 2 files, ran 1 command": what a group of steps did. */
export function stepsSummary(steps: readonly { kind: StepKind }[]): string {
  const parts: string[] = [];
  for (const kind of ["read", "list", "search", "edit", "run", "web", "other"] as const) {
    const n = steps.filter((s) => s.kind === kind).length;
    if (n === 0) continue;
    const [verb, noun] = PHRASES[kind];
    parts.push(`${verb} ${n} ${n === 1 ? noun : `${noun}s`}`);
  }
  if (steps.some((s) => s.kind === "plan")) parts.push("updated its plan");
  const text = parts.join(", ");
  if (text.length === 0) return steps.length === 1 ? "1 step" : `${steps.length} steps`;
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}
