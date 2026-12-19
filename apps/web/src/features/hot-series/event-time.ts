// An event's date and time for a worldwide audience: each visitor reads them in their own time zone, with the zone named,
// on the 24 hour clock. The page itself is built with UTC, the same moment for everyone.

/**
 * The day it starts, and the time from start to end (only the start while the end is not known): "December 19, 2026",
 * "19:30 – 21:00 UTC". In the given IANA time zone, or the visitor's own without one.
 */
export function eventTime(start: string, end: string | null, timeZone?: string): [date: string, time: string] {
  const text = (moment: string, options: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat("en-US", { ...options, timeZone }).format(new Date(moment));
  const time: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  const zoned: Intl.DateTimeFormatOptions = { ...time, timeZoneName: "short" };
  return [
    text(start, { month: "long", day: "numeric", year: "numeric" }),
    end === null ? text(start, zoned) : `${text(start, time)} – ${text(end, zoned)}`,
  ];
}
