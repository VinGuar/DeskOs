import { Fragment, type ReactNode, useState } from "react";
import type { ConversationSummaryView, WorkspaceSummary } from "../api/client.ts";
import type { StreamStatus } from "../api/event-stream.ts";
import { Icon, type IconName, Logo } from "./icons.tsx";

/**
 * The sidebar: workspace, a new chat, the views, the owner's chats, and the
 * controls that used to crowd a header (Ask, commands, the kill switch,
 * theme). Counts on nav items are described, not named, so each item's
 * accessible name stays its view's name.
 */

export type NavView =
  | "home"
  | "triage"
  | "work"
  | "jobs"
  | "approvals"
  | "modes"
  | "pastes"
  | "connectors"
  | "audit";
export type Theme = "system" | "light" | "dark";

const NEXT_THEME: Record<Theme, Theme> = { system: "light", light: "dark", dark: "system" };
const THEME_ICON: Record<Theme, IconName> = { system: "monitor", light: "sun", dark: "moon" };
const THEME_NAME: Record<Theme, string> = { system: "System", light: "Light", dark: "Dark" };

export interface NavItem {
  id: NavView;
  label: string;
  icon: IconName;
  /** A number to show, such as how many wait on the owner. */
  count?: number;
  /** What the count means, for screen readers. */
  countLabel?: string;
}

export function Sidebar(props: {
  workspaces: readonly WorkspaceSummary[] | null;
  current: string | null;
  onWorkspace: (id: string) => void;
  nav: readonly NavItem[];
  /** The view that is open, or null when none of the nav items is. */
  active: NavView | null;
  onView: (view: NavView) => void;
  chats: readonly ConversationSummaryView[];
  openChat: string | null;
  onOpenChat: (id: string) => void;
  onNewChat: () => void;
  onDeleteChat: (id: string) => void;
  askOpen: boolean;
  onAsk: () => void;
  onCommands: () => void;
  paused: boolean;
  onTogglePause: () => void;
  streamStatus: StreamStatus;
  theme: Theme;
  onTheme: (theme: Theme) => void;
}): ReactNode {
  const [confirm, setConfirm] = useState<string | null>(null);
  const live =
    props.streamStatus === "open"
      ? "Live"
      : props.streamStatus === "connecting"
        ? "Connecting"
        : "Offline";
  const next = NEXT_THEME[props.theme];
  return (
    <aside className="dk-sidebar" aria-label="Sidebar">
      <div className="dk-side-top">
        <div className="dk-brand">
          <Logo />
          <span>DeskOS</span>
        </div>
        <select
          aria-label="Workspace"
          className="dk-input dk-input-sm"
          value={props.current ?? ""}
          onChange={(e) => props.onWorkspace(e.target.value)}
          disabled={!props.workspaces || props.workspaces.length === 0}
        >
          {(props.workspaces ?? []).map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
        <button type="button" className="dk-btn dk-new-chat" onClick={props.onNewChat}>
          <Icon name="plus" />
          New chat
        </button>
      </div>
      <nav aria-label="Views" className="dk-nav">
        {props.nav.map((item) => {
          const counted = item.count !== undefined && item.count > 0;
          return (
            <Fragment key={item.id}>
              <button
                type="button"
                className="dk-nav-item"
                aria-current={props.active === item.id ? "page" : undefined}
                aria-describedby={counted ? `nav-${item.id}-count` : undefined}
                onClick={() => props.onView(item.id)}
              >
                <Icon name={item.icon} />
                <span>{item.label}</span>
                {counted ? (
                  <span className="dk-count dk-count-accent" aria-hidden="true">
                    {item.count}
                  </span>
                ) : null}
              </button>
              {counted ? (
                // Outside the button, so the item's name stays the view's name.
                <span id={`nav-${item.id}-count`} className="dk-visually-hidden">
                  {`${item.count} ${item.countLabel ?? "waiting"}`}
                </span>
              ) : null}
            </Fragment>
          );
        })}
      </nav>
      <div className="dk-side-chats">
        <h2 className="dk-side-heading" id="side-chats-title">
          Chats
        </h2>
        <nav aria-labelledby="side-chats-title">
          {props.chats.length === 0 ? (
            <p className="dk-side-empty">Your chats show up here.</p>
          ) : (
            <ul className="dk-chats">
              {props.chats.map((c) => {
                const current = c.id === props.openChat;
                return (
                  <li
                    key={c.id}
                    className="dk-chat-row"
                    data-current={current ? "true" : undefined}
                  >
                    {confirm === c.id ? (
                      <div className="dk-chat-confirm">
                        <span>Delete this chat?</span>
                        <button
                          type="button"
                          className="dk-btn dk-btn-sm dk-btn-danger-solid"
                          onClick={() => {
                            setConfirm(null);
                            props.onDeleteChat(c.id);
                          }}
                        >
                          Delete
                        </button>
                        <button
                          type="button"
                          className="dk-btn dk-btn-sm dk-btn-ghost"
                          onClick={() => setConfirm(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="dk-chat-open"
                          aria-current={current ? "page" : undefined}
                          title={c.title}
                          onClick={() => props.onOpenChat(c.id)}
                        >
                          {c.title}
                        </button>
                        <button
                          type="button"
                          className="dk-chat-delete"
                          aria-label={`Delete ${c.title}`}
                          title="Delete"
                          onClick={() => setConfirm(c.id)}
                        >
                          <Icon name="trash" />
                        </button>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </nav>
      </div>
      <div className="dk-side-foot">
        <button
          type="button"
          className="dk-nav-item"
          aria-pressed={props.askOpen}
          onClick={props.onAsk}
        >
          <Icon name="chat" />
          <span>Ask</span>
          <kbd className="dk-kbd">Ctrl J</kbd>
        </button>
        <button type="button" className="dk-nav-item" onClick={props.onCommands}>
          <Icon name="search" />
          <span>Commands</span>
          <kbd className="dk-kbd">Ctrl K</kbd>
        </button>
        <button
          type="button"
          className="dk-nav-item"
          data-paused={props.paused ? "true" : undefined}
          aria-pressed={props.paused}
          onClick={props.onTogglePause}
        >
          <Icon name={props.paused ? "play" : "pause"} />
          <span>{props.paused ? "Resume automation" : "Pause automation"}</span>
        </button>
        <div className="dk-side-status">
          <span
            className="dk-live"
            data-status={props.streamStatus}
            title={`Live updates: ${live}`}
          >
            <span className="dk-live-dot" aria-hidden="true" />
            {live}
          </span>
          <button
            type="button"
            className="dk-btn dk-btn-ghost dk-btn-sm dk-btn-icon"
            aria-label={`Theme: ${THEME_NAME[props.theme]}`}
            title={`Theme: ${THEME_NAME[props.theme]}. Click for ${THEME_NAME[next].toLowerCase()}.`}
            onClick={() => props.onTheme(next)}
          >
            <Icon name={THEME_ICON[props.theme]} />
          </button>
        </div>
      </div>
    </aside>
  );
}
