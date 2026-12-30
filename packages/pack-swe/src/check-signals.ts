import type { ConnectedItems, TriageFinding, TriageSignalProvider } from "@deskos/core";
import { latestChecks, listed, moment, PullItems } from "./pull-items.ts";

const FAILED_POINTS = 15;
const NEEDS_ACTION_POINTS = 10;

/**
 * Failing checks on the owner's own open pull requests, for the triage list
 * (F4). Drafts are left out: work in progress may fail. Design: DECISIONS.md
 * "Signals from packs (M5-T04, part 4)".
 */
export class CheckSignals implements TriageSignalProvider {
  readonly label = "Checks";
  readonly #pulls: PullItems;

  constructor(items: ConnectedItems) {
    this.#pulls = new PullItems(items);
  }

  async find(signal: AbortSignal): Promise<TriageFinding[]> {
    const found: TriageFinding[] = [];
    for await (const [connector, all] of this.#pulls.read(signal)) {
      for (const [source_id, pull] of all) {
        if (pull.type !== "pull" || !pull.mine || pull.state !== "open") continue;
        const checks = latestChecks(pull, all);
        const failed = checks.filter((c) => c.result === "failed");
        const shown =
          failed.length > 0 ? failed : checks.filter((c) => c.result === "needs action");
        if (shown.length === 0) continue;
        const names = listed(shown.map((c) => c.name).sort());
        const at = shown
          .flatMap((c) => c.at ?? [])
          .sort((a, b) => moment(b) - moment(a))
          .at(0);
        found.push({
          connector,
          source_id,
          ...(pull.url === undefined ? {} : { page: pull.url }),
          text:
            failed.length > 0
              ? `Checks failed on your pull request: ${names}`
              : `Checks on your pull request need action: ${names}`,
          points: failed.length > 0 ? FAILED_POINTS : NEEDS_ACTION_POINTS,
          ...(at === undefined ? {} : { at }),
        });
      }
    }
    return found;
  }
}
