import type { ReactNode } from "react";

/**
 * The shell's icons: simple line drawings on a 16 px grid, drawn with the
 * text color. Attributes only (the CSP forbids inline styles). Always
 * decorative: the button or label next to an icon carries its name.
 */
const PATHS = {
  home: (
    <>
      <path d="M2.75 7.25 8 2.75l5.25 4.5" />
      <path d="M4 6.25v7h3v-3.5h2v3.5h3v-7" />
    </>
  ),
  jobs: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M6.75 5.6v4.8L10.6 8Z" />
    </>
  ),
  inbox: (
    <>
      <path d="M2.25 9h3.25l.9 1.75h3.2l.9-1.75h3.25" />
      <path d="M2.25 9 3.9 3.25h8.2L13.75 9v3.5a.75.75 0 0 1-.75.75H3a.75.75 0 0 1-.75-.75Z" />
    </>
  ),
  log: (
    <>
      <path d="M5.75 4h7.5M5.75 8h7.5M5.75 12h7.5" />
      <path d="M2.75 4h.5M2.75 8h.5M2.75 12h.5" />
    </>
  ),
  plus: <path d="M8 3.25v9.5M3.25 8h9.5" />,
  search: (
    <>
      <circle cx="7.25" cy="7.25" r="4.25" />
      <path d="m10.5 10.5 2.75 2.75" />
    </>
  ),
  chat: (
    <path d="M3 3.25h10a.75.75 0 0 1 .75.75v6.5a.75.75 0 0 1-.75.75H7.5L4.75 13.5v-2.25H3a.75.75 0 0 1-.75-.75V4A.75.75 0 0 1 3 3.25Z" />
  ),
  send: <path d="M8 12.75v-9.5M4 7.25l4-4 4 4" />,
  stop: <rect x="4.5" y="4.5" width="7" height="7" rx="1.25" fill="currentColor" stroke="none" />,
  close: <path d="m4.25 4.25 7.5 7.5M11.75 4.25l-7.5 7.5" />,
  chevronDown: <path d="m4.5 6.25 3.5 3.5 3.5-3.5" />,
  chevronRight: <path d="m6.25 4.5 3.5 3.5-3.5 3.5" />,
  back: <path d="M12.75 8h-9.5M7.25 4 3.25 8l4 4" />,
  forward: <path d="M3.25 8h9.5M8.75 4l4 4-4 4" />,
  pause: <path d="M6 4v8M10 4v8" />,
  play: <path d="M5.25 3.75v8.5L12 8Z" />,
  file: (
    <>
      <path d="M4 2.25h4.75l3.25 3.25v8.25H4Z" />
      <path d="M8.75 2.25V5.5H12" />
    </>
  ),
  edit: (
    <>
      <path d="M10.25 3 13 5.75 6 12.75H3.25V10Z" />
      <path d="M8.75 4.5l2.75 2.75" />
    </>
  ),
  terminal: (
    <>
      <rect x="2" y="2.75" width="12" height="10.5" rx="1.5" />
      <path d="m4.75 6.25 1.75 1.75-1.75 1.75M8.25 10h3" />
    </>
  ),
  globe: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M2.25 8h11.5M8 2.25c1.6 1.6 2.4 3.5 2.4 5.75S9.6 12.15 8 13.75C6.4 12.15 5.6 10.25 5.6 8S6.4 3.85 8 2.25Z" />
    </>
  ),
  folder: (
    <path d="M2.25 4.5a1 1 0 0 1 1-1h3l1.5 1.5h5a1 1 0 0 1 1 1v5.75a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1Z" />
  ),
  list: <path d="M3 4.5h10M3 8h10M3 11.5h6" />,
  tool: (
    <path d="M9.6 2.6a3.25 3.25 0 0 0-4 4L2.75 9.45a1.4 1.4 0 0 0 2 2L7.6 8.6a3.25 3.25 0 0 0 4-4l-1.85 1.85-1.6-.4-.4-1.6Z" />
  ),
  plug: <path d="M6 2.25v3M10 2.25v3M4.25 5.25h7.5v2.5a3.75 3.75 0 0 1-7.5 0ZM8 11.5v2.25" />,
  check: <path d="m3.5 8.25 3 3 6-6.5" />,
  checkCircle: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="m5.6 8.1 1.65 1.65 3.2-3.5" />
    </>
  ),
  alert: (
    <>
      <path d="M7.13 2.75a1 1 0 0 1 1.74 0l5.2 9.25a1 1 0 0 1-.87 1.5H2.8a1 1 0 0 1-.87-1.5Z" />
      <path d="M8 6.25v3M8 11.25v.25" />
    </>
  ),
  xCircle: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="m6 6 4 4M10 6l-4 4" />
    </>
  ),
  ban: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="m3.95 12.05 8.1-8.1" />
    </>
  ),
  clock: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 4.75V8l2.25 1.5" />
    </>
  ),
  trash: (
    <>
      <path d="M2.75 4.5h10.5M6.25 4.5V3h3.5v1.5" />
      <path d="m4.25 4.5.6 8.5a.75.75 0 0 0 .75.75h4.8a.75.75 0 0 0 .75-.75l.6-8.5" />
    </>
  ),
  bolt: <path d="M8.75 1.75 3.5 9h4.25l-.5 5.25L12.5 7H8.25Z" />,
  sun: (
    <>
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05" />
    </>
  ),
  moon: <path d="M13.25 9.6A5.5 5.5 0 1 1 6.4 2.75a4.4 4.4 0 0 0 6.85 6.85Z" />,
  layout: (
    <>
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.75" />
      <path d="M7.25 2.75v10.5M7.25 8h6.5" />
    </>
  ),
  app: (
    <>
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.75" />
      <path d="M2.25 5.75h11.5" />
    </>
  ),
  copy: (
    <>
      <rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.5" />
      <path d="M10.75 5.25v-1a1.5 1.5 0 0 0-1.5-1.5h-5a1.5 1.5 0 0 0-1.5 1.5v5a1.5 1.5 0 0 0 1.5 1.5h1" />
    </>
  ),
  monitor: (
    <>
      <rect x="1.75" y="2.75" width="12.5" height="8.25" rx="1.25" />
      <path d="M5.5 13.5h5M8 11v2.5" />
    </>
  ),
  expand: <path d="M9.5 2.75h3.75V6.5M13.25 2.75 9 7M6.5 13.25H2.75V9.5M2.75 13.25 7 9" />,
  info: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 7.25v3.5M8 5.25v.25" />
    </>
  ),
  layers: (
    <>
      <path d="m8 2.25 5.75 3L8 8.25l-5.75-3Z" />
      <path d="m2.25 8 5.75 3 5.75-3M2.25 10.75l5.75 3 5.75-3" />
    </>
  ),
  task: (
    <>
      <rect x="2.75" y="2.75" width="10.5" height="10.5" rx="2" />
      <path d="m5.5 8.1 1.75 1.75L10.6 6.4" />
    </>
  ),
  reply: <path d="M6.5 4 2.75 7.75l3.75 3.75M3 7.75h6.25a4 4 0 0 1 4 4v.5" />,
} as const;

export type IconName = keyof typeof PATHS;

export function Icon(props: { name: IconName; className?: string }): ReactNode {
  return (
    <svg
      className={props.className ? `dk-icon ${props.className}` : "dk-icon"}
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[props.name]}
    </svg>
  );
}

/** The DeskOS mark: a screen on a desk. */
export function Logo(props: { className?: string }): ReactNode {
  return (
    <svg
      className={props.className ? `dk-logo ${props.className}` : "dk-logo"}
      viewBox="0 0 20 20"
      width="20"
      height="20"
      aria-hidden="true"
      focusable="false"
    >
      <rect width="20" height="20" rx="5.5" fill="currentColor" />
      <rect
        className="dk-logo-ink"
        x="5"
        y="5.5"
        width="10"
        height="6.5"
        rx="1.25"
        fill="none"
        strokeWidth="1.5"
      />
      <path
        className="dk-logo-ink"
        d="M8 14.75h4M10 12v2.75"
        fill="none"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
