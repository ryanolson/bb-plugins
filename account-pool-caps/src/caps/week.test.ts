import { describe, expect, it } from "vitest";
import { WeekCalendar } from "./week.js";

const HOUR = 60 * 60 * 1_000;
const iso = (value: number) => new Date(value).toISOString();

describe("WeekCalendar", () => {
  const denver = new WeekCalendar("America/Denver", "monday");

  it("runs from Monday midnight to Monday midnight in local time", () => {
    const week = denver.weekOf(Date.parse("2026-12-26T18:00:00Z"));
    expect(week.firstDay).toBe("2026-12-21");
    expect(week.nextFirstDay).toBe("2026-12-28");
    expect(iso(week.startsAt)).toBe("2026-12-21T07:00:00.000Z");
    expect(iso(week.endsAt)).toBe("2026-12-28T07:00:00.000Z");
  });

  it("switches weeks at the exact boundary", () => {
    const boundary = Date.parse("2026-12-28T07:00:00Z");
    expect(denver.weekOf(boundary - 1).firstDay).toBe("2026-12-21");
    expect(denver.weekOf(boundary).firstDay).toBe("2026-12-28");
    expect(denver.dayOf(boundary - 1)).toBe("2026-12-27");
    expect(denver.dayOf(boundary)).toBe("2026-12-28");
  });

  it.each([
    ["2026-03-04T12:00:00Z", 167, "2026-03-09T06:00:00.000Z"],
    ["2026-10-28T12:00:00Z", 169, "2026-11-02T07:00:00.000Z"],
  ])(
    "ends the week of a clock change at local midnight (%s)",
    (now, hours, end) => {
      const week = denver.weekOf(Date.parse(now));
      expect((week.endsAt - week.startsAt) / HOUR).toBe(hours);
      expect(iso(week.endsAt)).toBe(end);
    },
  );

  it("starts on the configured day", () => {
    const week = new WeekCalendar("Pacific/Auckland", "friday").weekOf(
      Date.parse("2026-12-26T18:00:00Z"),
    );
    expect(week.firstDay).toBe("2026-12-25");
    expect(iso(week.startsAt)).toBe("2026-12-24T11:00:00.000Z");
  });
});
