const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const path = join(__dirname, "../src/ui/domain/collection-extension.ts");
let ts;
try { ts = require("typescript"); } catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
}
const helper = ts ? {} : require(path);
if (ts) new Function("exports", ts.transpileModule(readFileSync(path, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText)(helper);

test("12-hour selection correctly handles midnight, noon and PM", () => {
  const date = "2026-12-17";
  assert.equal(helper.collectionTimeFrom12Hour(date, "12", "05", "AM"), date + "T00:05:00");
  assert.equal(helper.collectionTimeFrom12Hour(date, "12", "05", "PM"), date + "T12:05:00");
  assert.equal(helper.collectionTimeFrom12Hour(date, "7", "45", "PM"), date + "T19:45:00");
  assert.deepEqual(helper.collectionDateTimeParts(date + " 00:05:00"), { date, hour: "12", minute: "05", period: "AM" });
  assert.deepEqual(helper.collectionDateTimeParts(date + "T12:05"), { date, hour: "12", minute: "05", period: "PM" });
});

test("rejects partial or invalid dates, hours, minutes and timezone-suffixed wall times", () => {
  for (const value of ["", "2026-12-17", "2026-02-30T12:00", "2026-12-17T24:00", "2026-12-17T12:60", "2026-12-17T12:00Z"]) {
    assert.equal(helper.validCollectionLocalTime(value), undefined, value);
  }
  assert.equal(helper.collectionTimeFrom12Hour("2026-12-17", "0", "00", "AM"), undefined);
  assert.equal(helper.collectionTimeFrom12Hour("2026-12-17", "1", "60", "PM"), undefined);
  assert.equal(helper.validCollectionLocalTime("2026-12-17 14:30"), "2026-12-17 14:30");
});

test("initial values use Store timezone, including date rollovers and seasonal offsets", () => {
  assert.equal(helper.storeLocalCollectionTime("2026-12-17T03:30:00Z", "America/Toronto"), "2026-12-16T22:30:00");
  assert.equal(helper.storeLocalCollectionTime("2026-07-01 16:00:00+00", "America/Toronto"), "2026-07-01T12:00:00");
  assert.equal(helper.storeLocalCollectionTime("2026-12-17T05:00:00Z", "America/Toronto"), "2026-12-17T00:00:00");
  assert.equal(helper.storeLocalCollectionTime("2026-12-17T04:59:15Z", "America/Toronto", true), "2026-12-17T00:00:00");
  assert.equal(helper.storeLocalCollectionTime("2026-12-17T05:00:00Z", "Invalid/Zone"), undefined);
  assert.equal(helper.storeLocalCollectionTime("2026-12-17T05:00:00Z"), undefined);
});

test("DST wall times are sent unchanged so existing backend validation remains authoritative", () => {
  assert.equal(helper.collectionTimeFrom12Hour("2027-03-14", "2", "30", "AM"), "2027-03-14T02:30:00");
  assert.equal(helper.collectionTimeFrom12Hour("2027-11-07", "1", "30", "AM"), "2027-11-07T01:30:00");
});

test("customer API receives exactly YYYY-MM-DD HH:MM while counter retains ISO wall time", () => {
  const selection = helper.collectionTimeFrom12Hour("2026-12-17", "9", "43", "AM");
  assert.equal(selection, "2026-12-17T09:43:00");
  assert.equal(helper.validCollectionLocalTime(selection), "2026-12-17T09:43:00");
  assert.equal(helper.customerCollectionLocalTime(selection), "2026-12-17 09:43");
  assert.equal(helper.customerCollectionLocalTime(selection).length, 16);
  assert.equal(helper.customerCollectionLocalTime("2026-12-17 09:43"), "2026-12-17 09:43");
  assert.equal(helper.customerCollectionLocalTime("2026-12-17"), undefined);
});

test("past dates and same-day elapsed times are rejected in Store time", () => {
  const now = Date.parse("2026-12-17T14:43:35Z"); // Toronto: 09:43:35 AM
  const zone = "America/Toronto";
  for (const value of ["2026-12-15T09:43:00", "2026-12-17T09:42:00", "2026-12-17T09:43:00"]) {
    assert.match(helper.futureCollectionTimeError(value, zone, now), /future/);
  }
  assert.equal(helper.futureCollectionTimeError("2026-12-17T09:44:00", zone, now), undefined);
  assert.equal(helper.futureCollectionTimeError("2026-12-18T00:00:00", zone, now), undefined);
  assert.match(helper.futureCollectionTimeError("2026-12-18T00:00:00", undefined, now), /timezone/);
});

test("Toronto date rollover is independent of browser timezone and stale pickup defaults move forward", () => {
  const now = Date.parse("2026-12-17T04:59:35Z"); // Toronto: Dec 16, 23:59
  const zone = "America/Toronto";
  assert.equal(helper.storeLocalCollectionTime(new Date(now).toISOString(), zone).slice(0, 10), "2026-12-16");
  assert.equal(helper.futureCollectionTimeError("2026-12-17T00:00:00", zone, now), undefined);
  assert.equal(helper.defaultFutureCollectionTime("2026-12-16T14:00:00Z", zone, now), "2026-12-17T00:00:00");
  assert.equal(helper.defaultFutureCollectionTime("2026-12-17T15:00:00Z", zone, now), "2026-12-17T10:00:00");
});

test("shared picker bounds the calendar and all three surfaces use the appropriate API contract", () => {
  const read = (file) => readFileSync(join(__dirname, "../src/ui/domain", file), "utf8");
  assert.match(read("CollectionDateTimeInput.tsx"), /minimumDate=\{earliestDate\}/);
  const customer = read("CustomerFulfillmentFlow.tsx");
  assert.match(customer, /collectionLocalTime: normalized/);
  assert.match(customer, /const time = customerCollectionLocalTime\(proposed\)/);
  assert.match(customer, /futureCollectionTimeError\(collection, review\?\.timezone\)/);
  const counter = read("CounterOrdersDashboard.tsx");
  assert.match(counter, /const localTime = validCollectionLocalTime\(collection\)/);
  assert.match(counter, /futureCollectionTimeError\(collection, timezone\)/);
});

test("shows separate server-provided pickup ranges and rejects gaps, closed dates and late pickup", () => {
  const ranges = [
    { date: "2026-12-17", start: "09:50", end: "11:30" },
    { date: "2026-12-17", start: "13:00", end: "16:30" },
  ];
  assert.equal(helper.collectionRangeLabel(ranges), "9:50 AM – 11:30 AM or 1:00 PM – 4:30 PM");
  assert.equal(helper.collectionAvailabilityError("2026-12-17 16:30", ranges), undefined);
  assert.match(helper.collectionAvailabilityError("2026-12-17 23:50", ranges), /4:30 PM/);
  assert.match(helper.collectionAvailabilityError("2026-12-17 12:00", ranges), /11:30 AM/);
  assert.match(helper.collectionAvailabilityError("2026-12-18 12:00", ranges), /No pickup times/);
  assert.equal(helper.collectionAvailabilityError("2026-12-18 12:00", undefined), undefined);
});

test("expired scheduled quote recovers editable availability without accepting ASAP", async () => {
  const calls = [];
  const expired = new Error("Available pickup times: 11:07 AM – 8:30 PM.");
  const review = { collectionAvailability: [{ date: "2026-12-17", start: "11:07", end: "20:30" }] };
  const result = await helper.loadCustomerCollectionQuote("2026-12-17T09:50:00", async (time) => {
    calls.push(time);
    if (time !== undefined) throw expired;
    return review;
  });
  assert.deepEqual(calls, ["2026-12-17 09:50", undefined]);
  assert.equal(result.kind, "availability");
  assert.equal(result.error, expired);
  assert.equal(result.review, review);
  assert.equal("time" in result, false);
});

test("valid scheduled and explicit ASAP requests remain normal quotes", async () => {
  const calls = [];
  const fetchQuote = async (time) => { calls.push(time); return {}; };
  assert.equal((await helper.loadCustomerCollectionQuote("2026-12-17 13:00", fetchQuote)).kind, "quoted");
  assert.equal((await helper.loadCustomerCollectionQuote(undefined, fetchQuote)).kind, "quoted");
  assert.deepEqual(calls, ["2026-12-17 13:00", undefined]);
});

test("unrecoverable failures preserve the original error and ASAP failures are not retried", async () => {
  const original = new Error("original");
  let calls = 0;
  const failed = async () => { calls++; throw original; };
  await assert.rejects(helper.loadCustomerCollectionQuote("2026-12-17 13:00", failed, () => false), original);
  assert.equal(calls, 1);
  await assert.rejects(helper.loadCustomerCollectionQuote(undefined, failed), original);
  assert.equal(calls, 2);
  await assert.rejects(helper.loadCustomerCollectionQuote("2026-12-17 13:00", failed), original);
  assert.equal(calls, 4);
});
