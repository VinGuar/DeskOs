const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
/** Hours from UTC. RFC 5322 names only these; other names count as UTC, as it says. */
const ZONES: Readonly<Record<string, number>> = {
  est: -5,
  edt: -4,
  cst: -6,
  cdt: -5,
  mst: -7,
  mdt: -6,
  pst: -8,
  pdt: -7,
};
const DATE =
  /(\d{1,2})\s{1,9}([a-z]{3})[a-z]{0,6}\s{1,9}(\d{4}|\d{2})\s{1,9}(\d{1,2}):(\d{2})(?::(\d{2}))?\s{0,9}([+-]\d{4}|[a-z]{1,5})?/i;

/** The `Date` header (`Wed, 23 Dec 2026 03:52:00 -0500`) as an ISO instant, or null. */
export function readDate(header: string): string | null {
  const m = DATE.exec(header.slice(0, 200));
  if (!m) return null;
  const [, day, monthName = "", yearText = "", hour, minute, second = "0", zone = ""] = m;
  const month = MONTHS.indexOf(monthName.toLowerCase());
  const short = Number(yearText);
  const year = yearText.length === 4 ? short : short + (short < 50 ? 2000 : 1900);
  const fields = [year, month, Number(day), Number(hour), Number(minute)] as const;
  const local = new Date(Date.UTC(...fields, Math.min(Number(second), 59)));
  const isReal =
    month !== -1 &&
    year >= 1970 &&
    local.getUTCMonth() === month &&
    local.getUTCDate() === Number(day) &&
    local.getUTCHours() === Number(hour) &&
    local.getUTCMinutes() === Number(minute);
  if (!isReal) return null;
  const at = new Date(local.getTime() - offsetMinutes(zone) * 60_000);
  // Core takes years of four digits only.
  return at.getUTCFullYear() > 9999 ? null : at.toISOString();
}

function offsetMinutes(zone: string): number {
  const m = /^([+-])(\d{2})(\d{2})$/.exec(zone);
  if (!m) return (ZONES[zone.toLowerCase()] ?? 0) * 60;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}
