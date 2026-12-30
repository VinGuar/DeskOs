import type { Issue, PullRequest, Review } from "./schemas.ts";

/**
 * What an item has to do with the owner, noted when it is read: later only the
 * item is at hand, not whose token read it. DECISIONS.md "What GitHub asks of
 * the owner (M5-T03, part 1b)".
 */
export type Mark = "author" | "reviewer" | "assignee" | "named" | "pull_author";

/** The owner's login, or undefined when it is not known: then nothing is marked. */
export type Me = string | undefined;

/** The case of a login does not matter to GitHub. */
export function isMe(me: Me, login: string | undefined): boolean {
  return me !== undefined && login !== undefined && login.toLowerCase() === me.toLowerCase();
}

/** A pull request or an issue. */
export function pullMarks(
  me: Me,
  of: Pick<PullRequest | Issue, "user" | "assignees"> & {
    body?: string | null | undefined;
    requested_reviewers?: PullRequest["requested_reviewers"];
  },
): { me?: Mark[] } {
  const among = (people: PullRequest["assignees"]) => (people ?? []).some((p) => isMe(me, p.login));
  return marked([
    ["author", isMe(me, of.user?.login)],
    ["reviewer", among(of.requested_reviewers)],
    ["assignee", among(of.assignees)],
    ["named", names(me, of.body)],
  ]);
}

/**
 * A review, among all of its pull request. Closing the pull request or asking
 * for another review updates the pull request, and then its reviews are read
 * again, so these marks stay true.
 */
export function reviewMarks(
  me: Me,
  review: Review,
  pull: PullRequest,
  all: readonly Review[],
): { me?: Mark[]; pull_state: string; answered?: true; wordless?: true } {
  const by = review.user?.login;
  const answered =
    by !== undefined &&
    ((pull.requested_reviewers ?? []).some((p) => isMe(by, p.login)) ||
      all.some((r) => isMe(by, r.user?.login) && isVerdict(r) && isAfter(r, review)));
  return {
    pull_state: pull.state,
    // The same person gave a verdict since, or was asked to look again.
    ...(answered ? { answered: true } : {}),
    // Kept apart from the text, which is deleted after the retention period.
    ...(review.body.trim() === "" ? { wordless: true } : {}),
    ...marked([
      ["author", isMe(me, by)],
      ["pull_author", isMe(me, pull.user?.login)],
      ["named", names(me, review.body)],
    ]),
  };
}

/** A thread of comments is answered when the owner had the last word, and it is known to be the last. */
export function threadMarks(
  me: Me,
  said: readonly { by: string | null }[],
  count: number,
): { answered?: true } {
  const last = said.at(-1)?.by ?? undefined;
  return said.length >= count && isMe(me, last) ? { answered: true } : {};
}

const isVerdict = (r: Review) => r.state === "APPROVED" || r.state === "CHANGES_REQUESTED";

function isAfter(a: Review, b: Review): boolean {
  if (a.submitted_at === undefined || b.submitted_at === undefined) return false;
  const apart = Date.parse(a.submitted_at) - Date.parse(b.submitted_at);
  return apart > 0 || (apart === 0 && a.id > b.id);
}

/** "@login", but neither an address nor a team ("@owner/team"). */
function names(me: Me, text: string | null | undefined): boolean {
  if (me === undefined || !text) return false;
  for (const [, login] of text.matchAll(/(?<![\w@/.-])@([\w-]{1,100})(?![\w/-])/g)) {
    if (isMe(me, login)) return true;
  }
  return false;
}

function marked(all: readonly (readonly [Mark, boolean])[]): { me?: Mark[] } {
  const me = all.filter(([, is]) => is).map(([mark]) => mark);
  return me.length === 0 ? {} : { me };
}
