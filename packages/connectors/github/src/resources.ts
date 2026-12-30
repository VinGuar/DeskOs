import type { RawItem } from "@deskos/core";
import { fingerprint, type Resource, type Seen, type Walk } from "./cursor.ts";
import { type Endpoint, endpoints, type Query, queries } from "./endpoints.ts";
import { isMe, type Me, pullMarks, reviewMarks, threadMarks } from "./marks.ts";
import type { Review, ReviewThread } from "./schemas.ts";

const DAY = 86_400;
/** How far back a first sync looks. Runs and deployments go stale much sooner. */
const HISTORY = 90 * DAY;
const SHORT_HISTORY = 14 * DAY;
/** GitHub's times are whole seconds, so the last second is always read again. */
const OVERLAP = 1;
/** Commits carry the time they were made, not pushed: look back further for late pushes. */
const COMMIT_OVERLAP = 7 * DAY;
/** An unfinished run or deployment is read again until it finishes, for at most this long. */
const MAX_HOLD = 3 * DAY;
/** Page size where every item costs a request of its own. */
const SMALL_PAGE = 20;
const MAX_REVIEW_PAGES = 10;
/** Per round, for pull requests with more review threads than the first answer holds. */
const MAX_THREAD_PAGES = 10;
const FINAL_DEPLOYMENT_STATES = new Set(["success", "failure", "error", "inactive"]);

export interface ReadInput {
  repo: string;
  seen: Seen;
  /** Set when an earlier call did not reach the end. */
  walk: Walk | undefined;
  /** Seconds. */
  now: number;
  /** Whose token it is. Undefined when GitHub does not say. */
  me: Me;
  get<T>(endpoint: Endpoint<T>, page?: string): Promise<{ data: T; next: string | null }>;
  query<T>(query: Query<T>): Promise<T>;
}

export interface ReadResult {
  items: RawItem[];
  mark: number | undefined;
  /** Left out: made from the items. */
  digest?: string | undefined;
  /** Null when the listing was read to its end. */
  walk: Walk | null;
}

/** One bounded piece of work each: a page, plus at most one request or so per item on it. */
export const readers: Readonly<Record<Resource, (input: ReadInput) => Promise<ReadResult>>> = {
  /** Newest update first. The mark moves only at the end, so a stopped walk loses nothing. */
  async pulls(input) {
    const { repo, get, me } = input;
    const from = start(input, HISTORY);
    const page = await get(
      endpoints.pulls(repo, { state: "all", sort: "updated", perPage: SMALL_PAGE }),
      input.walk?.page,
    );
    const fresh = page.data.filter((p) => time(p.updated_at) >= from);
    const items: RawItem[] = [];
    for (const pull of fresh) {
      items.push(
        item(repo, "pull_request", `pull:${pull.id}`, pull.updated_at, {
          ...pull,
          ...pullMarks(me, pull),
        }),
      );
      const reviews = await reviewsOf(input, pull.number);
      for (const review of reviews) {
        // A review without a time is a draft its author has not sent.
        if (review.submitted_at === undefined) continue;
        const marks = reviewMarks(me, review, pull, reviews);
        const data = { pull_number: pull.number, ...review, ...marks };
        items.push(item(repo, "review", `review:${review.id}`, review.submitted_at, data));
      }
    }
    const top = input.walk?.top ?? newest(page.data.map((p) => time(p.updated_at)));
    const next = fresh.length < page.data.length ? null : page.next;
    return { items, ...finish(input, top, next) };
  },

  /**
   * Oldest update first. Each request starts at the last time seen rather than
   * at a page number, because pages shift when an issue changes meanwhile.
   */
  async issues(input) {
    const { repo, seen } = input;
    const from = start(input, HISTORY);
    const page = await input.get(
      endpoints.issues(repo, { state: "all", since: from * 1000 }),
      input.walk?.page,
    );
    const items = page.data
      .filter((i) => i.pull_request === undefined)
      .map((i) =>
        item(repo, "issue", `issue:${i.id}`, i.updated_at, { ...i, ...pullMarks(input.me, i) }),
      );
    const last = newest(page.data.map((i) => time(i.updated_at)));
    const mark = newest([seen.mark, last]);
    if (page.next === null) return { items, mark, walk: null };
    // A full page inside one second makes no progress by time: follow the link.
    const moved = last !== undefined && last - OVERLAP > from;
    return { items, mark, walk: moved ? {} : { page: page.next } };
  },

  /** Default branch only. The same newest commit means nothing changed. */
  async commits(input) {
    const { repo, seen, now, walk } = input;
    const from = seen.mark === undefined ? now - HISTORY : seen.mark - COMMIT_OVERLAP;
    const page = await input.get(endpoints.commits(repo, { since: from * 1000 }), walk?.page);
    const head = page.data[0];
    const digest = walk?.digest ?? (head && fingerprint(head.sha));
    if (walk === undefined && digest !== undefined && digest === seen.digest) {
      return { items: [], mark: seen.mark, digest, walk: null };
    }
    const items = page.data.map((c) =>
      item(
        repo,
        "commit",
        `commit:${repo.toLowerCase()}:${c.sha}`,
        c.commit.committer?.date ?? c.commit.author?.date,
        c,
      ),
    );
    // A committer's clock can run ahead. A mark in the future would hide later commits.
    const dates = page.data.flatMap((c) => c.commit.committer?.date ?? []).map(time);
    const top = walk?.top ?? newest(dates.map((d) => Math.min(d, now)));
    const end = finish(input, top, page.next);
    return { items, digest, ...end, walk: end.walk && { ...end.walk, ...(digest && { digest }) } };
  },

  /**
   * Newest made first. A run started again keeps its id and the time it was
   * made, so a run on the pages read that changed since counts too.
   */
  async runs(input) {
    const { repo } = input;
    const from = start(input, SHORT_HISTORY);
    const page = await input.get(endpoints.workflowRuns(repo), input.walk?.page);
    const fresh = page.data.filter((r) => time(r.created_at) >= from);
    const changed = page.data.filter(
      (r) => time(r.created_at) >= from || time(r.updated_at) >= from,
    );
    const items = changed.map((r) => item(repo, "check.run", `run:${r.id}`, r.updated_at, r));
    const open = fresh.filter((r) => r.status !== "completed").map((r) => time(r.created_at));
    const top = input.walk?.top ?? newest(page.data.map((r) => time(r.created_at)));
    const next = fresh.length < page.data.length ? null : page.next;
    return { items, ...finish(input, holdBack(top, open, input.now), next) };
  },

  /**
   * A status does not touch its pull request, so the newest open ones are asked
   * every round. No mark: the fingerprint drops an unchanged answer.
   */
  async statuses(input) {
    const { repo } = input;
    const page = await input.get(
      endpoints.pulls(repo, { state: "open", sort: "updated", perPage: SMALL_PAGE }),
    );
    const recent = page.data.filter((p) => time(p.updated_at) >= input.now - SHORT_HISTORY);
    const items: RawItem[] = [];
    for (const sha of new Set(recent.map((p) => p.head.sha))) {
      const { data } = await input.get(endpoints.combinedStatus(repo, sha));
      if (data.total_count === 0) continue;
      const at = newest(data.statuses.map((s) => time(s.updated_at)));
      const iso = at === undefined ? undefined : new Date(at * 1000).toISOString();
      const id = `status:${repo.toLowerCase()}:${sha}`;
      items.push(item(repo, "check.status", id, iso, data));
    }
    return { items, mark: undefined, walk: null };
  },

  async deployments(input) {
    const { repo } = input;
    const from = start(input, SHORT_HISTORY);
    const page = await input.get(
      endpoints.deployments(repo, { perPage: SMALL_PAGE }),
      input.walk?.page,
    );
    const fresh = page.data.filter((d) => time(d.created_at) >= from);
    const items: RawItem[] = [];
    const open: number[] = [];
    for (const deployment of fresh) {
      const { data } = await input.get(endpoints.deploymentStatuses(repo, deployment.id));
      const status = data.reduce<(typeof data)[number] | null>(
        (a, b) => (a !== null && a.id > b.id ? a : b),
        null,
      );
      if (!FINAL_DEPLOYMENT_STATES.has(status?.state ?? "")) open.push(time(deployment.created_at));
      const at = status?.updated_at ?? deployment.updated_at;
      items.push(
        item(repo, "deployment", `deployment:${deployment.id}`, at, { ...deployment, status }),
      );
    }
    const top = input.walk?.top ?? newest(page.data.map((d) => time(d.created_at)));
    const next = fresh.length < page.data.length ? null : page.next;
    return { items, ...finish(input, holdBack(top, open, input.now), next) };
  },

  /**
   * Review comments nobody marked as resolved, one item per open pull request.
   * Resolving one may not touch its pull request, so the newest open ones are
   * asked every round, like `statuses`. One with none left, or closed, gives a
   * removal: DeskOS must not go on saying that comments wait.
   */
  async threads(input) {
    const { repo } = input;
    const { open, closed } = (await input.query(queries.openReviewThreads(repo))).repository;
    const idOf = (n: number) => `threads:${repo.toLowerCase()}#${n}`;
    const items: RawItem[] = [];
    let pages = 0;
    for (const pull of open.nodes) {
      let { nodes, pageInfo } = pull.reviewThreads;
      const threads = unresolved(nodes);
      while (pageInfo.hasNextPage && pageInfo.endCursor !== null && pages < MAX_THREAD_PAGES) {
        pages++;
        const more = await input.query(
          queries.moreReviewThreads(repo, pull.number, pageInfo.endCursor),
        );
        ({ nodes, pageInfo } = more.repository.pullRequest.reviewThreads);
        threads.push(...unresolved(nodes));
      }
      if (threads.length === 0 && !pageInfo.hasNextPage) {
        items.push(gone(idOf(pull.number)));
        continue;
      }
      const said = threads.flatMap(({ said }, thread) => said.map((s) => ({ thread, ...s })));
      const at = newest(said.map((s) => time(s.at)));
      const data = {
        pull_number: pull.number,
        html_url: pull.url,
        /** False when there are more threads than were read. */
        complete: !pageInfo.hasNextPage,
        threads: threads.map(({ said, ...thread }) => ({
          ...thread,
          ...threadMarks(input.me, said, thread.count),
        })),
        comments: said,
        ...(isMe(input.me, pull.author?.login) ? { me: ["pull_author"] } : {}),
      };
      const iso = at === undefined ? undefined : new Date(at * 1000).toISOString();
      items.push(item(repo, "review.threads", idOf(pull.number), iso, data));
    }
    items.push(...closed.nodes.map((pull) => gone(idOf(pull.number))));
    return { items, mark: undefined, walk: null };
  },
};

const gone = (id: string): RawItem => ({
  source_id: id,
  kind: "review.threads",
  data: { status: "deleted" },
});

/** Without drafts, which their author has not sent. */
function unresolved(threads: ReviewThread[]) {
  return threads.flatMap(({ isResolved, isOutdated, path, line, comments }) => {
    const said = comments.nodes
      .filter((c) => c.state !== "PENDING")
      .map((c) => ({ by: c.author?.login ?? null, at: c.createdAt, text: c.body, url: c.url }));
    const first = said[0];
    if (isResolved || first === undefined) return [];
    const { by, at, url } = first;
    return [{ path, line, outdated: isOutdated, by, at, url, count: comments.totalCount, said }];
  });
}

async function reviewsOf(input: ReadInput, pull: number): Promise<Review[]> {
  const reviews: Review[] = [];
  let page: string | undefined;
  for (let n = 0; n < MAX_REVIEW_PAGES; n++) {
    const got = await input.get(endpoints.reviews(input.repo, pull), page);
    reviews.push(...got.data);
    if (got.next === null) break;
    page = got.next;
  }
  return reviews;
}

/** What somebody wrote, by kind. */
const WRITTEN: Readonly<Record<string, string>> = {
  pull_request: "body",
  issue: "body",
  review: "body",
  "review.threads": "comments",
};

function item(
  repo: string,
  kind: string,
  id: string,
  at: string | undefined,
  data: object,
): RawItem {
  const written = WRITTEN[kind];
  return {
    source_id: id,
    kind,
    ...(at === undefined ? {} : { occurred_at: at }),
    data: { repository: repo, ...data },
    // What somebody wrote, deleted after the retention period (SPEC 9.8).
    ...(written === undefined ? {} : { raw: [written] }),
  };
}

/** The oldest time still wanted, in seconds. */
function start({ seen, now }: ReadInput, history: number): number {
  return seen.mark === undefined ? now - history : seen.mark - OVERLAP;
}

/** For listings that run newest first: keep the old mark until the last page is in. */
function finish(
  { seen }: ReadInput,
  top: number | undefined,
  next: string | null,
): { mark: number | undefined; walk: Walk | null } {
  if (next === null) return { mark: newest([seen.mark, top]), walk: null };
  return { mark: seen.mark, walk: { page: next, ...(top === undefined ? {} : { top }) } };
}

function holdBack(top: number | undefined, open: number[], now: number): number | undefined {
  if (top === undefined) return undefined;
  return Math.min(top, ...open.map((t) => Math.max(t, now - MAX_HOLD)));
}

function time(instant: string): number {
  return Math.floor(Date.parse(instant) / 1000);
}

function newest(times: (number | undefined)[]): number | undefined {
  const known = times.filter((t) => t !== undefined);
  return known.length === 0 ? undefined : Math.max(...known);
}
