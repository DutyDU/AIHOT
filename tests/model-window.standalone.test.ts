// MODEL_CALL_WINDOW: day rules, Beijing time, cross-midnight windows, holidays, and the next open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { beijingAt } from "@aihot/contracts/time";
import {
  assertModelWindowOpen,
  currentModelWindowOpenStartAt,
  maxClosedGapMinutesAt,
  modelWindowOpenAt,
  ModelWindowClosedError,
  nextModelWindowOpenAt,
  parseModelWindow,
} from "@aihot/backend/lib/model-window";

const at = (date: string, time: string) => beijingAt(date, time);
const same = (actual: Date, expected: Date) => assert.equal(actual.getTime(), expected.getTime(), actual.toISOString());

test("no value keeps every call open", () => {
  const schedule = parseModelWindow(undefined);
  assert.equal(schedule.configured, false);
  assert.equal(modelWindowOpenAt(schedule, at("2026-01-05", "03:17")), true);
  same(nextModelWindowOpenAt(schedule, at("2026-01-05", "03:17")), at("2026-01-05", "03:17"));
});

test("a daily window opens at its start and closes at its end", () => {
  const schedule = parseModelWindow("10:00-11:00");
  assert.equal(modelWindowOpenAt(schedule, at("2026-01-05", "10:00")), true);
  assert.equal(modelWindowOpenAt(schedule, at("2026-01-05", "10:59")), true);
  assert.equal(modelWindowOpenAt(schedule, at("2026-01-05", "09:59")), false);
  assert.equal(modelWindowOpenAt(schedule, at("2026-01-05", "11:00")), false);
  same(nextModelWindowOpenAt(schedule, at("2026-01-05", "09:59")), at("2026-01-05", "10:00"));
  same(nextModelWindowOpenAt(schedule, at("2026-01-05", "11:00")), at("2026-01-06", "10:00"));
});

test("days get their own windows; unlisted days use the default", () => {
  const schedule = parseModelWindow("08:00-10:00;sat-sun=00:00-24:00");
  same(nextModelWindowOpenAt(schedule, at("2026-01-05", "10:00")), at("2026-01-06", "08:00")); // Monday -> Tuesday
  assert.equal(modelWindowOpenAt(schedule, at("2026-01-10", "12:00")), true); // Saturday, all day
  assert.equal(modelWindowOpenAt(schedule, at("2026-01-05", "09:00")), true); // Monday, default window
});

test("a window may cross midnight and belongs to the day it starts", () => {
  const schedule = parseModelWindow("23:00-02:00");
  assert.equal(modelWindowOpenAt(schedule, at("2026-01-06", "00:30")), true); // Monday's window
  assert.equal(modelWindowOpenAt(schedule, at("2026-01-06", "02:00")), false);
  same(nextModelWindowOpenAt(schedule, at("2026-01-06", "02:00")), at("2026-01-06", "23:00"));
});

test("holidays open a whole day", () => {
  const schedule = parseModelWindow("mon-fri=08:00-09:00", "2026-10-01");
  assert.equal(modelWindowOpenAt(schedule, at("2026-10-01", "12:00")), true); // Thursday holiday
  assert.equal(modelWindowOpenAt(schedule, at("2026-10-02", "12:00")), false); // Friday, window only 08-09
});

test("the open interval's start is used to give deferred work its full warning time", () => {
  const schedule = parseModelWindow("08:00-10:00");
  same(currentModelWindowOpenStartAt(schedule, at("2026-01-05", "09:30")), at("2026-01-05", "08:00"));
  same(currentModelWindowOpenStartAt(parseModelWindow(undefined), at("2026-01-05", "09:30")), new Date(0));
});

test("the longest closed run of the DeepSeek off-peak schedule is the 14:00-18:00 gap", () => {
  const schedule = parseModelWindow("mon-fri=00:00-09:00,12:00-14:00,18:00-24:00;sat-sun=00:00-24:00");
  assert.equal(maxClosedGapMinutesAt(schedule), 4 * 60);
});

test("malformed values fail instead of silently opening or closing", () => {
  assert.throws(() => parseModelWindow("8点-10点"), /not HH:mm/);
  assert.throws(() => parseModelWindow("foo=08:00-09:00"), /unknown day/);
  assert.throws(() => parseModelWindow("mon=25:00-26:00"), /out of range/);
  assert.throws(() => parseModelWindow("fri-mon=08:00-09:00"), /Monday\.\.Sunday/);
  assert.throws(() => parseModelWindow("mon-sun="), /every day is closed/);
  assert.throws(() => parseModelWindow("08:00-09:00", "2026-13-01"), /MODEL_CALL_HOLIDAYS/);
});

test("a closed window reports when it opens", () => {
  const previous = process.env.MODEL_CALL_WINDOW;
  process.env.MODEL_CALL_WINDOW = "10:00-11:00";
  try {
    assert.throws(
      () => assertModelWindowOpen(at("2026-01-05", "09:00")),
      (error: unknown) => error instanceof ModelWindowClosedError
        && error.opensAt.getTime() === at("2026-01-05", "10:00").getTime(),
    );
    assert.doesNotThrow(() => assertModelWindowOpen(at("2026-01-05", "10:30")));
  } finally {
    if (previous === undefined) delete process.env.MODEL_CALL_WINDOW;
    else process.env.MODEL_CALL_WINDOW = previous;
  }
});
