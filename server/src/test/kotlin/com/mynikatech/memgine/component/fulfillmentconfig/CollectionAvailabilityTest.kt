package com.mynikatech.memgine.component.fulfillmentconfig

import java.time.*
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class CollectionAvailabilityTest {
    private val zone = ZoneId.of("America/Toronto")
    private fun time(value: String) = Instant.parse(value)

    @Test
    fun splitWindowsRespectLeadHorizonAndFullPickupWindow() {
        val result = CollectionAvailability.ranges(
            time("2026-12-17T14:49:35Z"), time("2026-12-17T21:45:40Z"), zone, 30,
            mapOf(DayOfWeek.THURSDAY to listOf(CollectionHoursWindow(540, 720), CollectionHoursWindow(780, 1020)))
        ) { error("Ordinary dates should use interval intersection") }
        assertEquals(listOf(
            CollectionStartRange("2026-12-17", "09:50", "11:30"),
            CollectionStartRange("2026-12-17", "13:00", "16:30")
        ), result)
        assertTrue(CollectionAvailability.validationMessage(LocalDate.parse("2026-12-17"), result, zone).contains("4:30 PM"))
    }

    @Test
    fun closedDaysAndHorizonAreRespected() {
        val result = CollectionAvailability.ranges(
            time("2026-12-17T14:50:00Z"), time("2026-12-18T15:05:35Z"), zone, 30,
            mapOf(DayOfWeek.FRIDAY to listOf(CollectionHoursWindow(540, 1020)))
        ) { true }
        assertEquals(listOf(CollectionStartRange("2026-12-18", "09:00", "10:05")), result)
        assertEquals(emptyList(), CollectionAvailability.ranges(
            time("2026-12-17T14:50:00Z"), time("2026-12-18T15:05:35Z"), zone, 30,
            emptyMap(), LocalDate.parse("2026-12-17")
        ) { true })
    }

    @Test
    fun unrestrictedHoursAllowMidnightAndRespectMinuteRounding() {
        assertEquals(listOf(
            CollectionStartRange("2026-12-16", "23:59", "23:59"),
            CollectionStartRange("2026-12-17", "00:00", "00:02")
        ), CollectionAvailability.ranges(
            time("2026-12-17T04:58:01Z"), time("2026-12-17T05:02:59Z"), zone, 30, null
        ) { true })
    }

    @Test
    fun excludesNonexistentAndAmbiguousDaylightSavingMinutes() {
        assertEquals(listOf(
            CollectionStartRange("2027-03-14", "00:00", "01:59"),
            CollectionStartRange("2027-03-14", "03:00", "04:00")
        ), CollectionAvailability.ranges(
            time("2027-03-14T05:00:00Z"), time("2027-03-14T08:00:00Z"), zone, 30, null
        ) { true })
        assertEquals(listOf(
            CollectionStartRange("2027-11-07", "00:00", "00:59"),
            CollectionStartRange("2027-11-07", "02:00", "03:00")
        ), CollectionAvailability.ranges(
            time("2027-11-07T04:00:00Z"), time("2027-11-07T08:00:00Z"), zone, 30, null
        ) { true })
    }

    @Test
    fun zeroLengthWindowStillCannotStartAtClosingTime() {
        assertEquals(listOf(CollectionStartRange("2026-12-17", "09:00", "09:59")),
            CollectionAvailability.ranges(
                time("2026-12-17T14:00:00Z"), time("2026-12-17T16:00:00Z"), zone, 0,
                mapOf(DayOfWeek.THURSDAY to listOf(CollectionHoursWindow(540, 600)))
            ) { true })
    }
}
