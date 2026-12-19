// An event's date and time for a worldwide audience: each visitor reads them in their own time zone, with the zone named
// and their own 12 or 24 hour clock. The page itself is built with UTC, the same moment for everyone.

export interface Clock {
  /** An IANA time zone; the visitor's own when absent. */
  readonly timeZone?: string;
  readonly hourCycle?: Intl.DateTimeFormatOptions["hourCycle"];
}

/** What the page is built with: "December 19, 2026", "19:30 – 21:00 UTC". */
export const UTC_CLOCK: Clock = { timeZone: "UTC", hourCycle: "h23" };

/** The visitor's time zone (the browser's), on a 12 or 24 hour clock as their language has it. */
export function visitorClock(): Clock {
  return { hourCycle: new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hourCycle };
}

/** The day it starts, and the time from start to end (only the start while the end is not known) with the zone. */
export function eventTime(start: string, end: string | null, clock: Clock): [date: string, time: string] {
  const text = (moment: string, options: Intl.DateTimeFormatOptions): string =>
    // Some browsers put a narrow space before AM/PM, which the site's fonts do not have.
    new Intl.DateTimeFormat("en-US", { ...options, ...clock }).format(new Date(moment)).replaceAll("\u202f", " ");
  const time: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
  const zoned: Intl.DateTimeFormatOptions = { ...time, timeZoneName: "short" };
  return [
    text(start, { month: "long", day: "numeric", year: "numeric" }),
    end === null ? text(start, zoned) : `${text(start, time)} – ${text(end, zoned)}`,
  ];
}
