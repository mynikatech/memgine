import { useEffect, useState } from "react";
import { View } from "react-native";
import { DateInput, ReferenceSelect, Text } from "@/src/ui";
import { collectionDateTimeParts, collectionTimeFrom12Hour, futureCollectionTimeError, storeLocalCollectionTime, collectionRangesForDate, collectionRangeLabel, collectionAvailabilityError, type CollectionStartRange } from "./collection-extension";

const hours = Array.from({ length: 12 }, (_, index) => {
  const id = String(index + 1);
  return { id, name: id };
});
const minutes = Array.from({ length: 60 }, (_, index) => {
  const id = String(index).padStart(2, "0");
  return { id, name: id };
});
const periods = ["AM", "PM"].map((id) => ({ id, name: id }));

/** Refresh the picker and its parent validation while editing. */
export function useCollectionClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000 * 15);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export function CollectionDateTimeInput({
  label,
  value,
  timezone,
  disabled,
  now,
  availability,
  onChange,
}: {
  label: string;
  value: string;
  timezone?: string | null;
  disabled?: boolean;
  now: number;
  availability?: CollectionStartRange[] | null;
  onChange: (value: string) => void;
}) {
  const parts = collectionDateTimeParts(value);
  const date = parts?.date ?? (/^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined);
  const minimumDate = storeLocalCollectionTime(new Date(now).toISOString(), timezone)?.slice(0, 10);
  const dayRanges = availability && date ? collectionRangesForDate(availability, date) : undefined;
  const availableDates = availability?.map((range) => range.date).sort();
  const firstAvailableDate = availableDates?.[0];
  const maximumDate = availableDates?.[availableDates.length - 1];
  const earliestDate = firstAvailableDate && minimumDate && firstAvailableDate > minimumDate
    ? firstAvailableDate : minimumDate;
  const timeError = parts ? futureCollectionTimeError(value, timezone, now) : undefined;
  const rangeError = parts ? collectionAvailabilityError(value, availability) : undefined;
  // Closed-date guidance is already provided beside the date input.
  const validation = timeError ?? (dayRanges?.length ? rangeError : undefined);
  const hour = parts?.hour ?? "";
  const minute = parts?.minute ?? "00";
  const period = parts?.period ?? "AM";
  const updateTime = (nextHour: string, nextMinute: string, nextPeriod: string) => {
    if (!date) return;
    const next = collectionTimeFrom12Hour(date, nextHour, nextMinute, nextPeriod);
    if (next) onChange(next);
  };
  return (
    <View style={{ gap: 8 }}>
      <Text variant="bodyStrong">{label}</Text>
      <Text variant="caption" color="textMuted">
        Store timezone: {timezone ?? "Store local time"}
      </Text>
      <DateInput
        label="Date"
        value={date}
        minimumDate={earliestDate}
        maximumDate={maximumDate}
        disabled={disabled || !earliestDate || (availability != null && !availability.length)}
        onChange={(next) => onChange(next
          ? collectionTimeFrom12Hour(next, hour, minute, period) ?? next
          : "")}
      />
      {availability != null ? (
        <Text variant="bodySmall" color={dayRanges?.length ? "textMuted" : "danger"}>
          {dayRanges?.length
            ? `Available pickup start times: ${collectionRangeLabel(dayRanges)}`
            : !availability.length
              ? "No scheduled pickup times are currently available."
              : date
                ? "No pickup times are available on this date. Choose another date."
                : "Select a date to see available pickup times."}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        <View style={{ flex: 1, minWidth: 80 }}>
          <ReferenceSelect label="Hour" value={hour} items={hours}
            placeholder="Hour" disabled={disabled || !date}
            onChange={(id) => updateTime(id, minute, period)} />
        </View>
        <View style={{ flex: 1, minWidth: 80 }}>
          <ReferenceSelect label="Minute" value={hour ? minute : ""} items={minutes}
            placeholder="Minute" disabled={disabled || !hour}
            onChange={(id) => updateTime(hour, id, period)} />
        </View>
        <View style={{ flex: 1, minWidth: 80 }}>
          <ReferenceSelect label="AM / PM" value={hour ? period : ""} items={periods}
            placeholder="AM / PM" disabled={disabled || !hour}
            onChange={(id) => updateTime(hour, minute, id)} />
        </View>
      </View>
      {validation ? <Text variant="bodySmall" color="danger">{validation}</Text> : null}
    </View>
  );
}
