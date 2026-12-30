import type { HttpFetch } from "./client.ts";

const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
const shaOf = (n: number) => n.toString(16).padStart(40, "0");

interface Pull {
  id: number;
  updated: number;
  state: string;
  sha: string;
  reviews: Reviewed[];
  threads?: Thread[];
  by?: string;
  body?: string;
  reviewers?: string[];
}
interface Reviewed {
  id: number;
  at: number | null;
  by?: string;
  state?: string;
  body?: string;
}
interface Issue {
  id: number;
  updated: number;
  pull?: boolean;
  state?: string;
  by?: string;
  body?: string;
  assignees?: string[];
}
interface Thread {
  resolved?: boolean;
  outdated?: boolean;
  path: string;
  says: { by: string | null; text: string; at: number; pending?: boolean }[];
}
interface Run {
  id: number;
  created: number;
  updated: number;
  status: string;
}

/**
 * One scripted repository behind the endpoints the connector reads, with
 * GitHub's sorting, `since`, and page links. Test use only. Times in seconds.
 */
export class FakeGitHub {
  static readonly api = "https://api.example.test";
  pulls: Pull[] = [];
  /** `pull` marks the pull requests that the issues list repeats. */
  issues: Issue[] = [];
  /** In history order, newest first. */
  commits: { n: number; at: number }[] = [];
  runs: Run[] = [];
  /** State by commit id. */
  statuses = new Map<string, { state: string; at: number }>();
  deployments: { id: number; created: number; states: string[] }[] = [];
  /** Answers instead of the data, by the end of the path. */
  readonly refuse = new Map<string, () => Response>();
  /** Runs before each answer, to change things in the middle of a sync. */
  before: (path: string) => void = () => {};
  /** Caps every page, so tests need few items for many pages. */
  pageSize = 100;

  static sha = shaOf;

  readonly fetch: HttpFetch = async (href, init) => {
    const url = new URL(href);
    this.before(url.pathname);
    for (const [end, answer] of this.refuse) if (url.pathname.endsWith(end)) return answer();
    if (url.pathname === "/graphql") return this.#query(init);
    if ((init.method ?? "GET") !== "GET") return new Response("{}", { status: 404 });
    const body = this.#answer(url);
    if (body === null) return new Response("{}", { status: 404 });
    if (!Array.isArray(body)) return Response.json(body);
    const { page, next } = this.#page(url, body);
    const runs = url.pathname.endsWith("/actions/runs");
    return Response.json(runs ? { workflow_runs: page } : page, {
      headers: next === null ? {} : { link: `<${next}>; rel="next"` },
    });
  };

  /** Takes the two queries the connector has, by their variables. Cursors are positions. */
  #query(init: RequestInit): Response {
    const { query, variables: v } = JSON.parse(String(init.body)) as {
      query: string;
      variables: { owner?: string; name?: string; number?: number; after?: string };
    };
    if (init.method !== "POST" || !v.owner || !v.name) return new Response("{}", { status: 400 });
    const threads = (p: Pull, from: number, size: number) => {
      const all = p.threads ?? [];
      const to = from + Math.min(size, this.pageSize);
      return {
        pageInfo: { hasNextPage: to < all.length, endCursor: String(to) },
        nodes: all.slice(from, to).map(threadJson),
      };
    };
    if (v.number !== undefined) {
      const pull = this.pulls.find((p) => p.id === v.number);
      const pullRequest = pull && { reviewThreads: threads(pull, Number(v.after), 100) };
      return Response.json({ data: { repository: { pullRequest: pullRequest ?? null } } });
    }
    const newest = [...this.pulls].sort((a, b) => b.updated - a.updated);
    const by = (alias: string, open: boolean) => {
      const first = Number(
        new RegExp(`${alias}: pullRequests\\([^)]*first: (\\d+)`).exec(query)?.[1],
      );
      return newest.filter((p) => (p.state === "open") === open).slice(0, first);
    };
    const open = by("open", true).map((p) => ({
      number: p.id,
      url: pullUrl(p.id),
      author: p.by === undefined ? null : { login: p.by },
      reviewThreads: threads(p, 0, 50),
    }));
    const closed = by("closed", false).map((p) => ({ number: p.id }));
    return Response.json({
      data: { repository: { open: { nodes: open }, closed: { nodes: closed } } },
    });
  }

  #page(url: URL, all: unknown[]): { page: unknown[]; next: string | null } {
    const size = Math.min(this.pageSize, Number(url.searchParams.get("per_page")));
    const number = Number(url.searchParams.get("page") ?? "1");
    const page = all.slice((number - 1) * size, number * size);
    if (all.length <= number * size) return { page, next: null };
    const next = new URL(url);
    next.searchParams.set("page", String(number + 1));
    return { page, next: next.href };
  }

  #answer(url: URL): unknown {
    const path = url.pathname;
    const since = Date.parse(url.searchParams.get("since") ?? iso(0)) / 1000;
    if (path === "/user") return { login: "octo", id: 1 };
    const rest = /^\/repos\/[^/]+\/[^/]+\/(.+)$/.exec(path)?.[1] ?? "";
    if (rest === "pulls") {
      const open = url.searchParams.get("state") === "open";
      return this.pulls
        .filter((p) => !open || p.state === "open")
        .sort((a, b) => b.updated - a.updated)
        .map(pullJson);
    }
    if (rest === "issues") {
      return this.issues
        .filter((i) => i.updated >= since)
        .sort((a, b) => a.updated - b.updated)
        .map(issueJson);
    }
    if (rest === "commits") return this.commits.filter((c) => c.at >= since).map(commitJson);
    if (rest === "actions/runs") {
      return [...this.runs].sort((a, b) => b.id - a.id).map(runJson);
    }
    if (rest === "deployments") {
      return [...this.deployments].sort((a, b) => b.id - a.id).map(deploymentJson);
    }
    const reviews = /^pulls\/(\d+)\/reviews$/.exec(rest);
    if (reviews) {
      const pull = this.pulls.find((p) => p.id === Number(reviews[1]));
      return pull?.reviews.map((r) => reviewJson(r, pull.id));
    }
    const status = /^commits\/([0-9a-f]{40})\/status$/.exec(rest);
    if (status?.[1]) return statusJson(status[1], this.statuses.get(status[1]));
    const states = /^deployments\/(\d+)\/statuses$/.exec(rest);
    const deployment = this.deployments.find((d) => d.id === Number(states?.[1]));
    return deployment ? deploymentStates(deployment) : null;
  }
}

const url = "https://example.test/";
const pullUrl = (id: number) => `${url}Octo/App/pull/${id}`;
const person = (login: string | undefined) => (login === undefined ? null : { login, id: 1 });

function pullJson(p: Pull) {
  const end = { ref: "topic", sha: p.sha, label: null };
  return {
    id: p.id,
    number: p.id,
    state: p.state,
    title: `Pull ${p.id}`,
    body: p.body ?? null,
    html_url: pullUrl(p.id),
    user: person(p.by),
    requested_reviewers: (p.reviewers ?? []).map(person),
    created_at: iso(p.updated),
    updated_at: iso(p.updated),
    closed_at: null,
    merged_at: null,
    head: end,
    base: end,
  };
}

function threadJson(t: Thread) {
  return {
    isResolved: t.resolved ?? false,
    isOutdated: t.outdated ?? false,
    path: t.path,
    line: t.outdated ? null : 14,
    comments: {
      totalCount: t.says.length,
      nodes: t.says.slice(0, 10).map((c) => ({
        author: c.by === null ? null : { login: c.by },
        body: c.text,
        state: c.pending ? "PENDING" : "SUBMITTED",
        url: `${url}c`,
        createdAt: iso(c.at),
      })),
    },
  };
}

function reviewJson(r: Reviewed, pull: number) {
  return {
    id: r.id,
    user: person(r.by),
    body: r.body ?? "",
    state: r.at === null ? "PENDING" : (r.state ?? "APPROVED"),
    html_url: `${pullUrl(pull)}#pullrequestreview-${r.id}`,
    commit_id: null,
    ...(r.at === null ? {} : { submitted_at: iso(r.at) }),
  };
}

function issueJson(i: Issue) {
  return {
    id: i.id,
    number: i.id,
    state: i.state ?? "open",
    title: `Issue ${i.id}`,
    body: i.body ?? null,
    html_url: `${url}Octo/App/issues/${i.id}`,
    user: person(i.by),
    assignees: (i.assignees ?? []).map(person),
    labels: [],
    created_at: iso(i.updated),
    updated_at: iso(i.updated),
    closed_at: null,
    ...(i.pull ? { pull_request: {} } : {}),
  };
}

function commitJson(c: { n: number; at: number }) {
  const person = { name: "Octo", date: iso(c.at) };
  return {
    sha: shaOf(c.n),
    html_url: url,
    commit: { message: `Change ${c.n}`, author: person, committer: person },
    author: null,
  };
}

function runJson(r: Run) {
  return {
    id: r.id,
    display_title: `Run ${r.id}`,
    head_branch: "main",
    head_sha: shaOf(1),
    run_number: r.id,
    event: "push",
    status: r.status,
    conclusion: r.status === "completed" ? "success" : null,
    html_url: url,
    created_at: iso(r.created),
    updated_at: iso(r.updated),
  };
}

function statusJson(sha: string, status: { state: string; at: number } | undefined) {
  const one = status && {
    id: 1,
    state: status.state,
    context: "ci/outside",
    description: null,
    target_url: null,
    updated_at: iso(status.at),
  };
  return {
    state: status?.state ?? "pending",
    sha,
    total_count: one ? 1 : 0,
    statuses: one ? [one] : [],
  };
}

function deploymentJson(d: { id: number; created: number }) {
  return {
    id: d.id,
    sha: shaOf(1),
    ref: "main",
    task: "deploy",
    environment: "production",
    description: null,
    creator: null,
    created_at: iso(d.created),
    updated_at: iso(d.created),
  };
}

/** Newest first. */
function deploymentStates(d: { id: number; created: number; states: string[] }) {
  return d.states
    .map((state, n) => ({
      id: d.id * 100 + n + 1,
      state,
      description: "",
      created_at: iso(d.created + n),
      updated_at: iso(d.created + n),
    }))
    .reverse();
}
