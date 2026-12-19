/** Send Store-local wall-clock values without converting through the device timezone. */
export function collectionExtensionLocalTime(date: string | undefined, time: string): string | undefined {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return undefined;
  const day = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) return undefined;
  return `${date}T${time}:00`;
}

export function collectionDateTimeParts(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/.exec(value.trim());
  if (!match || !collectionExtensionLocalTime(match[1], `${match[2]}:${match[3]}`)) return undefined;
  const hour24 = Number(match[2]);
  return {
    date: match[1],
    hour: String(hour24 % 12 || 12),
    minute: match[3],
    period: hour24 < 12 ? "AM" : "PM",
  };
}

/** Preserve the original valid quote value until the user edits it. */
export function validCollectionLocalTime(value: string): string | undefined {
  return collectionDateTimeParts(value) ? value.trim() : undefined;
}

export function collectionTimeFrom12Hour(date: string, hour: string, minute: string, period: string): string | undefined {
  if (!/^(?:[1-9]|1[0-2])$/.test(hour) || !/^[0-5]\d$/.test(minute) || !/^(AM|PM)$/.test(period)) return undefined;
  const hour24 = Number(hour) % 12 + (period === "PM" ? 12 : 0);
  return collectionExtensionLocalTime(date, `${String(hour24).padStart(2, "0")}:${minute}`);
}

/** Convert an API instant into the Store's wall time for display/editing only. */
export function storeLocalCollectionTime(
  value?: string | null,
  timezone?: string | null,
  roundUp = false,
): string | undefined {
  if (!value || !timezone) return undefined;
  let timestamp = value.trim().replace(" ", "T");
  if (/[+-]\d{2}$/.test(timestamp)) timestamp += ":00";
  else if (/[+-]\d{4}$/.test(timestamp)) timestamp = timestamp.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  else if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(timestamp)) timestamp += "Z";
  const instant = new Date(timestamp);
  if (!Number.isFinite(instant.getTime())) return undefined;
  if (roundUp) instant.setTime(Math.ceil(instant.getTime() / 60000) * 60000);
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(instant);
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    return collectionExtensionLocalTime(`${get("year")}-${get("month")}-${get("day")}`, `${get("hour")}:${get("minute")}`);
  } catch {
    return undefined;
  }
}

/** Customer quote/submit and pickup-change APIs require exactly 16 characters. */
export function customerCollectionLocalTime(value: string): string | undefined {
  if (!collectionDateTimeParts(value)) return undefined;
  return value.trim().slice(0, 16).replace("T", " ");
}

/** Compare Store wall-clock minutes, never the device's local calendar. */
export function futureCollectionTimeError(
  value: string,
  timezone?: string | null,
  now = Date.now(),
): string | undefined {
  const selected = customerCollectionLocalTime(value);
  if (!selected) return "Select a valid collection date and time.";
  const current = storeLocalCollectionTime(new Date(now).toISOString(), timezone);
  const currentMinute = current && customerCollectionLocalTime(current);
  if (!currentMinute) return "Store timezone is unavailable. Please try again.";
  if (selected <= currentMinute) return "Choose a pickup date and time in the future (Store time).";
  return undefined;
}

/** Keep a valid suggested time, otherwise start from the next Store-local minute. */
export function defaultFutureCollectionTime(
  value?: string | null,
  timezone?: string | null,
  now = Date.now(),
): string {
  const suggested = storeLocalCollectionTime(value, timezone, true);
  if (suggested && !futureCollectionTimeError(suggested, timezone, now)) return suggested;
  return storeLocalCollectionTime(
    new Date((Math.floor(now / 60000) + 1) * 60000).toISOString(), timezone,
  ) ?? "";
}

export type CollectionStartRange = { date: string; start: string; end: string };

function pickupClock(time: string) {
  const [hour, minute] = time.split(":");
  const hour24 = Number(hour);
  return `${hour24 % 12 || 12}:${minute} ${hour24 < 12 ? "AM" : "PM"}`;
}

export function collectionRangesForDate(ranges: CollectionStartRange[], date: string) {
  return ranges.filter((range) => range.date === date);
}

export function collectionRangeLabel(ranges: CollectionStartRange[]) {
  return ranges.map(({ start, end }) => start === end
    ? pickupClock(start) : `${pickupClock(start)} – ${pickupClock(end)}`).join(" or ");
}

export function collectionAvailabilityError(value: string, ranges?: CollectionStartRange[] | null): string | undefined {
  // An older server does not expose ranges; keep existing server-side validation.
  if (ranges == null) return undefined;
  const normalized = customerCollectionLocalTime(value);
  if (!normalized) return undefined;
  const date = normalized.slice(0, 10);
  const time = normalized.slice(11);
  const day = collectionRangesForDate(ranges, date);
  if (!day.length) return "No pickup times are available on this date. Choose another date.";
  if (!day.some((range) => time >= range.start && time <= range.end)) {
    return `Choose an available pickup time: ${collectionRangeLabel(day)}.`;
  }
  return undefined;
}

/** A recovered ASAP quote is availability context only, never an accepted scheduled quote. */
export async function loadCustomerCollectionQuote<T>(
  time: string | undefined,
  fetchQuote: (normalized: string | undefined) => Promise<T>,
  canRecover: (error: unknown) => boolean = () => true,
): Promise<
  | { kind: "quoted"; review: T; time: string | undefined }
  | { kind: "availability"; review: T; error: unknown }
> {
  try {
    const normalized = time === undefined ? undefined : customerCollectionLocalTime(time);
    if (time !== undefined && !normalized) throw new Error("Select a valid collection date and time.");
    return { kind: "quoted", review: await fetchQuote(normalized), time: normalized };
  } catch (error) {
    if (time === undefined || !canRecover(error)) throw error;
    try {
      return { kind: "availability", review: await fetchQuote(undefined), error };
    } catch {
      // Keep the original validation message if availability cannot be recovered.
      throw error;
    }
  }
}
