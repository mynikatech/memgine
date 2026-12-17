package com.mynikatech.memgine.component.redemption

import org.junit.Assume.assumeTrue
import java.sql.Connection
import java.sql.DriverManager
import java.sql.SQLException
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * W346 tests against the actual migrated PostgreSQL functions, not Kotlin copies.
 * Use ONLY the disposable memgine_membership_it database. All fixture writes and
 * temporary published releases are rolled back, including on assertion failure.
 * The date/zone tests require no business fixtures. The ledger and reservation
 * tests use explicitly configured seed IDs in that isolated database.
 */
class CalendarRedemptionUsagePostgresTest {
    private val toronto = "America/Toronto"

    @Test
    fun `daily boundaries reset at local midnight not at previous redemption time`() = withDb { db ->
        expectWindow(db, "2026-12-08T20:30:00Z", "DAILY", "2026-12-08T05:00:00Z", "2026-12-09T05:00:00Z")
        expectWindow(db, "2026-12-09T04:59:59Z", "DAILY", "2026-12-08T05:00:00Z", "2026-12-09T05:00:00Z")
        expectWindow(db, "2026-12-09T05:00:00Z", "DAILY", "2026-12-09T05:00:00Z", "2026-12-10T05:00:00Z")
        expectWindow(db, "2026-12-09T12:12:00Z", "DAILY", "2026-12-09T05:00:00Z", "2026-12-10T05:00:00Z")
    }

    @Test
    fun `weekly period is Monday through Sunday`() = withDb { db ->
        expectWindow(db, "2026-12-13T23:00:00Z", "WEEKLY", "2026-12-07T05:00:00Z", "2026-12-14T05:00:00Z")
        expectWindow(db, "2026-12-14T05:00:00Z", "WEEKLY", "2026-12-14T05:00:00Z", "2026-12-21T05:00:00Z")
    }

    @Test
    fun `month and year boundaries include leap days`() = withDb { db ->
        expectWindow(db, "2028-02-29T16:00:00Z", "MONTHLY", "2028-02-01T05:00:00Z", "2028-03-01T05:00:00Z")
        expectWindow(db, "2027-01-01T04:59:59Z", "YEARLY", "2026-01-01T05:00:00Z", "2027-01-01T05:00:00Z")
        expectWindow(db, "2027-01-01T05:00:00Z", "YEARLY", "2027-01-01T05:00:00Z", "2028-01-01T05:00:00Z")
    }

    @Test
    fun `Toronto spring and fall DST use 23 and 25 hour calendar days`() = withDb { db ->
        expectWindow(db, "2026-03-08T16:00:00Z", "DAILY", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z")
        expectWindow(db, "2026-11-01T16:00:00Z", "DAILY", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z")
        // Both instances of the repeated 01:30 local time belong to the same day.
        expectWindow(db, "2026-11-01T05:30:00Z", "DAILY", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z")
        expectWindow(db, "2026-11-01T06:30:00Z", "DAILY", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z")
    }

    @Test
    fun `explicit zone is independent of JDBC session timezone`() = withDb { db ->
        val expectedStart = "2026-12-09T05:00:00Z"
        val expectedEnd = "2026-12-10T05:00:00Z"
        expectWindow(db, "2026-12-09T12:12:00Z", "DAILY", expectedStart, expectedEnd)
        db.createStatement().use { it.execute("SET LOCAL TIME ZONE 'Asia/Kolkata'") }
        expectWindow(db, "2026-12-09T12:12:00Z", "DAILY", expectedStart, expectedEnd)
        expectWindow(db, "2026-12-09T12:12:00Z", "DAILY", "2026-12-08T18:30:00Z", "2026-12-09T18:30:00Z", zone = "Asia/Kolkata")
    }

    @Test
    fun `multi interval buckets align to subscription calendar anchor`() = withDb { db ->
        expectWindow(db, "2026-12-10T16:00:00Z", "DAILY", "2026-12-09T05:00:00Z", "2026-12-11T05:00:00Z", 2, "2026-12-01")
        expectWindow(db, "2026-12-16T16:00:00Z", "WEEKLY", "2026-12-14T05:00:00Z", "2026-12-28T05:00:00Z", 2, "2026-12-02")
        expectWindow(db, "2026-12-09T16:00:00Z", "MONTHLY", "2026-11-01T04:00:00Z", "2027-02-01T05:00:00Z", 3, "2026-08-23")
        expectWindow(db, "2026-12-09T16:00:00Z", "YEARLY", "2025-01-01T05:00:00Z", "2027-01-01T05:00:00Z", 2, "2025-06-15")
    }

    @Test
    fun `one time window is the whole inclusive subscription date range`() = withDb { db ->
        expectWindow(db, "2026-12-20T16:00:00Z", "ONE_TIME", "2026-12-09T05:00:00Z", "2027-01-10T05:00:00Z",
            anchor = "2026-12-09", end = "2027-01-09")
    }

    @Test
    fun `invalid frequency interval or timezone is rejected`() = withDb { db ->
        for ((frequency, interval, zone) in listOf(Triple("DAILY", 0, toronto), Triple("HOURLY", 1, toronto), Triple("DAILY", 1, "Invalid/Timezone"))) {
            val sp = db.setSavepoint()
            try {
                val error = assertFailsWith<SQLException> {
                    window(db, "2026-12-09T12:12:00Z", frequency, interval, "2026-12-01", "2027-01-01", zone)
                }
                assertEquals("22023", error.sqlState)
            } finally {
                db.rollback(sp)
                db.releaseSavepoint(sp)
            }
        }
    }

    @Test
    fun `yesterday successful benefit and offer do not consume todays entitlement`() = withFixture { f ->
        val yesterday = f.today.minusDays(1)
        f.publish()
        f.recordBenefit(f.at(yesterday, 15, 30))
        f.recordOffer(f.at(yesterday, 15, 30))
        f.assertBothAvailable(f.at(f.today, 7, 12))
        f.recordBenefit(f.at(f.today, 7, 12))
        f.recordOffer(f.at(f.today, 7, 12))
        f.assertBothLimitReached(f.at(f.today, 15, 30))
        f.assertBothAvailable(f.at(f.today.plusDays(1), 0, 0))
    }

    @Test
    fun `successful use exactly at next midnight belongs to next period`() = withFixture { f ->
        f.publish()
        val midnight = f.at(f.today.plusDays(1), 0, 0)
        f.recordBenefit(midnight)
        f.recordOffer(midnight)
        f.assertBothAvailable(midnight.minusSeconds(1))
        f.assertBothLimitReached(midnight)
    }

    @Test
    fun `availability hours are still enforced after daily limit resets`() = withFixture { f ->
        f.publish(windowStart = "07:00:00")
        f.recordBenefit(f.at(f.today.minusDays(1), 15, 30))
        f.recordOffer(f.at(f.today.minusDays(1), 15, 30))
        assertEquals("Benefit usage rule is outside its valid period", f.benefitRejection(f.at(f.today, 6, 59)))
        assertEquals("Offer usage rule is outside its valid period", f.offerRejection(f.at(f.today, 6, 59)))
        f.assertBothAvailable(f.at(f.today, 7, 0))
    }

    @Test
    fun `future holds count only in the scheduled calendar period`() = withFixture { f ->
        f.publish()
        val tomorrow = f.today.plusDays(1)
        val nextDay = tomorrow.plusDays(1)
        // Midnight is the first instant of tomorrow, never a hold for today.
        f.reserve("BENEFIT", f.at(tomorrow, 0, 0))
        f.reserve("OFFER", f.at(tomorrow, 0, 0))
        f.assertBothAvailable(f.at(f.today, 12, 0))
        assertEquals("Reserved entitlement usage limit has been reached", f.benefitRejection(f.at(tomorrow, 8, 0)))
        assertEquals("Reserved entitlement usage limit has been reached", f.offerRejection(f.at(tomorrow, 8, 0)))
        f.assertBothAvailable(f.at(nextDay, 8, 0))
    }

    @Test
    fun `completed quantities and outstanding holds share the same limit`() = withFixture { f ->
        f.publish(limit = 2)
        val tomorrow = f.today.plusDays(1)
        f.reserve("BENEFIT", f.at(tomorrow, 15, 0))
        f.reserve("OFFER", f.at(tomorrow, 15, 0))
        f.assertBothAvailable(f.at(tomorrow, 8, 0))
        f.recordBenefit(f.at(tomorrow, 7, 0))
        f.recordOffer(f.at(tomorrow, 7, 0))
        assertEquals("Reserved entitlement usage limit has been reached", f.benefitRejection(f.at(tomorrow, 8, 0)))
        assertEquals("Reserved entitlement usage limit has been reached", f.offerRejection(f.at(tomorrow, 8, 0)))
    }

    @Test
    fun `overdue outstanding holds retain existing blocking policy and released holds do not block`() = withFixture { f ->
        f.publish()
        val benefit = f.reserve("BENEFIT", f.at(f.today.minusDays(1), 15, 0))
        val offer = f.reserve("OFFER", f.at(f.today.minusDays(1), 15, 0))
        val now = Instant.parse(checkNotNull(f.scalar("SELECT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')")))
        assertEquals("Reserved entitlement usage limit has been reached", f.benefitRejection(now))
        assertEquals("Reserved entitlement usage limit has been reached", f.offerRejection(now))
        f.release(benefit)
        f.release(offer)
        f.assertBothAvailable(now)
    }

    @Test
    fun `one time usage never resets on the following day`() = withFixture { f ->
        f.publish(frequency = "ONE_TIME")
        f.recordBenefit(f.at(f.today.minusDays(1), 15, 30))
        f.recordOffer(f.at(f.today.minusDays(1), 15, 30))
        f.assertBothLimitReached(f.at(f.today, 7, 12))
    }

    private fun expectWindow(db: Connection, at: String, frequency: String, start: String, endAt: String,
                             interval: Int = 1, anchor: String? = null, end: String? = null, zone: String = toronto) {
        assertEquals(Instant.parse(start) to Instant.parse(endAt), window(db, at, frequency, interval, anchor, end, zone))
    }

    private fun window(db: Connection, at: String, frequency: String, interval: Int, anchor: String?, end: String?, zone: String): Pair<Instant, Instant> =
        db.prepareStatement("SELECT window_start, window_end FROM get_calendar_usage_window(?::timestamptz,?::text,?::text,?::integer,?::date,?::date)").use { st ->
            st.setString(1, at); st.setString(2, zone); st.setString(3, frequency); st.setInt(4, interval)
            st.setString(5, anchor); st.setString(6, end)
            st.executeQuery().use { rs ->
                assertTrue(rs.next())
                val result = rs.getObject(1, OffsetDateTime::class.java).toInstant() to rs.getObject(2, OffsetDateTime::class.java).toInstant()
                assertFalse(rs.next())
                result
            }
        }

    private fun withFixture(block: (Fixture) -> Unit) = withDb { db ->
        assumeTrue("Set MEMGINE_W346_FIXTURE_IT=true for ledger/reservation tests", System.getenv("MEMGINE_W346_FIXTURE_IT") == "true")
        block(Fixture(db, required("MEMGINE_W346_IT_ORG_ID"), required("MEMGINE_W346_IT_ACTOR_ID"),
            required("MEMGINE_W346_IT_CUSTOMER_ID"), required("MEMGINE_W346_IT_PLAN_ID"),
            required("MEMGINE_W346_IT_BENEFIT_ID"), required("MEMGINE_W346_IT_OFFER_ID"), required("MEMGINE_W346_IT_STORE_ID")))
    }

    private fun withDb(block: (Connection) -> Unit) {
        assumeTrue("Set MEMGINE_W346_IT=true for isolated PostgreSQL tests", System.getenv("MEMGINE_W346_IT") == "true")
        val url = required("MEMGINE_W342_IT_JDBC_URL")
        require(url.startsWith("jdbc:postgresql://") && url.substringBefore('?').endsWith("/memgine_membership_it"))
        val schema = required("MEMGINE_W342_IT_SCHEMA")
        require(schema.matches(Regex("[A-Za-z_][A-Za-z0-9_]*")))
        DriverManager.getConnection(url, required("MEMGINE_W342_IT_DB_USER"), required("MEMGINE_W342_IT_DB_PASSWORD")).use { db ->
            db.createStatement().use { st ->
                st.executeQuery("SELECT current_database()").use { rs ->
                    check(rs.next() && rs.getString(1) == "memgine_membership_it")
                }
            }
            db.autoCommit = false
            try {
                db.createStatement().use { st ->
                    st.execute("SET LOCAL search_path TO \"$schema\", pg_catalog")
                    st.execute("SET LOCAL TIME ZONE 'UTC'")
                }
                block(db)
            } finally {
                db.rollback()
            }
        }
    }

    private fun required(name: String): String = System.getenv(name)?.takeIf { it.isNotBlank() } ?: error("$name is required")

    private class Fixture(val db: Connection, val org: String, val actor: String, val customer: String,
                          val plan: String, val benefit: String, val offer: String, val store: String) {
        val today: LocalDate = LocalDate.parse(checkNotNull(scalar("SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Toronto')::date")))
        val subscription = id("SUB")
        val product = checkNotNull(scalar("""
            SELECT mp.membership_product_id FROM membership_products mp JOIN subscription_plans sp USING(membership_product_id)
            WHERE mp.organization_id=? AND sp.subscription_plan_id=? AND NOT mp.is_deleted AND NOT sp.is_deleted
        """, org, plan)) { "Seed a valid plan in the disposable organization" }
        private val customerRelationship = checkNotNull(scalar("""
            SELECT ou.organization_user_id FROM organization_user ou
            JOIN organization_user_types ot ON ot.organization_user_type_id=ou.organization_user_type_id
            WHERE ou.organization_id=? AND ou.user_id=? AND NOT ou.is_deleted AND ot.organization_user_type_code='CUSTOMER'
              AND customer_has_active_relationship(ou.organization_id,ou.user_id)
            ORDER BY ou.organization_user_id LIMIT 1
        """, org, customer)) { "Seed an active customer relationship in the disposable organization" }

        init {
            assertEquals("true", scalar("SELECT can_administer_organization(?,?)", org, actor))
            assertEquals("true", scalar("SELECT EXISTS(SELECT 1 FROM benefits WHERE organization_id=? AND benefit_id=? AND NOT is_deleted)", org, benefit))
            assertEquals("true", scalar("SELECT EXISTS(SELECT 1 FROM offer WHERE organization_id=? AND offer_id=? AND NOT is_deleted)", org, offer))
            assertEquals(1, execute("""
                INSERT INTO subscriptions(subscription_id,subscription_number,subscription_plan_id,organization_user_id,
                    subscription_date,start_date,end_date,subscription_status_id,total_amount,created_by,updated_by)
                VALUES(?,?,?,?,?::date,?::date,?::date,?,0,?,?)
            """, subscription, subscription, plan, customerRelationship, today.minusDays(30).toString(), today.minusDays(30).toString(),
                today.plusDays(90).toString(), status("SUBSCRIPTION", "ACTIVE"), actor, actor))
        }

        fun at(day: LocalDate, hour: Int, minute: Int): Instant = day.atTime(LocalTime.of(hour, minute)).atZone(ZoneId.of("America/Toronto")).toInstant()

        fun publish(frequency: String = "DAILY", limit: Int = 1, windowStart: String? = null) {
            // Create a new immutable release through the actual publication function.
            // Only the isolated fixture subscription and synthetic history are tested.
            checkNotNull(scalar("""
                SELECT id FROM publish_customer_experience_release(?,jsonb_build_object(
                    'organization',jsonb_build_object('id',?::text),
                    'membershipProducts',jsonb_build_array(jsonb_build_object('id',?::text,'benefitIds',jsonb_build_array(?::text),
                        'plans',jsonb_build_array(jsonb_build_object('id',?::text)))),
                    'benefits',jsonb_build_array(jsonb_build_object('id',?::text,'storeAvailability',jsonb_build_object('mode','ALL_STORES'))),
                    'offers',jsonb_build_array(jsonb_build_object('id',?::text,'membershipProductId',?::text,'storeAvailability',jsonb_build_object('mode','ALL_STORES'))),
                    'benefitUsageRules',jsonb_build_array(jsonb_build_object('benefitId',?::text,'frequencyType',?::text,'frequencyInterval',1,
                        'usageLimit',?::integer,'timeZone','America/Toronto','windowStartTime',?::text,'applicableDays','[]'::jsonb)),
                    'offerUsageRules',jsonb_build_array(jsonb_build_object('offerId',?::text,'frequencyType',?::text,'frequencyInterval',1,
                        'usageLimit',?::integer,'timeZone','America/Toronto','windowStartTime',?::text,'applicableDays','[]'::jsonb))),?)
            """, org, org, product, benefit, plan, benefit, offer, product, benefit, frequency, limit, windowStart,
                offer, frequency, limit, windowStart, actor))
        }

        fun recordBenefit(instant: Instant) {
            val key = id("RDM")
            assertEquals(1, execute("""
                INSERT INTO redemptions(redemption_id,redemption_number,subscription_id,benefit_id,store_id,
                    redemption_datetime,quantity,redemption_status_id,created_by,updated_by)
                VALUES(?,?,?,?,?,?::timestamptz AT TIME ZONE 'UTC',1,?,?,?)
            """, key, key, subscription, benefit, store, instant.toString(), status("REDEMPTION", "SUCCESS"), actor, actor))
        }

        fun recordOffer(instant: Instant) {
            val (tx, item) = redemptionTransaction("OFFER", reserved = false)
            val key = id("ORD")
            assertEquals(1, execute("""
                INSERT INTO offer_redemptions(offer_redemption_id,redemption_transaction_id,redemption_transaction_item_id,
                    organization_id,subscription_id,offer_id,store_id,redeemed_at,quantity,status,created_by,updated_by)
                VALUES(?,?,?,?,?,?,?,?::timestamptz AT TIME ZONE 'UTC',1,'SUCCESS',?,?)
            """, key, tx, item, org, subscription, offer, store, instant.toString(), actor, actor))
            assertEquals(1, execute("UPDATE redemption_transaction_item SET offer_redemption_id=?,status='SUCCESS' WHERE redemption_transaction_item_id=?", key, item))
        }

        private fun redemptionTransaction(kind: String, reserved: Boolean): Pair<String,String> {
            val tx = id("RTX"); val item = id("RTI")
            assertEquals(1, execute("""
                INSERT INTO redemption_transaction(redemption_transaction_id,redemption_transaction_number,organization_id,
                    subscription_id,store_id,redemption_method,status,created_by,updated_by)
                VALUES(?,?,?,?,?,?,?,?,?)
            """, tx, tx, org, subscription, store, if (reserved) "CUSTOMER_FULFILLMENT" else "CUSTOMER_QR", if (reserved) "RESERVED" else "SUCCESS", actor, actor))
            assertEquals(1, execute("""
                INSERT INTO redemption_transaction_item(redemption_transaction_item_id,redemption_transaction_id,item_type,benefit_id,offer_id,created_by,updated_by)
                VALUES(?,?,?,?,?,?,?)
            """, item, tx, kind, if (kind=="BENEFIT") benefit else null, if (kind=="OFFER") offer else null, actor, actor))
            return tx to item
        }

        fun reserve(kind: String, instant: Instant): String {
            val (tx,item) = redemptionTransaction(kind, reserved = true)
            val fulfillment = id("FUL"); val reservation = id("RES")
            assertEquals(1, execute("""
                INSERT INTO fulfillments(fulfillment_id,organization_id,store_id,customer_user_id,redemption_transaction_id,
                    fulfillment_number,request_channel_status_id,request_timing_status_id,payment_timing_status_id,
                    fulfillment_type_status_id,workflow_mode_status_id,fulfillment_status_id,expected_collection_at,created_by,updated_by)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?::timestamptz AT TIME ZONE 'UTC',?,?)
            """, fulfillment, org, store, customer, tx, tx, genericStatus("CUSTOMER_APP"), genericStatus("ADVANCE"), genericStatus("PAY_AT_COUNTER"),
                genericStatus("ORDER"), genericStatus("SIMPLE"), genericStatus("PLACED"), instant.toString(), actor, actor))
            assertEquals(1, execute("""
                INSERT INTO redemption_entitlement_reservations(redemption_entitlement_reservation_id,fulfillment_id,
                    redemption_transaction_item_id,reservation_status_id,usage_window_key,reserved_quantity,created_by,updated_by)
                VALUES(?,?,?,?,?,1,?,?)
            """, reservation, fulfillment, item, genericStatus("RESERVED"), "$subscription:$kind:${if (kind=="BENEFIT") benefit else offer}", actor, actor))
            return reservation
        }

        fun release(id: String) {
            assertEquals(1, execute("""
                UPDATE redemption_entitlement_reservations SET released_quantity=reserved_quantity,
                    reservation_status_id=?,released_at=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
                WHERE redemption_entitlement_reservation_id=?
            """, genericStatus("RELEASED"), id))
        }
        fun benefitRejection(at: Instant) = scalar("SELECT fulfillment_benefit_rejection_at(?,?,?,?::timestamptz)", org, subscription, benefit, at.toString())
        fun offerRejection(at: Instant) = scalar("SELECT fulfillment_offer_rejection_at(?,?,?,?,?::timestamptz)", org, subscription, offer, store, at.toString())
        fun assertBothAvailable(at: Instant) { assertNull(benefitRejection(at)); assertNull(offerRejection(at)) }
        fun assertBothLimitReached(at: Instant) {
            assertEquals("Benefit usage limit has been reached", benefitRejection(at))
            assertEquals("Offer usage limit has been reached", offerRejection(at))
        }
        private fun status(entity: String, value: String) = checkNotNull(scalar("""
            SELECT es.entity_status_id FROM entity_status es JOIN entity_type et USING(entity_type_id)
            JOIN statuses st USING(status_id) WHERE et.entity_type_code=? AND st.status_code=? AND es.is_active
        """, entity, value))
        private fun genericStatus(value: String) = checkNotNull(scalar("SELECT status_id FROM statuses WHERE status_code=?", value))
        private fun id(prefix: String) = prefix + "_" + UUID.randomUUID().toString()
        private fun execute(sql: String, vararg args: Any?): Int = db.prepareStatement(sql).use { st ->
            args.forEachIndexed { i, arg -> st.setObject(i+1,arg) }; st.executeUpdate()
        }
        fun scalar(sql: String, vararg args: Any?): String? = db.prepareStatement(sql).use { st ->
            args.forEachIndexed { i, arg -> st.setObject(i+1,arg) }
            st.executeQuery().use { rs ->
                if (!rs.next()) null else if (rs.metaData.getColumnType(1) == java.sql.Types.BOOLEAN) {
                    val result = rs.getBoolean(1); if (rs.wasNull()) null else result.toString()
                } else rs.getString(1)
            }
        }
    }
}
