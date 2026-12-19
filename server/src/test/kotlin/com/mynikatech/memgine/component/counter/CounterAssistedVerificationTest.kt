package com.mynikatech.memgine.component.counter

import com.mynikatech.memgine.exception.BadRequestException
import com.mynikatech.memgine.security.PhoneNormalizer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class CounterAssistedVerificationTest {
    private val phones = PhoneNormalizer()

    @Test
    fun `formatted international phone is normalized without guessing a country`() {
        assertEquals("PHONE:+14165550123", counterAssistedEvidence("PHONE:+1 (416) 555-0123", phones))
        assertEquals("PHONE:+14165550123", counterAssistedEvidence("PHONE:+14165550123", phones))
    }

    @Test
    fun `phone fragments and unsupported values are rejected`() {
        for (input in listOf("PHONE:0123", "PHONE:4165550123", "PHONE:+14165550123 ext 1", "PHONE:+1 123", "PHONE:", "John Smith")) {
            assertFailsWith<BadRequestException> { counterAssistedEvidence(input, phones) }
        }
    }

    @Test
    fun `old membership credential remains unchanged and cannot become phone verification implicitly`() {
        assertEquals("MEM-2026-001234", counterAssistedEvidence(" MEM-2026-001234 ", phones))
        assertEquals("4165550123", counterAssistedEvidence("4165550123", phones))
        assertFailsWith<BadRequestException> { counterAssistedEvidence(null, phones) }
    }
}
