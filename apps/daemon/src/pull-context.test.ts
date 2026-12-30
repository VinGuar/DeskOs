/**
 * M5-T01 part 2b: what the real GitHub connector stores is what `pack-swe`
 * reads, wired as the daemon wires them, and stays in its workspace.
 */
import path from "node:path";
import type { HttpFetch } from "@deskos/connector-github";
import {
  type ContextSubject,
  contextProviderPoint,
  EventBus,
  gatherContext,
  PackCatalog,
  workItemSchema,
} from "@deskos/core";
import { swePack } from "@deskos/pack-swe";
import { FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, expect, it } from "vitest";
import { builtInConnectors } from "./connectors.ts";
import { OWNER, WorkspaceRuntime } from "./workspace-runtime.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const NOW = new Date(Date.now() - 60_000).toISOString();
const SHA = "a".repeat(40);
const SITE = "https://github.com/octo/garden";
const person = (login: string, id: number) => ({ login, id });
const times = { created_at: NOW, updated_at: NOW };
const answers: Record<string, unknown> = {
  "/user": person("octo", 1),
  "/repos/octo/garden/pulls": [
    {
      id: 900,
      number: 12,
      state: "open",
      title: "Pond filter",
      body: "Fixes #7",
      html_url: `${SITE}/pull/12`,
      user: person("octo", 1),
      ...times,
      closed_at: null,
      merged_at: null,
      requested_reviewers: [person("ana", 4)],
      head: { ref: "topic", sha: SHA },
      base: { ref: "main", sha: "b".repeat(40) },
    },
  ],
  "/repos/octo/garden/pulls/12/reviews": [
    {
      id: 901,
      user: person("kim", 2),
      body: "",
      state: "CHANGES_REQUESTED",
      html_url: `${SITE}/pull/12#r`,
      submitted_at: NOW,
      commit_id: SHA,
    },
  ],
  "/repos/octo/garden/actions/runs": {
    workflow_runs: [
      {
        id: 902,
        name: "Build",
        display_title: "Pond filter",
        head_branch: "topic",
        head_sha: SHA,
        run_number: 1,
        event: "push",
        status: "completed",
        conclusion: "failure",
        html_url: `${SITE}/actions/runs/902`,
        ...times,
      },
    ],
  },
  [`/repos/octo/garden/commits/${SHA}/status`]: {
    state: "success",
    sha: SHA,
    total_count: 1,
    statuses: [
      {
        id: 903,
        state: "success",
        context: "preview",
        description: null,
        target_url: null,
        updated_at: NOW,
      },
    ],
  },
};
const comment = (login: string, body: string) => ({
  author: { login },
  body,
  state: "SUBMITTED",
  url: `${SITE}/pull/12#d1`,
  createdAt: NOW,
});
const thread = (path: string, isResolved: boolean) => ({
  isResolved,
  isOutdated: false,
  path,
  line: 3,
  comments: { totalCount: 1, nodes: [comment("kim", "The pump runs dry")] },
});
answers["/graphql"] = {
  data: {
    repository: {
      open: {
        nodes: [
          {
            number: 12,
            url: `${SITE}/pull/12`,
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [thread("src/pump.ts", false), thread("src/pipe.ts", true)],
            },
          },
        ],
      },
      closed: { nodes: [] },
    },
  },
};
const github: HttpFetch = async (href) => Response.json(answers[new URL(href).pathname] ?? []);

function subject(): ContextSubject {
  const title = "Water";
  const item = workItemSchema.parse({
    id: "w1",
    type: "work-item",
    title,
    created_at: NOW,
    updated_at: NOW,
    links: [`${SITE}/issues/7`],
  });
  return { id: "w1", title, status: item.status, path: "Work/w1.md", item, body: "" };
}

it("tells of a pull request the GitHub connector brought in, in its own workspace only", async () => {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const open = async (id: string, connectors: object[]) => {
    const w = await WorkspaceRuntime.open({
      config: {
        id,
        name: id,
        type: "side-project",
        path: path.join(t.dir, id),
        packs: ["swe"],
        connectors: connectors as { id: string; kind: string; provider: string }[],
      },
      catalog: new PackCatalog([swePack]),
      keychain: new FakeKeychain(),
      bus: new EventBus(),
      connectorProviders: builtInConnectors({ fetch: github }),
      syncConnectors: false,
    });
    cleanups.push(() => w.close(0));
    const provider = w.packs
      .contributions(contextProviderPoint)
      .find((c) => c.id === "swe.pull-requests");
    if (!provider) throw new Error("not contributed");
    const facts = () =>
      gatherContext({
        providers: [{ id: provider.id, provider: provider.value }],
        subject: subject(),
        signal: new AbortController().signal,
      });
    return { w, facts };
  };
  const one = await open("one", [
    { id: "gh", kind: "vcs", provider: "github", repositories: ["octo/garden"] },
  ]);
  const two = await open("two", []);
  await one.w.setConnectorToken("gh", ["fake", "one", "value"].join("-"), OWNER);
  expect(await one.w.sync.sync("gh")).toMatchObject({ outcome: "ok" });

  const { facts, failed } = await one.facts();
  expect(failed).toEqual([]);
  expect(facts.map((f) => `${f.label}: ${f.value}`)).toEqual([
    "Linked pull request: #12 Pond filter: open",
    "Reviews of #12: changes requested by kim; waiting for ana",
    "Unresolved comments of #12: 1 (kim on src/pump.ts)",
    "Checks of #12: 1 failed (Build), 1 passed",
  ]);
  // Each leads to an item the app can open.
  for (const { source_ref: ref = "" } of facts) {
    expect(await one.w.syncedSource.open(ref.replace(/^item:/, ""))).toMatchObject({
      kind: "item",
    });
  }
  expect(await two.facts()).toEqual({ facts: [], failed: [] });
});
