import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DaemonClient, type PanelView, type PendingActionView } from "../api/client.ts";
import { createDefaultPanelRegistry, PanelRegistry } from "../index.ts";
import { App } from "./App.tsx";
import { ApprovalsList, AuditTable, NoToken, PanelGrid } from "./views.tsx";

const client = new DaemonClient({
  baseUrl: "",
  token: "t",
  fetch: (async () => new Response("{}", { status: 500 })) as typeof fetch,
});

const pending: PendingActionView = {
  id: "p1",
  title: "Post notes to the team room",
  summary: "One message",
  created_at: "2026-01-01T00:00:00Z",
  expires_at: "2026-01-08T00:00:00Z",
  source: "garden/beds",
  requested_by: { type: "feature", id: "garden/beds" },
  action: { type: "message.send", target: "chat:room", params: { text: "<b>hello</b>" } },
};

const panel = (id: string, component: string, description?: string): PanelView => ({
  id,
  pack_id: "garden",
  feature_id: "beds",
  value: {
    title: `Panel ${id}`,
    component,
    size: "medium",
    ...(description ? { description } : {}),
  },
});

/** The CSP forbids inline styles, so no rendered markup may carry a style attribute. */
function expectNoInlineStyles(html: string): void {
  expect(html).not.toMatch(/\sstyle="/);
  expect(html).not.toContain("<script");
}

describe("shell rendering", () => {
  it("renders the full app with data and no inline styles", () => {
    const html = renderToString(
      <App
        client={client}
        stream={null}
        registry={createDefaultPanelRegistry()}
        initial={{
          workspaces: [
            { id: "a", name: "Day job", type: "employer" },
            { id: "b", name: "Side thing", type: "side-project" },
          ],
          current: "a",
          view: "approvals",
          pending: [pending],
          paused: true,
          paletteOpen: true,
        }}
      />,
    );
    expectNoInlineStyles(html);
    expect(html).toContain("Day job");
    expect(html).toContain("Side thing");
    expect(html).toContain("Post notes to the team room");
    expect(html).toContain("Automation is paused");
    expect(html).toContain("Resume automation");
    expect(html).toContain('aria-label="Command palette"');
    expect(html).toContain("Switch workspace: Side thing");
    // The sidebar: the open view is marked, and counts describe without renaming.
    expect(html).toContain('aria-label="Views"');
    expect(html).toMatch(/aria-current="page"[^>]*>(<svg[\s\S]*?<\/svg>)?<span>Approvals<\/span>/);
    expect(html).toContain("1 waiting");
    expect(html).toContain('aria-label="Workspace"');
    expect(html).toContain(">New chat<");
    // Untrusted text is escaped, never rendered as markup.
    expect(html).not.toContain("<b>hello</b>");
    expect(html).toContain("&lt;b&gt;hello&lt;/b&gt;");
  });

  it("shows an empty state with no workspaces", () => {
    const html = renderToString(
      <App
        client={client}
        stream={null}
        registry={new PanelRegistry()}
        initial={{ workspaces: [] }}
      />,
    );
    expect(html).toContain("No workspaces yet");
    expectNoInlineStyles(html);
  });

  it("renders known panels, and unknown or failing ones as unavailable", () => {
    const registry = createDefaultPanelRegistry();
    registry.register("garden.broken", () => {
      throw new Error("boom");
    });
    const html = renderToString(
      <PanelGrid
        workspaceId="a"
        registry={registry}
        panels={[panel("one", "core.text", "Plain words"), panel("two", "nobody.knows")]}
      />,
    );
    expect(html).toContain("Plain words");
    expect(html).toContain("not available in this build");
    expectNoInlineStyles(html);
    // No panels, no box: Home's rail shows only the jobs then.
    expect(renderToString(<PanelGrid workspaceId="a" registry={registry} panels={[]} />)).toBe("");
  });

  it("renders approvals and audit views, including empty states", () => {
    const noop = () => {};
    expect(
      renderToString(<ApprovalsList pending={[]} busy={null} onApprove={noop} onReject={noop} />),
    ).toContain("Nothing waiting for approval.");
    const busy = renderToString(
      <ApprovalsList pending={[pending]} busy="p1" onApprove={noop} onReject={noop} />,
    );
    expect(busy).toContain("disabled");
    const why = "Sending is turned off for the connector.";
    const blocked = renderToString(
      <ApprovalsList
        pending={[{ ...pending, blocked: why }]}
        busy={null}
        onApprove={noop}
        onReject={noop}
      />,
    );
    expect(blocked).toContain(why);
    // Approve is off, Reject is not.
    expect(blocked.match(/<button[^>]*disabled/g)).toHaveLength(1);
    expect(blocked).toMatch(/<button[^>]*disabled=""[^>]*aria-describedby="blocked-p1"/);
    const unsent = {
      id: "u1",
      title: "Reply to Sam",
      summary: "Friday works.",
      updated_at: "2026-01-01T00:00:00Z",
      action: { type: "message.reply", target: "mail:t-1" },
      reason: "no answer",
    };
    const failed = renderToString(
      <ApprovalsList
        pending={[]}
        unsent={[
          { ...unsent, state: "failed" },
          { ...unsent, id: "u2", state: "uncertain" },
        ]}
        busy={null}
        onApprove={noop}
        onReject={noop}
      />,
    );
    expect(failed).toContain("This was not sent. Reason: no answer");
    expect(failed).toContain("This may have been sent.");
    expect(failed).toContain("Friday works.");
    expect(failed).not.toContain("Nothing waiting for approval.");
    expectNoInlineStyles(blocked + failed);
    const audit = renderToString(
      <AuditTable
        total={2}
        filter="approval.*"
        onFilter={noop}
        entries={[
          {
            id: "1",
            at: "2026-01-01T00:00:00Z",
            actor: { type: "user", id: "owner" },
            action: "approval.approved",
            outcome: "info",
          },
          {
            id: "2",
            at: "2026-01-01T00:01:00Z",
            actor: { type: "system", id: "x" },
            action: "act.denied",
            outcome: "denied",
            target: "chat:room",
          },
        ]}
      />,
    );
    // Newest first.
    expect(audit.indexOf("act.denied")).toBeLessThan(audit.indexOf("approval.approved"));
    expect(audit).toContain("Showing 2 of 2");
    expectNoInlineStyles(audit);
    expect(renderToString(<NoToken />)).toContain("#token=");
  });

  it("the panel registry validates keys and refuses duplicates", () => {
    const registry = new PanelRegistry();
    expect(() => registry.register("Bad Key", () => null)).toThrow();
    registry.register("a.b", () => null);
    expect(registry.has("a.b")).toBe(true);
    expect(() => registry.register("a.b", () => null)).toThrow(/already/);
  });
});
