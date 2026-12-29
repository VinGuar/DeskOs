import path from "node:path";
import {
  FakeChatModel,
  FakeClock,
  FakeConnector,
  FakeKeychain,
  makeTempDir,
} from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalGate } from "../approvals/approval-gate.ts";
import { AuditLog } from "../audit/audit-log.ts";
import type { ItemDescription, RawItem } from "../connectors/connector.ts";
import { ConnectorHost } from "../connectors/connector-host.ts";
import { describeChatMessage } from "../connectors/describe.ts";
import { SyncedItemStore } from "../connectors/synced-items.ts";
import { UnsentStore } from "../connectors/unsent-store.ts";
import { NoteIndex } from "../search/note-index.ts";
import { SecretStore } from "../secrets/secret-store.ts";
import { NoteSchemaRegistry } from "../vault/schema.ts";
import { Vault } from "../vault/vault.ts";
import { ChatEngine } from "./chat-engine.ts";
import { ConversationStore } from "./conversation-store.ts";
import { CHAT_APPROVAL_SOURCE, WorkspaceProposalActions } from "./proposal-actions.ts";
import { SyncedContextSource } from "./synced-source.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

class Chat extends FakeConnector {
  describe(item: RawItem): ItemDescription | null {
    const { id } = item.data as { id: string };
    return describeChatMessage(item, {
      provider: "Chatter",
      reply: { type: "message", target: id },
    });
  }
}

/**
 * M4-T09: the reply proposal F13 promised for connector data. Ask names the
 * message; the connector that brought it in drafts the reply; it waits in the
 * inbox and is sent only once the owner approves it.
 */
describe("replying to what a connector brought in", () => {
  async function setup(config: { capabilities: ("read" | "draft" | "act")[] }) {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const workspaceId = "ws";
    const internalDir = path.join(t.dir, ".deskos");
    const clock = new FakeClock(Date.parse("2026-12-29T12:00:00Z"));
    const audit = new AuditLog({ internalDir, workspaceId, clock });
    const approvals = new ApprovalGate({ internalDir, workspaceId, audit, clock });
    await approvals.start();
    cleanups.push(() => approvals.close());
    const inbox = approvals.claimInbox();
    const connectors = new ConnectorHost({
      workspaceId,
      audit,
      approvals,
      secrets: new SecretStore({ internalDir, workspaceId, keychain: new FakeKeychain() }),
      clock,
    });
    const chat = new Chat({ id: "team", kind: "chat", provider: "Chatter" });
    await connectors.add(chat, { ...config, act_types: ["message"] });
    const items = new SyncedItemStore({ internalDir, workspaceId, clock });
    await items.store("team", [
      {
        source_id: "message:C1:7",
        kind: "chat.message",
        occurred_at: "2026-12-29T11:00:00Z",
        data: { id: "C1:7", from: { name: "Sam" }, channel: "#budget", text: "Numbers by Friday?" },
      },
    ]);
    const source = new SyncedContextSource({ items, host: connectors, clock });
    cleanups.push(() => source.close());
    const errors: unknown[] = [];
    const proposals = new WorkspaceProposalActions({
      unsent: new UnsentStore({ internalDir, workspaceId, clock }),
      vault: new Vault({ root: t.dir, clock, schemas: new NoteSchemaRegistry() }),
      index: new NoteIndex(),
      sources: () => [source],
      connectors,
      approvals,
      onError: (e) => errors.push(e),
    });
    const model = new FakeChatModel(() =>
      [
        "Sam wants numbers [S1].",
        "::: proposal reply",
        "to: S1",
        "---",
        "Friday works.",
        ":::",
      ].join("\n"),
    );
    const engine = new ChatEngine({
      workspaceId,
      store: new ConversationStore({ internalDir, workspaceId, clock }),
      model,
      audit,
      clock,
      aiEnabled: () => true,
      sources: () => [source],
      proposals,
      onError: (e) => errors.push(e),
    });
    cleanups.push(() => engine.close());
    const h = await engine.ask({ question: "What does Sam want about the budget numbers?" });
    const answer = await h.done;
    return { engine, inbox, chat, answer, id: h.conversation_id, errors };
  }

  it("drafts through the connector, into the inbox; nothing is sent before approval", async () => {
    const s = await setup({ capabilities: ["read", "draft", "act"] });
    expect(s.answer.proposals).toMatchObject([
      { id: "P1", kind: "reply", status: "open", target: { ref: "S1", kind: "message" } },
    ]);
    const out = await s.engine.acceptProposal(s.id, s.answer.id, "P1");
    expect(out.proposal.result?.view).toBe("approvals");
    expect(s.inbox.list()).toMatchObject([
      {
        source: CHAT_APPROVAL_SOURCE,
        action: { type: "message", target: "team:C1:7", params: { text: "Friday works." } },
      },
    ]);
    expect(s.chat.calls.map((c) => c.op)).toEqual(["draft"]);
    expect(s.chat.performed).toEqual([]);
    expect(s.errors).toEqual([]);
  });

  it("says plainly that no reply is possible while drafting is off", async () => {
    const s = await setup({ capabilities: ["read"] });
    await expect(s.engine.acceptProposal(s.id, s.answer.id, "P1")).rejects.toThrow(
      /can take a reply to that source/,
    );
    expect(s.inbox.list()).toEqual([]);
    expect(s.chat.calls.filter((c) => c.op === "draft")).toEqual([]);
  });
});
