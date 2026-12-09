// Model call window: when model and embedding requests may be sent (Beijing time). Collection,
// ingest, body extraction and the rule-based daily report keep running; a closed window defers
// model work instead of failing it.
//
// MODEL_CALL_WINDOW=[<days>=]<windows>[;...]
//   <days>    mon..sun, a range mon-fri, or a list sat,sun; an entry without days is the default
//             for days not listed. Days are Beijing calendar days.
//   <windows> HH:mm-HH:mm separated by ','; 00:00-24:00 is all day; empty is closed all day. A
//             window belongs to the day it starts (23:00-02:00 covers the next morning). The start
//             minute is open, the end minute is not.
// No value (or blank) is always open, so an existing deployment keeps its behaviour. A malformed
// value throws when the process starts.
//
// MODEL_CALL_HOLIDAYS=YYYY-MM-DD[..YYYY-MM-DD][,...] opens those Beijing dates all day (statutory
// holidays are off-peak all day too). List only real holidays: a wrong date opens a peak hour.
//
// DeepSeek's off-peak hours (peak: Mon-Fri 09:00-12:00 and 14:00-18:00) are:
//   MODEL_CALL_WINDOW=mon-fri=00:00-09:00,12:00-14:00,18:00-24:00;sat-sun=00:00-24:00
import { addDays, beijingAt, beijingDate, beijingTime, isValidDate } from "@aihot/contracts/time";

const DAY_NAMES = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const DAY_INDEX = new Map<string, number>(DAY_NAMES.map((name, index) => [name, index]));
const MINUTES_PER_DAY = 1440;

interface Window {
  /** Minutes from the start day's 00:00; the end may pass 24:00 for a window crossing midnight. */
  start: number;
  end: number;
}

export interface ModelWindowSchedule {
  configured: boolean;
  /** Monday..Sunday; an empty list closes that day. */
  byDay: Window[][];
  /** Beijing dates (YYYY-MM-DD) that are open all day. */
  holidays: Set<string>;
}

export class ModelWindowClosedError extends Error {
  /** When the next window opens. */
  readonly opensAt: Date;
  constructor(opensAt: Date) {
    super(`Outside MODEL_CALL_WINDOW; model calls resume at ${opensAt.toISOString()}`);
    this.opensAt = opensAt;
  }
}

function fail(message: string): never {
  throw new Error(`MODEL_CALL_WINDOW: ${message}`);
}

function minuteOfDay(value: string, label: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) fail(`${label} "${value}" is not HH:mm`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || minute > 59 || (hour === 24 && minute !== 0)) fail(`${label} "${value}" is out of range`);
  return hour * 60 + minute;
}

function parseWindows(text: string): Window[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return trimmed.split(",").map((part) => {
    const [startText, endText, ...rest] = part.split("-");
    if (!startText || !endText || rest.length) fail(`"${part}" is not HH:mm-HH:mm`);
    const start = minuteOfDay(startText, "start");
    let end = minuteOfDay(endText, "end");
    if (start >= MINUTES_PER_DAY) fail(`start "${startText}" must be before 24:00`);
    if (end === start) end += MINUTES_PER_DAY;
    else if (end < start) end += MINUTES_PER_DAY;
    return { start, end };
  }).sort((a, b) => a.start - b.start);
}

function parseDays(text: string): number[] {
  const days = new Set<number>();
  for (const token of text.split(",").map((value) => value.trim().toLowerCase()).filter(Boolean)) {
    const range = /^([a-z]{3})-([a-z]{3})$/.exec(token);
    if (range) {
      const from = DAY_INDEX.get(range[1]!);
      const to = DAY_INDEX.get(range[2]!);
      if (from === undefined || to === undefined || from > to) fail(`day range "${token}" is not a Monday..Sunday range`);
      for (let day = from; day <= to; day++) days.add(day);
      continue;
    }
    const day = DAY_INDEX.get(token);
    if (day === undefined) fail(`unknown day "${token}"`);
    days.add(day);
  }
  if (!days.size) fail("a day rule names no day");
  return [...days];
}

function parseHolidays(raw: string | undefined): Set<string> {
  const dates = new Set<string>();
  for (const token of (raw ?? "").split(",").map((value) => value.trim()).filter(Boolean)) {
    const [from, to, ...rest] = token.split("..");
    if (!from || !isValidDate(from) || rest.length) {
      throw new Error(`MODEL_CALL_HOLIDAYS: "${token}" is not YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD`);
    }
    if (to !== undefined) {
      if (!isValidDate(to) || to < from) throw new Error(`MODEL_CALL_HOLIDAYS: "${token}" is not a valid date range`);
      let date = from;
      let days = 0;
      while (date <= to) {
        dates.add(date);
        date = addDays(date, 1);
        if (++days > 400) throw new Error(`MODEL_CALL_HOLIDAYS: "${token}" spans more than 400 days`);
      }
    } else dates.add(from);
  }
  return dates;
}

/** Parses the two variables; `holidaysRaw` is the MODEL_CALL_HOLIDAYS value. */
export function parseModelWindow(raw: string | undefined, holidaysRaw?: string): ModelWindowSchedule {
  const text = (raw ?? "").trim();
  const holidays = parseHolidays(holidaysRaw);
  if (!text) return { configured: false, byDay: Array.from({ length: 7 }, () => []), holidays };
  const specific = new Map<number, Window[]>();
  let defaultWindows: Window[] | null = null;
  for (const part of text.split(";").map((value) => value.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq === -1) {
      defaultWindows = [...(defaultWindows ?? []), ...parseWindows(part)];
    } else {
      const days = parseDays(part.slice(0, eq));
      const windows = parseWindows(part.slice(eq + 1));
      for (const day of days) specific.set(day, [...(specific.get(day) ?? []), ...windows]);
    }
  }
  const byDay = Array.from({ length: 7 }, (_, day) => (specific.has(day) ? specific.get(day)! : (defaultWindows ?? [])));
  if (byDay.every((windows) => windows.length === 0)) fail("every day is closed; remove MODEL_CALL_WINDOW to stop model calls");
  return { configured: true, byDay, holidays };
}

function mondayIndex(date: string): number {
  return (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
}

function minuteOfBeijing(instant: Date): number {
  const [hour, minute] = beijingTime(instant).split(":").map(Number) as [number, number];
  return hour * 60 + minute;
}

export function modelWindowOpenAt(schedule: ModelWindowSchedule, now: Date): boolean {
  if (!schedule.configured) return true;
  const date = beijingDate(now);
  if (schedule.holidays.has(date)) return true;
  const day = mondayIndex(date);
  const minute = minuteOfBeijing(now);
  if (schedule.byDay[day]!.some((window) => minute >= window.start && minute < Math.min(window.end, MINUTES_PER_DAY))) return true;
  // A window of the previous day may run past midnight into today.
  const previous = (day + 6) % 7;
  return schedule.byDay[previous]!.some((window) => window.end > MINUTES_PER_DAY && minute < window.end - MINUTES_PER_DAY);
}

function clock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

function endOfWindow(window: Window, date: string): Date {
  if (window.end === MINUTES_PER_DAY) return beijingAt(addDays(date, 1), "00:00");
  if (window.end > MINUTES_PER_DAY) return beijingAt(addDays(date, 1), clock(window.end - MINUTES_PER_DAY));
  return beijingAt(date, clock(window.end));
}

export function nextModelWindowOpenAt(schedule: ModelWindowSchedule, now: Date): Date {
  if (!schedule.configured || modelWindowOpenAt(schedule, now)) return now;
  const today = beijingDate(now);
  for (let offset = 0; offset <= 7; offset++) {
    const date = addDays(today, offset);
    if (schedule.holidays.has(date)) {
      const start = beijingAt(date, "00:00");
      if (start.getTime() > now.getTime()) return start;
      continue;
    }
    const day = mondayIndex(date);
    for (const window of schedule.byDay[day]!) {
      const start = beijingAt(date, clock(window.start));
      if (start.getTime() > now.getTime()) return start;
      if (now.getTime() < endOfWindow(window, date).getTime()) return now; // already open
    }
  }
  return new Date(now.getTime() + 7 * 86_400_000);
}

/** The start of the open interval `now` falls in; the epoch when there is no window (always open). */
export function currentModelWindowOpenStartAt(schedule: ModelWindowSchedule, now: Date): Date {
  if (!schedule.configured) return new Date(0);
  if (!modelWindowOpenAt(schedule, now)) return now;
  let cursor = now.getTime();
  const limit = cursor - 7 * 86_400_000;
  while (cursor > limit) {
    const previous = new Date(cursor - 60_000);
    if (!modelWindowOpenAt(schedule, previous)) break;
    cursor = previous.getTime();
  }
  return new Date(cursor);
}

let cached: { raw: string; holidays: string; schedule: ModelWindowSchedule } | null = null;

function currentSchedule(): ModelWindowSchedule {
  const raw = process.env.MODEL_CALL_WINDOW ?? "";
  const holidays = process.env.MODEL_CALL_HOLIDAYS ?? "";
  if (!cached || cached.raw !== raw || cached.holidays !== holidays) {
    cached = { raw, holidays, schedule: parseModelWindow(raw, holidays) };
  }
  return cached.schedule;
}

export function modelWindowOpen(now = new Date()): boolean {
  return modelWindowOpenAt(currentSchedule(), now);
}

export function nextModelWindowOpen(now = new Date()): Date {
  return nextModelWindowOpenAt(currentSchedule(), now);
}

export function currentModelWindowOpenStart(now = new Date()): Date {
  return currentModelWindowOpenStartAt(currentSchedule(), now);
}

/** Throws before a model request is sent, so no receipt or budget is spent while the window is closed. */
export function assertModelWindowOpen(now = new Date()): void {
  if (!modelWindowOpen(now)) throw new ModelWindowClosedError(nextModelWindowOpen(now));
}

/** Largest closed run in a normal week (holidays only open more). Used for the startup warning. */
export function maxClosedGapMinutesAt(schedule: ModelWindowSchedule): number {
  if (!schedule.configured) return 0;
  const monday = beijingAt("2026-01-05", "00:00");
  let max = 0;
  let run = 0;
  for (let minute = 0; minute < 7 * MINUTES_PER_DAY; minute++) {
    if (modelWindowOpenAt(schedule, new Date(monday.getTime() + minute * 60_000))) run = 0;
    else {
      run++;
      if (run > max) max = run;
    }
  }
  return max;
}

/** Parses once at startup so a typo fails the process instead of every job; warns about long gaps. */
export function validateModelWindow(): void {
  const schedule = currentSchedule();
  if (!schedule.configured) return;
  const gap = maxClosedGapMinutesAt(schedule);
  if (gap > 12 * 60) {
    console.warn(JSON.stringify({
      level: "warn",
      msg: "MODEL_CALL_WINDOW closes for longer than 12 hours; selected items discovered in that gap are not pushed to groups",
      minutes: gap,
    }));
  }
}
