package com.mynikatech.memgine.component.fulfillmentconfig

import kotlinx.serialization.Serializable
import java.time.*
import java.time.format.DateTimeFormatter

/** Inclusive range of eligible pickup start minutes, not the pickup window end. */
@Serializable
data class CollectionStartRange(val date: String, val start: String, val end: String)

internal data class CollectionHoursWindow(val start: Int, val end: Int)

/**
 * Builds compact ranges from the existing scheduling policy. Ordinary days use interval
 * intersection; only timezone-transition days require minute-by-minute evaluation.
 */
internal object CollectionAvailability {
    private val clock = DateTimeFormatter.ofPattern("HH:mm")
    private val displayClock = DateTimeFormatter.ofPattern("h:mm a", java.util.Locale.ENGLISH)
    private fun ceilMinute(value: Instant): Instant {
        val floor = value.truncatedTo(java.time.temporal.ChronoUnit.MINUTES)
        return if (value == floor) floor else floor.plusSeconds(60)
    }

    fun ranges(
        earliest: Instant,
        latest: Instant,
        zone: ZoneId,
        windowMinutes: Long,
        hours: Map<DayOfWeek, List<CollectionHoursWindow>>?,
        dateOnly: LocalDate? = null,
        isWithinHours: (Instant) -> Boolean
    ): List<CollectionStartRange> {
        val first = ceilMinute(earliest)
        val last = latest.truncatedTo(java.time.temporal.ChronoUnit.MINUTES)
        if (first > last) return emptyList()
        val firstDay = first.atZone(zone).toLocalDate()
        val lastDay = last.atZone(zone).toLocalDate()
        if (dateOnly != null && (dateOnly < firstDay || dateOnly > lastDay)) return emptyList()
        var date = dateOnly ?: firstDay
        val endDate = dateOnly ?: lastDay
        val result = mutableListOf<CollectionStartRange>()
        while (date <= endDate) {
            val dayStart = date.atStartOfDay(zone).toInstant()
            val dayEnd = date.plusDays(1).atStartOfDay(zone).toInstant()
            val transition = zone.rules.nextTransition(dayStart.minusNanos(1))
            val specialDay = Duration.between(dayStart, dayEnd).seconds != 86400L ||
                (transition != null && transition.instant < dayEnd)
            val ranges = mutableListOf<IntRange>()
            if (specialDay) {
                var start = -1
                for (minute in 0..1440) {
                    val local = date.atStartOfDay().plusMinutes(minute.toLong())
                    val offset = if (minute < 1440) zone.rules.getValidOffsets(local).singleOrNull() else null
                    val instant = offset?.let { local.toInstant(it) }
                    val valid = instant != null && instant >= first && instant <= last && isWithinHours(instant)
                    if (valid && start < 0) start = minute
                    if (!valid && start >= 0) {
                        ranges.add(start..(minute - 1))
                        start = -1
                    }
                }
            } else {
                val low = if (date == firstDay) first.atZone(zone).toLocalTime().let { it.hour * 60 + it.minute } else 0
                val high = if (date == lastDay) last.atZone(zone).toLocalTime().let { it.hour * 60 + it.minute } else 1439
                if (hours == null) {
                    if (low <= high) ranges.add(low..high)
                } else {
                    for (window in hours[date.dayOfWeek].orEmpty()) {
                        val start = maxOf(low, window.start)
                        val end = minOf(high.toLong(), window.end.toLong() - 1,
                            window.end.toLong() - windowMinutes, 1439L - windowMinutes).toInt()
                        if (start <= end) ranges.add(start..end)
                    }
                }
            }
            // Overlapping or adjacent windows form one continuous selectable range.
            val merged = mutableListOf<IntRange>()
            for (range in ranges.sortedBy { it.first }) {
                val previous = merged.lastOrNull()
                if (previous != null && range.first <= previous.last + 1) {
                    merged[merged.lastIndex] = previous.first..maxOf(previous.last, range.last)
                } else merged.add(range)
            }
            for (range in merged) result.add(CollectionStartRange(
                date.toString(), LocalTime.ofSecondOfDay(range.first * 60L).format(clock),
                LocalTime.ofSecondOfDay(range.last * 60L).format(clock)
            ))
            date = date.plusDays(1)
        }
        return result
    }

    fun validationMessage(date: LocalDate, ranges: List<CollectionStartRange>, zone: ZoneId): String {
        val label = date.format(DateTimeFormatter.ofPattern("MMM d, uuuu", java.util.Locale.ENGLISH))
        if (ranges.isEmpty()) return "No pickup times are available on $label ($zone). Choose another date."
        val times = ranges.joinToString(" or ") {
            val start = LocalTime.parse(it.start).format(displayClock)
            val end = LocalTime.parse(it.end).format(displayClock)
            if (start == end) start else "$start – $end"
        }
        return "Available pickup times on $label ($zone): $times."
    }
}
