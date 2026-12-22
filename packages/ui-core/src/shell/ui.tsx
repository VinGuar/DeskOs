import type { KeyboardEvent, ReactNode } from "react";
import { Icon, type IconName } from "./icons.tsx";
import { stateLabel, stateTone, type Tone } from "./job-state.ts";

/** Small building blocks the shell's views share. */

export function PageHeader(props: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  id?: string;
}): ReactNode {
  return (
    <header className="dk-page-head">
      <div className="dk-page-heading">
        <h1 className="dk-page-title" {...(props.id ? { id: props.id } : {})}>
          {props.title}
        </h1>
        {props.subtitle ? <p className="dk-page-sub">{props.subtitle}</p> : null}
      </div>
      {props.actions ? <div className="dk-page-actions">{props.actions}</div> : null}
    </header>
  );
}

/** A dot and a word: where something stands. */
export function StatusDot(props: { tone: Tone; label: string; testId?: string }): ReactNode {
  return (
    <span
      className="dk-status"
      data-tone={props.tone}
      {...(props.testId ? { "data-testid": props.testId } : {})}
    >
      {props.label}
    </span>
  );
}

export function JobState(props: { state: string; testId?: string }): ReactNode {
  return (
    <StatusDot
      tone={stateTone(props.state)}
      label={stateLabel(props.state)}
      {...(props.testId ? { testId: props.testId } : {})}
    />
  );
}

export function EmptyState(props: {
  icon: IconName;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  label?: string;
}): ReactNode {
  return (
    <div className="dk-empty" {...(props.label ? { role: "note", "aria-label": props.label } : {})}>
      <span className="dk-empty-icon">
        <Icon name={props.icon} />
      </span>
      <p className="dk-empty-title">{props.title}</p>
      {props.children ? <div className="dk-empty-text">{props.children}</div> : null}
      {props.action ? <div className="dk-empty-action">{props.action}</div> : null}
    </div>
  );
}

export function Spinner(): ReactNode {
  return <span className="dk-spinner" aria-hidden="true" />;
}

export interface TabSpec<T extends string> {
  id: T;
  label: string;
  /** Shown beside the label, such as how many files changed. */
  badge?: string;
}

/** Tabs with the keyboard behavior people expect: arrows, Home, End. */
export function Tabs<T extends string>(props: {
  id: string;
  label: string;
  tabs: readonly TabSpec<T>[];
  value: T;
  onChange: (tab: T) => void;
}): ReactNode {
  const { tabs, value } = props;
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = tabs.findIndex((t) => t.id === value);
    let next = -1;
    if (e.key === "ArrowRight") next = (at + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (at - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    const tab = tabs[next];
    if (!tab) return;
    e.preventDefault();
    props.onChange(tab.id);
    const el = document.getElementById(`${props.id}-tab-${tab.id}`);
    el?.focus();
  };
  return (
    <div role="tablist" aria-label={props.label} className="dk-tabs" onKeyDown={onKey}>
      {tabs.map((t) => (
        <button
          key={t.id}
          id={`${props.id}-tab-${t.id}`}
          type="button"
          role="tab"
          className="dk-tab"
          aria-selected={t.id === value}
          aria-controls={`${props.id}-panel`}
          tabIndex={t.id === value ? 0 : -1}
          onClick={() => props.onChange(t.id)}
        >
          {t.label}
          {t.badge ? <span className="dk-count">{t.badge}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function TabPanel(props: { id: string; tab: string; children: ReactNode }): ReactNode {
  return (
    <div
      role="tabpanel"
      id={`${props.id}-panel`}
      aria-labelledby={`${props.id}-tab-${props.tab}`}
      className="dk-tabpanel"
    >
      {props.children}
    </div>
  );
}
