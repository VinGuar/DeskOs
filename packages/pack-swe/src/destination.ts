/**
 * Where a remote's address leads, as `host/owner/name`, however it is
 * written: `https://`, `ssh://`, or `user@host:path`. Null for anything else
 * (plain http, other ports, local folders, odd characters): DeskOS does not
 * push there. A login in the address is never part of the answer.
 */
export function destinationOf(url: string): string | null {
  const m =
    /^https:\/\/(?:[^/@\s]*@)?([A-Za-z0-9.-]+)(?::443)?\/(.+)$/.exec(url) ??
    /^ssh:\/\/(?:[^/@\s]*@)?([A-Za-z0-9.-]+)(?::22)?\/(.+)$/.exec(url) ??
    /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):([^/].*)$/.exec(url);
  if (!m) return null;
  const parts = (m[2] as string)
    .replace(/\/$/, "")
    .replace(/\.git$/, "")
    .split("/");
  if (parts.length < 2 || !parts.every((p) => /^[A-Za-z0-9._-]+$/.test(p) && !/^\.+$/.test(p))) {
    return null;
  }
  return `${(m[1] as string).toLowerCase()}/${parts.join("/")}`;
}

/** Hosts such as GitHub treat names that differ only in case as the same. */
export function sameDestination(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
