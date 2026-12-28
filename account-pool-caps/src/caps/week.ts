const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

export type Weekday = (typeof WEEKDAYS)[number];
export { WEEKDAYS };

export interface Week {
  /** First local date of the week, as YYYY-MM-DD. */
  firstDay: string;
  /** First local date of the next week. */
  nextFirstDay: string;
  startsAt: number;
  endsAt: number;
}

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function addDays(day: string, count: number): string {
  return new Date(Date.parse(day) + count * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Days and weeks in one time zone. A week ends at local midnight, so the week
 * in which the clocks change is 167 or 169 hours long.
 */
export class WeekCalendar {
  private readonly format: Intl.DateTimeFormat;
  private readonly startIndex: number;
  private current: Week | null = null;

  constructor(timeZone: string, weekStartsOn: Weekday) {
    this.format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    this.startIndex = WEEKDAYS.indexOf(weekStartsOn);
  }

  dayOf(now: number): string {
    const parts = new Map(
      this.format.formatToParts(now).map(({ type, value }) => [type, value]),
    );
    return `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}`;
  }

  /** The last instant whose local date is `day`. */
  endOfDay(day: string): number {
    return this.startOfDay(addDays(day, 1)) - 1;
  }

  weekOf(now: number): Week {
    if (
      this.current !== null &&
      now >= this.current.startsAt &&
      now < this.current.endsAt
    )
      return this.current;
    const today = this.dayOf(now);
    const weekday = new Date(Date.parse(today)).getUTCDay();
    const firstDay = addDays(today, -((weekday - this.startIndex + 7) % 7));
    const nextFirstDay = addDays(firstDay, 7);
    this.current = {
      firstDay,
      nextFirstDay,
      startsAt: this.startOfDay(firstDay),
      endsAt: this.startOfDay(nextFirstDay),
    };
    return this.current;
  }

  /** The first instant whose local date is `day`, found by bisection. */
  private startOfDay(day: string): number {
    const utcMidnight = Date.parse(day);
    let before = utcMidnight - 15 * HOUR_MS;
    let after = utcMidnight + 15 * HOUR_MS;
    while (after - before > 1) {
      const middle = Math.floor((before + after) / 2);
      if (this.dayOf(middle) >= day) after = middle;
      else before = middle;
    }
    return after;
  }
}
