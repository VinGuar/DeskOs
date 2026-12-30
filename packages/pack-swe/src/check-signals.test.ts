import { connectedItems, type RawItem, SyncedItemStore } from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, expect, it } from "vitest";
import { CheckSignals } from "./check-signals.ts";

const cleanups: (() => unknown)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const REPO = "octo/garden";
const PAGE = `https://github.com/${REPO}/pull/1`;
const at = (minute: number) => new Date(Date.UTC(2026, 11, 30, 9, minute)).toISOString();
const pull = (fields: object = {}): RawItem => ({
  source_id: "pull:1",
  kind: "pull_request",
  occurred_at: at(1),
  data: {
    repository: REPO,
    number: 1,
    title: "Pond filter",
    state: "open",
    draft: false,
    merged_at: null,
    html_url: PAGE,
    head: { ref: "topic", sha: "sha1" },
    me: ["author"],
    ...fields,
  },
});
const run = (id: number, name: string, conclusion: string | null, sha = "sha1"): RawItem => ({
  source_id: `run:${id}`,
  kind: "check.run",
  occurred_at: at(id),
  data: {
    repository: REPO,
    id,
    name,
    event: "push",
    head_sha: sha,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
  },
});

async function setup(stored: RawItem[]) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock();
  const store = new SyncedItemStore({ internalDir: t.dir, workspaceId: "ws", clock });
  await store.store("gh", stored);
  const items = connectedItems(store, { describing: () => [{ id: "gh", kind: "vcs" }] });
  const signals = new CheckSignals(items);
  const find = () => signals.find(new AbortController().signal);
  return { store, find };
}

it("names the failed checks of the owner's pull request, until they pass", async () => {
  const s = await setup([
    pull(),
    run(2, "test", "failure"),
    run(3, "lint", "timed_out"),
    run(4, "build", "success"),
    run(5, "deploy", "action_required"),
  ]);
  expect(await s.find()).toEqual([
    {
      connector: "gh",
      source_id: "pull:1",
      page: PAGE,
      text: "Checks failed on your pull request: lint, test",
      points: 15,
      at: at(3),
    },
  ]);
  await s.store.store("gh", [run(6, "test", "success"), run(7, "lint", "success")]);
  expect(await s.find()).toMatchObject([
    { text: "Checks on your pull request need action: deploy", points: 10, at: at(5) },
  ]);
  await s.store.store("gh", [run(8, "deploy", null)]);
  expect(await s.find()).toEqual([]);
});

it("counts a commit status", async () => {
  const statuses = [{ context: "ci/outside", state: "error" }];
  const status = {
    source_id: "status:1",
    kind: "check.status",
    occurred_at: at(2),
    data: { repository: REPO, sha: "sha1", statuses },
  };
  const s = await setup([pull(), status]);
  expect(await s.find()).toMatchObject([
    { text: "Checks failed on your pull request: ci/outside" },
  ]);
});

it.each([
  ["somebody else's", { me: ["reviewer"] }],
  ["one of an unknown owner", { me: undefined }],
  ["a draft", { draft: true }],
  ["a closed one", { state: "closed" }],
  ["one with a newer commit", { head: { ref: "topic", sha: "sha2" } }],
])("says nothing about %s", async (_, fields) => {
  const s = await setup([pull(fields), run(2, "test", "failure")]);
  expect(await s.find()).toEqual([]);
});
