import {
  type Capability,
  type Connector,
  ConnectorFailure,
  type FetchPage,
  type HealthReport,
} from "@deskos/core";
import type { GoogleClient } from "./client.ts";
import { endpoints } from "./endpoints.ts";

/** Which calendars there are, and their events. Not sharing rules or settings. */
export const CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events.readonly",
] as const;

/**
 * Google Calendar. So far only the sign-in and `health`: it claims no
 * capability until reading events is built (M4-T02 part 2), so no feature
 * counts on it.
 */
export class GoogleCalendarConnector implements Connector {
  readonly id: string;
  readonly kind = "calendar";
  readonly provider = "google";
  readonly capabilities: readonly Capability[] = [];
  readonly #client: GoogleClient;

  constructor(opts: { id: string; client: GoogleClient }) {
    this.id = opts.id;
    this.#client = opts.client;
  }

  /** Failures are thrown: the host turns them into a status. */
  async health(signal: AbortSignal): Promise<HealthReport> {
    await this.#client.get(endpoints.primaryCalendar(), signal);
    return { status: "ok" };
  }

  async fetchSince(): Promise<FetchPage> {
    throw new ConnectorFailure("error", "reading Google Calendar is not built yet");
  }
}
