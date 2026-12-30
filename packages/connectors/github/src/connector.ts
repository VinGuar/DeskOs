import {
  type ActRequest,
  type ActResult,
  type Approval,
  type Clock,
  type Connector,
  type Draft,
  type DraftRequest,
  type FetchPage,
  type HealthReport,
  type ItemDescription,
  type RawItem,
  systemClock,
  type TriageNote,
} from "@deskos/core";
import { type GitHubClient, GitHubFailure } from "./client.ts";
import { COMMENT, commentTarget, readComment } from "./comment.ts";
import {
  type Cursor,
  decodeCursor,
  encodeCursor,
  fingerprint,
  MAX_PAGE_LINK,
  MAX_REPOSITORIES,
  RESOURCES,
  type Resource,
  readSeen,
  type Walk,
  writeSeen,
} from "./cursor.ts";
import { describeGitHub } from "./describe.ts";
import { type Endpoint, endpoints, type Query, writes } from "./endpoints.ts";
import { OPEN_PULL, type PullToOpen, pullPreview, readPullToOpen } from "./pull-request.ts";
import { refuse } from "./request.ts";
import { type ReadResult, readers } from "./resources.ts";
import { triageGitHub } from "./triage.ts";

/** What this connector can do once the owner turns it on, for `act_types` in the config. */
export const GITHUB_ACT_TYPES = [COMMENT, OPEN_PULL] as const;

/** A call takes on no further listing once it has done this much. The host allows 60 s. */
const ENOUGH_REQUESTS = 20;
const ENOUGH_ITEMS = 100;
const ENOUGH_MS = 15_000;

export interface GitHubConnectorOptions {
  id: string;
  /** `owner/name` each. Nothing else is ever read or written to. */
  repositories: readonly string[];
  client: GitHubClient;
  clock?: Clock;
}

interface Stop {
  repo: string;
  key: string;
  resource: Resource;
}

/**
 * Reads the configured repositories in rounds: every resource of every
 * repository once, spread over as many calls as it takes (`more` is true until
 * the round ends). Design: DECISIONS.md "GitHub sync (M4-T01, part 2)".
 * Acts: "Drafts and acts, GitHub comments (M4-T06, part 1)" and "Opening a
 * pull request (M4-T06, part 3a)".
 */
export class GitHubConnector implements Connector {
  readonly id: string;
  readonly kind = "vcs";
  readonly provider = "github";
  readonly capabilities = ["read", "draft", "act"] as const;
  readonly #client: GitHubClient;
  readonly #clock: Clock;
  readonly #stops: readonly Stop[];
  readonly #repositories: readonly string[];
  /** Listings GitHub refused when last asked, with the reason. For `health`. */
  readonly #unreadable = new Map<Stop, string>();
  /** Whose token it is, as of the current round. */
  #me: string | undefined;

  constructor(opts: GitHubConnectorOptions) {
    const names = new Map(opts.repositories.map((r) => [r.toLowerCase(), r]));
    if (names.size === 0) throw new Error("the GitHub connector needs at least one repository");
    if (names.size > MAX_REPOSITORIES) {
      throw new Error(`a GitHub connector takes at most ${MAX_REPOSITORIES} repositories`);
    }
    // Building an endpoint checks the name.
    for (const repo of names.values()) endpoints.repository(repo);
    this.id = opts.id;
    this.#repositories = [...names.values()];
    this.#client = opts.client;
    this.#clock = opts.clock ?? systemClock;
    this.#stops = [...names].flatMap(([lower, repo]) =>
      RESOURCES.map((resource) => ({ repo, key: fingerprint(lower), resource })),
    );
  }

  /** An item in words, for Ask (F13). */
  describe(item: RawItem): ItemDescription | null {
    return describeGitHub(item);
  }

  /** What it asks of the owner, for triage (F4). */
  triage(item: RawItem): TriageNote | null {
    return triageGitHub(item);
  }

  /** Failures are thrown: the host turns them into a status. */
  async health(signal: AbortSignal): Promise<HealthReport> {
    await this.#client.get(endpoints.viewer(), { signal });
    const [first] = this.#unreadable;
    if (first === undefined) return { status: "ok" };
    const [stop, reason] = first;
    const count = `${this.#unreadable.size} of ${this.#stops.length} listings`;
    return {
      status: this.#unreadable.size === this.#stops.length ? "error" : "degraded",
      message: `could not read ${count}, first ${stop.resource} of ${stop.repo}: ${reason}`.slice(
        0,
        500,
      ),
    };
  }

  async fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    const { cursor, index, walk: resumed } = this.#resume(decodeCursor(raw));
    // Once a round: another account may have signed in since.
    if (this.#me === undefined || (index === 0 && !resumed)) this.#me = await this.#viewer(signal);
    const items: RawItem[] = [];
    const started = this.#clock.now();
    const count = { requests: 0 };
    let walk = resumed;
    let at = index;
    let refused: GitHubFailure | undefined;
    while (at < this.#stops.length) {
      const stop = this.#stops[at] as Stop;
      try {
        const result = await this.#read(stop, cursor, walk, signal, count);
        items.push(...result.items);
        walk = result.walk ?? undefined;
        this.#unreadable.delete(stop);
      } catch (err) {
        signal.throwIfAborted();
        if (!isRefusal(err, stop.resource)) {
          // Hand over what earlier listings gave. The next call meets the failure first.
          if (at > index) break;
          throw err;
        }
        // Its mark stays, so nothing is lost if it becomes readable again.
        this.#unreadable.set(stop, err.message);
        refused = err;
        walk = undefined;
      }
      if (walk === undefined) at++;
      if (
        walk !== undefined ||
        count.requests >= ENOUGH_REQUESTS ||
        items.length >= ENOUGH_ITEMS ||
        this.#clock.now() - started >= ENOUGH_MS
      ) {
        break;
      }
    }
    // Nothing at all can be read: a token for other repositories, or an answer that is not
    // GitHub's API, such as a network's sign-in page. That is a failure, not an empty success.
    if (refused && this.#unreadable.size >= this.#stops.length) throw refused;
    const next = this.#stops[at];
    if (next) {
      cursor.at = { repo: next.key, resource: next.resource, ...(walk ? { walk } : {}) };
    }
    return { items, next: encodeCursor(cursor), more: next !== undefined };
  }

  /** Made here, from the request alone: nothing is sent to GitHub or stored there. */
  async draft(req: DraftRequest): Promise<Draft> {
    switch (req.type) {
      case COMMENT: {
        const comment = readComment(req, this.#repositories);
        const target = commentTarget(comment);
        return {
          type: req.type,
          target,
          preview: `Comment on ${target}:\n\n${comment.text}`,
          params: { text: comment.text },
        };
      }
      case OPEN_PULL: {
        const pull = readPullToOpen(req, this.#repositories);
        const { repository: target, ...params } = pull;
        return { type: req.type, target, preview: pullPreview(pull), params };
      }
      default:
        throw unknownType(req.type);
    }
  }

  /** Checks the request again: an approval says what the owner saw, not that it fits this connector. */
  async act(req: ActRequest, _approval: Approval, signal: AbortSignal): Promise<ActResult> {
    switch (req.type) {
      case COMMENT: {
        const { repository, number, text } = readComment(req, this.#repositories);
        const made = await this.#client.post(writes.comment(repository, number, text), { signal });
        return made === null ? {} : { ref: `comment:${made.id}`, data: { url: made.html_url } };
      }
      case OPEN_PULL:
        return this.#openPull(readPullToOpen(req, this.#repositories), signal);
      default:
        throw unknownType(req.type);
    }
  }

  /** A pull request shows whatever its branch holds, so the branch must be at the approved commit. */
  async #openPull(pull: PullToOpen, signal: AbortSignal): Promise<ActResult> {
    const { repository, head, commit } = pull;
    const found = await this.#client
      .get(endpoints.branchHead(repository, head), { signal })
      .catch((err: unknown) => {
        if (!(err instanceof GitHubFailure) || err.httpStatus !== 404) throw err;
        throw refuse(
          `nothing was sent: ${head} is not in ${repository} on GitHub, or the token cannot see it`,
        );
      });
    if (!found.changed || found.data.object.sha !== commit) {
      throw refuse(`nothing was sent: ${head} on GitHub is not at the approved commit`);
    }
    const made = await this.#client.post(writes.pull(repository, pull), { signal });
    return made === null
      ? {}
      : { ref: `${repository}#${made.number}`, data: { url: made.html_url } };
  }

  /** Undefined when GitHub does not tell: items then lack the owner's marks, and are read all the same. */
  async #viewer(signal: AbortSignal): Promise<string | undefined> {
    try {
      const got = await this.#client.get(endpoints.viewer(), { signal });
      return got.changed ? got.data.login : undefined;
    } catch (err) {
      signal.throwIfAborted();
      if (!isRefusal(err)) throw err;
      return undefined;
    }
  }

  /** Forgets repositories that are no longer configured. */
  #resume(old: Cursor | null): { cursor: Cursor; index: number; walk: Walk | undefined } {
    const cursor: Cursor = { v: 1, seen: {} };
    for (const { key } of this.#stops) {
      const seen = old?.seen[key];
      if (seen) cursor.seen[key] = { ...seen };
    }
    const at = old?.at;
    const index = this.#stops.findIndex((s) => s.key === at?.repo && s.resource === at.resource);
    return index < 0 ? { cursor, index: 0, walk: undefined } : { cursor, index, walk: at?.walk };
  }

  async #read(
    stop: Stop,
    cursor: Cursor,
    walk: Walk | undefined,
    signal: AbortSignal,
    count: { requests: number },
  ): Promise<ReadResult> {
    const seen = readSeen(cursor, stop.key, stop.resource);
    const result = await readers[stop.resource]({
      repo: stop.repo,
      seen,
      walk,
      now: Math.floor(this.#clock.now() / 1000),
      me: this.#me,
      get: async <T>(endpoint: Endpoint<T>, page?: string) => {
        count.requests++;
        const got = await this.#client.get(endpoint, {
          signal,
          ...(page === undefined ? {} : { page }),
        });
        if (!got.changed) throw new GitHubFailure("error", "GitHub sent an answer without content");
        return got;
      },
      query: <T>(query: Query<T>) => {
        count.requests++;
        return this.#client.query(query, { signal });
      },
    });
    if ((result.walk?.page?.length ?? 0) > MAX_PAGE_LINK) {
      throw new GitHubFailure("error", "GitHub sent a page link too long to keep", {
        httpStatus: 200,
      });
    }
    const { mark } = result;
    if (result.walk !== null) {
      writeSeen(cursor, stop.key, stop.resource, { mark, digest: seen.digest });
      return result;
    }
    // Only an answer that came whole in one call can be compared with the next one.
    const whole = walk === undefined && result.items.length > 0;
    const digest = result.digest ?? (whole ? fingerprint(JSON.stringify(result.items)) : undefined);
    writeSeen(cursor, stop.key, stop.resource, { mark, digest });
    return digest !== undefined && digest === seen.digest ? { ...result, items: [] } : result;
  }
}

function unknownType(type: string) {
  const known = GITHUB_ACT_TYPES.join(" or ");
  return refuse(`GitHub drafts can only be of type ${known}, not ${JSON.stringify(type)}`);
}

/**
 * GitHub answered, but this one listing cannot be read: no permission, turned
 * off, empty, or a shape we do not know. Anything else (token, rate limit,
 * network, a 5xx) concerns the whole sync and is thrown. Except for review
 * comments: GraphQL answers 5xx to a query that takes too long, which would
 * hold up everything else at every sync.
 */
function isRefusal(err: unknown, resource?: Resource): err is GitHubFailure {
  if (!(err instanceof GitHubFailure) || err.status !== "error") return false;
  const status = err.httpStatus;
  return status !== null && status >= 200 && (status < 500 || resource === "threads");
}
