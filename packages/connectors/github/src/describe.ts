import {
  described,
  fieldLines,
  type ItemDescription,
  purgedNote,
  type RawItem,
} from "@deskos/core";
import { COMMENT } from "./comment.ts";

const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
const login = (v: unknown): string | undefined => text(record(v)?.login);
const logins = (v: unknown): string | undefined => {
  if (!Array.isArray(v)) return undefined;
  const names = v.map(login).filter((n): n is string => n !== undefined);
  return names.length > 0 ? names.join(", ") : undefined;
};
const labelNames = (v: unknown): string | undefined => {
  if (!Array.isArray(v)) return undefined;
  const names = v
    .map((l) => (typeof l === "string" ? l : text(record(l)?.name)))
    .filter((n): n is string => n !== undefined && n !== "");
  return names.length > 0 ? names.join(", ") : undefined;
};

/**
 * GitHub's items in words, for Ask (F13). Pull requests and issues take a
 * comment as a reply, addressed `owner/name#12`; reviews answer on their pull
 * request.
 */
export function describeGitHub(item: RawItem & { purged_at?: string }): ItemDescription | null {
  const data = record(item.data);
  const repository = text(data?.repository);
  if (!data || !repository) return null;
  const where: [string, string | undefined] = ["Repository", `${repository} (GitHub)`];
  const comment = (n: number | undefined) =>
    n === undefined ? {} : { reply: { type: COMMENT, target: `${repository}#${n}` } };

  switch (item.kind) {
    case "pull_request": {
      const n = num(data.number);
      const state =
        text(data.merged_at) !== undefined
          ? "merged"
          : data.draft === true && data.state === "open"
            ? "open, draft"
            : text(data.state);
      const lines = fieldLines([
        where,
        ["Pull request", n === undefined ? undefined : `#${n}`],
        ["State", state],
        ["Author", login(data.user)],
        ["From", text(record(data.head)?.ref)],
        ["Into", text(record(data.base)?.ref)],
        ["Assignees", logins(data.assignees)],
        ["Review asked of", logins(data.requested_reviewers)],
        ["Updated", text(data.updated_at)],
      ]);
      return described(
        "item",
        `Pull request #${n ?? "?"}: ${text(data.title) ?? "(no title)"}`,
        lines,
        text(data.body) ?? purgedNote(item),
        { link: data.html_url, ...comment(n) },
      );
    }
    case "issue": {
      const n = num(data.number);
      const lines = fieldLines([
        where,
        ["Issue", n === undefined ? undefined : `#${n}`],
        ["State", [text(data.state), text(data.state_reason)].filter(Boolean).join(", ")],
        ["Author", login(data.user)],
        ["Assignees", logins(data.assignees)],
        ["Labels", labelNames(data.labels)],
        ["Updated", text(data.updated_at)],
      ]);
      return described(
        "item",
        `Issue #${n ?? "?"}: ${text(data.title) ?? "(no title)"}`,
        lines,
        text(data.body) ?? purgedNote(item),
        { link: data.html_url, ...comment(n) },
      );
    }
    case "review": {
      const n = num(data.pull_number);
      const state = text(data.state)?.toLowerCase().replace(/_/g, " ");
      const lines = fieldLines([
        where,
        ["Pull request", n === undefined ? undefined : `#${n}`],
        ["Reviewer", login(data.user)],
        ["Verdict", state],
        ["When", item.occurred_at],
      ]);
      return described(
        "item",
        `Review of pull request #${n ?? "?"} by ${login(data.user) ?? "someone"}: ${state ?? "comment"}`,
        lines,
        text(data.body) ?? purgedNote(item),
        { link: data.html_url, ...comment(n) },
      );
    }
    case "review.threads": {
      const n = num(data.pull_number);
      const threads = Array.isArray(data.threads) ? data.threads.map(record) : [];
      const comments = Array.isArray(data.comments) ? data.comments.map(record) : [];
      const count = `${data.complete === false ? "at least " : ""}${threads.length}`;
      const each = threads.map((t, i) => {
        const line = num(t?.line);
        const place = `${text(t?.path) ?? "?"}${line === undefined ? "" : `, line ${line}`}`;
        const about = `${place}${t?.outdated === true ? " (the code changed since)" : ""}, by ${text(t?.by) ?? "someone"}`;
        const said = comments
          .filter((c) => c?.thread === i)
          .map((c) => `${text(c?.by) ?? "someone"}: ${text(c?.text) ?? "(empty)"}`);
        const more = said.length > 0 ? (num(t?.count) ?? 0) - said.length : 0;
        return [about, ...said, ...(more > 0 ? [`(${more} more)`] : [])].join("\n");
      });
      const lines = fieldLines([
        where,
        ["Pull request", n === undefined ? undefined : `#${n}`],
        ["Not resolved", count],
        ["Latest", item.occurred_at],
      ]);
      const note = purgedNote(item);
      return described(
        "item",
        `Unresolved review comments on pull request #${n ?? "?"}: ${count}`,
        lines,
        [...each, ...(note === undefined ? [] : [note])].join("\n\n"),
        { link: data.html_url, ...comment(n) },
      );
    }
    case "commit": {
      const inner = record(data.commit);
      const message = text(inner?.message);
      const author = record(inner?.author);
      const lines = fieldLines([
        where,
        ["Commit", text(data.sha)?.slice(0, 12)],
        ["Author", login(data.author) ?? text(author?.name)],
        ["When", item.occurred_at],
      ]);
      return described(
        "item",
        `Commit ${text(data.sha)?.slice(0, 7) ?? ""}: ${message?.split("\n")[0] ?? "(no message)"}`,
        lines,
        message,
        { link: data.html_url },
      );
    }
    case "check.run": {
      const name = text(data.name) ?? text(data.display_title) ?? "a run";
      const lines = fieldLines([
        where,
        ["Run", `${name} #${num(data.run_number) ?? "?"}`],
        ["Title", text(data.display_title)],
        ["Started by", text(data.event)],
        ["Status", text(data.status)],
        ["Result", text(data.conclusion)],
        ["Updated", item.occurred_at],
      ]);
      const result = text(data.conclusion) ?? text(data.status) ?? "unknown";
      return described("item", `Check ${name}: ${result}`, lines, undefined, {
        link: data.html_url,
      });
    }
    case "check.status": {
      const statuses = Array.isArray(data.statuses) ? data.statuses.map(record) : [];
      const each = statuses
        .filter((s): s is Record<string, unknown> => s !== undefined)
        .map(
          (s) =>
            `- ${text(s.context) ?? "?"}: ${text(s.state) ?? "?"}${text(s.description) ? `, ${text(s.description)}` : ""}`,
        )
        .join("\n");
      const lines = fieldLines([
        where,
        ["Commit", text(data.sha)?.slice(0, 12)],
        ["Overall", text(data.state)],
        ["Updated", item.occurred_at],
      ]);
      return described(
        "item",
        `Checks on ${text(data.sha)?.slice(0, 7) ?? "a commit"}: ${text(data.state) ?? "unknown"}`,
        lines,
        each,
      );
    }
    case "deployment": {
      const status = record(data.status);
      const env = text(data.environment) ?? "an environment";
      const lines = fieldLines([
        where,
        ["Environment", env],
        ["Ref", text(data.ref)],
        ["By", login(data.creator)],
        ["State", text(status?.state)],
        ["About", text(status?.description) ?? text(data.description)],
        ["Updated", item.occurred_at],
      ]);
      return described(
        "item",
        `Deployment to ${env}: ${text(status?.state) ?? "pending"}`,
        lines,
        undefined,
        { link: text(status?.environment_url) ?? text(status?.log_url) },
      );
    }
    default:
      return null;
  }
}
