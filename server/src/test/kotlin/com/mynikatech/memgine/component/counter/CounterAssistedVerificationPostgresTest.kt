package com.mynikatech.memgine.component.counter

import java.sql.DriverManager
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Assume.assumeTrue

/** Opt-in, rollback-only test using the existing disposable 309C pickup fixture.
 * Set MEMGINE_348_POSTGRES_TEST=1 only after applying migrations to memgine_309c_test.
 * The fixture must be an uncollected order with an active customer and membership.
 * This test never initiates payment or completes collection.
 */
class CounterAssistedVerificationPostgresTest {
    @Test
    fun `exact phone or linked membership authorizes only the selected order`() {
        assumeTrue(System.getenv("MEMGINE_348_POSTGRES_TEST") == "1")
        fun env(key: String) = requireNotNull(System.getenv("MEMGINE_309C_TEST_$key"))
        val url = env("JDBC_URL").also {
            require(Regex("""jdbc:postgresql://127\.0\.0\.1:[0-9]+/memgine_309c_test""").matches(it))
        }
        val schema = env("SCHEMA").also { require(Regex("[a-z][a-z0-9_]{0,62}").matches(it)) }
        val org = env("ORG")
        val store = env("STORE")
        val staff = env("STAFF")
        val actor = env("ACTOR")
        val order = env("ORDER")
        DriverManager.getConnection(url, env("USER"), env("PASSWORD")).use { db ->
            db.createStatement().use { stmt ->
                stmt.executeQuery("SELECT current_database()").use {
                    check(it.next() && it.getString(1) == "memgine_309c_test")
                }
            }
            db.autoCommit = false
            try {
                val fixture = db.prepareStatement("""
                    SELECT f.version_no, u.primary_phone, s.subscription_number
                    FROM $schema.fulfillments f
                    JOIN $schema."user" u ON u.user_id=f.customer_user_id
                    JOIN $schema.redemption_transaction r ON r.redemption_transaction_id=f.redemption_transaction_id
                    JOIN $schema.subscriptions s ON s.subscription_id=r.subscription_id
                    WHERE f.fulfillment_id=? AND f.organization_id=? AND f.store_id=?
                    AND f.fulfilled_at IS NULL AND f.cancelled_at IS NULL
                """.trimIndent()).use { stmt ->
                    listOf(order, org, store).forEachIndexed { i, v -> stmt.setString(i + 1, v) }
                    stmt.executeQuery().use {
                        check(it.next()) { "Prepare an eligible uncollected order" }
                        Triple(it.getInt(1), requireNotNull(it.getString(2)), requireNotNull(it.getString(3)))
                    }
                }
                val (version, phone, membership) = fixture
                assertTrue(Regex("[+][1-9][0-9]{7,14}").matches(phone))
                fun authorize(credential: String, storeId: String = store): String = db.prepareStatement(
                    "SELECT $schema.update_counter_order_lifecycle(?,?,?,?,?,?,?,?)"
                ).use { stmt ->
                    listOf(org, storeId, staff, actor, order, version, "AUTHORIZE_PICKUP_ASSISTED", credential)
                        .forEachIndexed { i, v -> stmt.setObject(i + 1, v) }
                    stmt.executeQuery().use { check(it.next()); it.getString(1) }
                }
                fun orderVersion(): Int = db.prepareStatement(
                    "SELECT version_no FROM $schema.fulfillments WHERE fulfillment_id=?"
                ).use { stmt ->
                    stmt.setString(1, order)
                    stmt.executeQuery().use { check(it.next()); it.getInt(1) }
                }
                val wrongPhone = phone.dropLast(1) + (if (phone.last() == '0') "1" else "0")
                assertEquals("INVALID_CREDENTIAL", authorize("PHONE:$wrongPhone"))
                assertEquals("INVALID_CREDENTIAL", authorize("PHONE:" + phone.takeLast(4)))
                assertEquals("FORBIDDEN", authorize("PHONE:$phone", "invalid-counter-store"))
                assertEquals(version, orderVersion())

                val before = db.setSavepoint()
                assertEquals("COLLECTION_AUTHORIZED", authorize("PHONE:$phone"))
                assertEquals(version + 1, orderVersion())
                db.rollback(before)
                assertEquals(version, orderVersion())

                assertEquals("COLLECTION_AUTHORIZED", authorize(membership))
                assertEquals(version + 1, orderVersion())
            } finally {
                db.rollback()
            }
        }
    }
}
