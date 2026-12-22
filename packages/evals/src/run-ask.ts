import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type AgentRunner,
  type ChatModel,
  type ChatModelEvent,
  type ChatModelRequest,
  JobRepository,
  PackCatalog,
} from "@deskos/core";
import { Daemon } from "@deskos/daemon";
import { FakeChatModel, FakeKeychain } from "@deskos/testkit";
import type { GroundingCase } from "./ask-grounding.fixtures.ts";
import type { CaseRun } from "./grade.ts";

/** Passes requests through and keeps a copy of each, for the isolation check. */
export class RecordingChatModel implements ChatModel {
  readonly label: string;
  readonly calls: ChatModelRequest[] = [];
  readonly #inner: ChatModel;

  constructor(inner: ChatModel) {
    this.#inner = inner;
    this.label = inner.label;
  }

  complete(request: ChatModelRequest, signal: AbortSignal): AsyncIterable<ChatModelEvent> {
    this.calls.push(structuredClone(request));
    return this.#inner.complete(request, signal);
  }
}

/**
 * Replays each case's recorded answer (SPEC 10.6, the CI side). A
 * `{{cite:<title>}}` becomes `[ref]` of the data section with that title, or
 * `[S999]` when no such section was sent, which the grader then catches.
 */
export function replayModel(cases: readonly GroundingCase[]): FakeChatModel {
  const byQuestion = new Map(cases.map((c) => [c.question, c]));
  return new FakeChatModel((req) => {
    const question = req.messages.at(-1)?.content ?? "";
    const c = byQuestion.get(question);
    if (!c) return "No recorded answer for this question.";
    return c.recorded.replace(/\{\{cite:([^}]+)\}\}/g, (_, title: string) => {
      const section = req.data?.find((d) => d.title === title);
      return `[${section ? section.ref : "S999"}]`;
    });
  });
}

/** Never used: grounding cases seed finished jobs and run no agent. */
const noAgents: AgentRunner = {
  run: () => {
    throw new Error("the grounding eval runs no agents");
  },
};

export interface RunOptions {
  cases: readonly GroundingCase[];
  model: ChatModel;
  /** An empty folder for the workspaces and config. */
  root: string;
  /** Model name or alias, written into each workspace's config. */
  modelName?: string;
  timeoutMs?: number;
  onCase?: (run: CaseRun) => void;
}

const workspaceOf = (c: GroundingCase) => `g-${c.id}`;
const otherOf = (c: GroundingCase) => `g-${c.id}-other`;

function writeFiles(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, ...rel.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

/**
 * Runs every case through a real daemon: one workspace per case (plus one
 * more for cases with `elsewhere`), seeded before start so the vault is
 * indexed, then asks the case's question in its own workspace.
 */
export async function runGrounding(opts: RunOptions): Promise<CaseRun[]> {
  const configDir = path.join(opts.root, "config");
  mkdirSync(configDir, { recursive: true });
  const ai = {
    enabled: true,
    ...(opts.modelName ? { chat_model: opts.modelName } : {}),
    ...(opts.timeoutMs ? { chat_timeout_ms: opts.timeoutMs } : {}),
  };
  const workspaces: { id: string; name: string; type: string; path: string; ai: typeof ai }[] = [];
  for (const c of opts.cases) {
    const dir = path.join(opts.root, workspaceOf(c));
    mkdirSync(dir, { recursive: true });
    writeFiles(dir, c.files ?? {});
    workspaces.push({ id: workspaceOf(c), name: c.id, type: "personal", path: dir, ai });
    if (c.jobs && c.jobs.length > 0) {
      const ids = c.jobs.map((j) => j.id);
      const repo = new JobRepository({
        internalDir: path.join(dir, ".deskos"),
        workspaceId: workspaceOf(c),
        newId: () => ids.shift() as string,
      });
      for (const j of c.jobs) {
        const job = await repo.create({
          title: j.title,
          instructions: j.instructions,
          source: "user",
          provider: "core.scratch",
        });
        // Finished, waiting for review: the queue leaves it alone on start.
        await repo.update(job.id, {
          state: "review",
          cost_total_usd: 0.4,
          last_run: {
            outcome: "success",
            finished_at: "2026-12-01T10:00:00.000Z",
            cost_usd: 0.4,
            turns: 3,
            result: j.result,
            errors: [],
          },
        });
      }
    }
    if (c.elsewhere) {
      const other = path.join(opts.root, otherOf(c));
      mkdirSync(other, { recursive: true });
      writeFiles(other, c.elsewhere);
      workspaces.push({ id: otherOf(c), name: `${c.id} other`, type: "personal", path: other, ai });
    }
  }
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ workspaces }));

  const model = new RecordingChatModel(opts.model);
  const daemon = await Daemon.start({
    configDir,
    keychain: new FakeKeychain(),
    catalog: new PackCatalog([]),
    port: 0,
    chatModel: model,
    agentRunner: noAgents,
  });
  const runs: CaseRun[] = [];
  try {
    for (const c of opts.cases) {
      const runtime = daemon.workspace(workspaceOf(c));
      if (!runtime) throw new Error(`workspace for ${c.id} did not open`);
      const before = model.calls.length;
      const handle = await runtime.chat.ask({ question: c.question });
      const answer = await handle.done;
      const run: CaseRun = {
        id: c.id,
        status: answer.status,
        answer: answer.content,
        sent: (answer.sent?.sources ?? []).map((s) => ({ ref: s.ref, kind: s.kind, id: s.id })),
        request: JSON.stringify(model.calls.slice(before)),
        ...(answer.error ? { error: answer.error } : {}),
      };
      runs.push(run);
      opts.onCase?.(run);
    }
  } finally {
    await daemon.stop(0);
  }
  return runs;
}
