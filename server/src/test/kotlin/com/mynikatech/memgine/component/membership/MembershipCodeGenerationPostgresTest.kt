package com.mynikatech.memgine.component.membership

import com.mynikatech.memgine.exception.BadRequestException
import com.mynikatech.memgine.exception.ConflictException
import com.mynikatech.memgine.exception.NotFoundException
import com.mynikatech.memgine.net.dto.MembershipProductDto
import com.mynikatech.memgine.net.dto.MembershipProductWriteDto
import com.mynikatech.memgine.net.dto.SubscriptionPlanWriteDto
import com.mynikatech.memgine.net.dto.SubscriptionPlanDto
import org.postgresql.util.PSQLException
import org.jdbi.v3.core.Jdbi
import org.jdbi.v3.core.ConnectionFactory
import org.jdbi.v3.core.kotlin.KotlinPlugin
import org.jdbi.v3.sqlobject.SqlObjectPlugin
import org.jdbi.v3.sqlobject.kotlin.KotlinSqlObjectPlugin
import org.junit.Assume.assumeTrue
import java.sql.Connection
import java.sql.DriverManager
import java.time.LocalDate
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * W342 server integration tests, using the actual service and deployed PostgreSQL functions.
 * Requires a disposable, already migrated database named memgine_membership_it,
 * a seeded non-Corporate membership template with an active benefit and an authorized actor.
 * Never run on shared DEV/PROD. Test records/counters are intentionally committed
 * in this disposable database so that separate connections can test concurrency.
 */
class MembershipCodeGenerationPostgresTest {
    @Test
    fun `W342 creates codes in database and ignores duplicate caller codes`() = withFixture { f ->
        val first = f.create("W342 Alpha")
        val second = f.create("W342 Alpha")
        assertNotEquals(first.membershipProductCode, second.membershipProductCode)
        assertTrue(first.membershipProductCode.startsWith("${f.orgCode}_MPR_W342_"))
        assertTrue(first.plans.single().subscriptionPlanCode.startsWith("${first.membershipProductCode}_SPL_MONT_"))
        assertNotEquals("DUPLICATE-CLIENT", first.membershipProductCode)
        assertEquals(first.membershipProductCode, f.service.get(f.org, first.id).membershipProductCode)
        val additional = f.plan("Monthly")
        val updated = f.service.save(f.org, f.write(first, plans = listOf(f.planWrite(first), additional)), false, f.actor)
        assertEquals(2, updated.plans.size)
        assertEquals(2, updated.plans.map { it.subscriptionPlanCode }.distinct().size)
        assertEquals(first.plans.single().subscriptionPlanCode, updated.plans.single { it.id == first.plans.single().id }.subscriptionPlanCode)
    }

    @Test
    fun `W342 preserves codes on rename and rejects stale updates`() = withFixture { f ->
        val created = f.create("W342 Original")
        val request = f.write(created, name = "Renamed membership", plans = listOf(f.planWrite(created).copy(subscriptionPlanName = "Annual")))
        val renamed = f.service.save(f.org, request, false, f.actor)
        assertEquals(created.membershipProductCode, renamed.membershipProductCode)
        assertEquals(created.plans.single().subscriptionPlanCode, renamed.plans.single().subscriptionPlanCode)
        assertEquals("Renamed membership", renamed.membershipProductName)
        assertFailsWith<ConflictException> { f.service.save(f.org, request, false, f.actor) }
    }

    @Test
    fun `W342 deleted membership code remains reserved even after counter rewind`() = withFixture { f ->
        val first = f.create("W342 Deleted")
        val seq = f.suffix(first.membershipProductCode)
        f.service.delete(f.org, first.id, f.actor)
        f.counter("MEMBERSHIP_PRODUCT", f.org, seq - 1)
        val recreated = f.create("W342 Deleted")
        assertNotEquals(first.membershipProductCode, recreated.membershipProductCode)
        assertTrue(f.suffix(recreated.membershipProductCode) > seq)
        assertEquals(first.membershipProductCode, f.scalar("SELECT membership_product_code FROM membership_products WHERE membership_product_id = ? AND is_deleted", first.id))
        assertFailsWith<NotFoundException> { f.service.save(f.org, f.write(first), false, f.actor) }
    }

    @Test
    fun `W342 deleted plan code remains reserved even after counter rewind`() = withFixture { f ->
        val created = f.create("W342 Plan")
        val original = created.plans.single()
        val replacement = f.plan("Monthly")
        val replaced = f.service.save(f.org, f.write(created, plans = listOf(replacement)), false, f.actor)
        assertEquals(original.subscriptionPlanCode, f.scalar("SELECT subscription_plan_code FROM subscription_plans WHERE subscription_plan_id = ? AND is_deleted", original.id))
        f.counter("SUBSCRIPTION_PLAN", created.id, f.suffix(original.subscriptionPlanCode) - 1)
        val updated = f.service.save(f.org, f.write(replaced, plans = listOf(f.planWrite(replaced), f.plan("Monthly"))), false, f.actor)
        assertTrue(updated.plans.none { it.subscriptionPlanCode == original.subscriptionPlanCode })
        assertEquals(2, updated.plans.map { it.subscriptionPlanCode }.distinct().size)
    }

    @Test
    fun `W342 missing counter and active collision recover without duplicate codes`() = withFixture { f ->
        val first = f.create("W342 Collision")
        f.counter("MEMBERSHIP_PRODUCT", f.org, f.suffix(first.membershipProductCode) - 1)
        val second = f.create("W342 Collision")
        assertNotEquals(first.membershipProductCode, second.membershipProductCode)
        // Remove only the counter for a test-created parent. The first plan uses sequence 1.
        f.execute("DELETE FROM business_code_sequence WHERE sequence_type = 'SUBSCRIPTION_PLAN' AND scope_key = ?", second.id)
        val updated = f.service.save(f.org, f.write(second, plans = listOf(f.planWrite(second), f.plan("Monthly"))), false, f.actor)
        assertEquals(2, updated.plans.map { it.subscriptionPlanCode }.distinct().size)
        assertTrue(updated.plans.any { it.subscriptionPlanCode == second.plans.single().subscriptionPlanCode })
    }

    @Test
    fun `W342 sequence above 999 is not truncated and legacy code remains unchanged`() = withFixture { f ->
        val created = f.create("W342 Legacy")
        val legacy = "${f.orgCode}-MEMBERSHIP-${f.suffix(created.membershipProductCode).toString().padStart(3, '0')}"
        // Only mutate a test-created membership in the disposable DB.
        f.execute("UPDATE membership_products SET membership_product_code = ? WHERE membership_product_id = ?", legacy, created.id)
        val persisted = f.service.get(f.org, created.id)
        val renamed = f.service.save(f.org, f.write(persisted, name = "W342 Legacy Renamed"), false, f.actor)
        assertEquals(legacy, renamed.membershipProductCode)
        f.counter("MEMBERSHIP_PRODUCT", f.org, 999)
        val next = f.create("W342 Overflow")
        assertTrue(f.suffix(next.membershipProductCode) >= 1000)
        f.counter("SUBSCRIPTION_PLAN", next.id, 999)
        val updated = f.service.save(f.org, f.write(next, plans = listOf(f.planWrite(next), f.plan("Monthly"))), false, f.actor)
        assertTrue(updated.plans.any { f.suffix(it.subscriptionPlanCode) >= 1000 })
    }

    @Test
    fun `W342 concurrent same name creates allocate distinct product and plan codes`() = withFixture { f ->
        val gate = CountDownLatch(1)
        val executor = Executors.newFixedThreadPool(4)
        try {
            val results = (1..4).map {
                executor.submit<MembershipProductDto> {
                    check(gate.await(10, TimeUnit.SECONDS))
                    f.create("W342 Concurrent")
                }
            }
            gate.countDown()
            val products = results.map { it.get(60, TimeUnit.SECONDS) }
            assertEquals(4, products.map { it.membershipProductCode }.distinct().size)
            assertEquals(4, products.flatMap { it.plans }.map { it.subscriptionPlanCode }.distinct().size)
        } finally {
            executor.shutdownNow()
            executor.awaitTermination(10, TimeUnit.SECONDS)
        }
    }

    @Test
    fun `W342 later plan failure rolls back membership and sequence allocation`() = withFixture { f ->
        val request = f.newRequest("W342 Rollback")
        val before = f.scalar("SELECT current_value::text FROM business_code_sequence WHERE sequence_type='MEMBERSHIP_PRODUCT' AND scope_key=?", f.org)
        // The Kotlin service does not validate the override currency, but DB validation rejects
        // a mismatched currency after the product has been written in the transaction.
        val badPlan = request.plans.single().copy(
            potentialSavingsOverride = com.mynikatech.memgine.net.dto.AdvertisedSavingsMoneyDto(
                amountMinor = 100, currency = "ZZZ", decimalPlaces = 2
            )
        )
        assertFailsWith<BadRequestException> { f.service.save(f.org, request.copy(plans = listOf(badPlan)), true, f.actor) }
        assertEquals("0", f.scalar("SELECT count(*)::text FROM membership_products WHERE membership_product_id=?", request.id))
        assertEquals(before, f.scalar("SELECT current_value::text FROM business_code_sequence WHERE sequence_type='MEMBERSHIP_PRODUCT' AND scope_key=?", f.org))
    }

    @Test
    fun `W343 cascade deactivation keeps codes and inactive sibling versions and permits inactive edits`() = withFixture(requireW343 = true) { f ->
        val initial = f.create("W343 Lifecycle")
        val second = f.plan("Inactive sibling").copy(subscriptionPlanStatusId = f.inactivePlanStatus)
        val before = f.service.save(f.org, f.write(initial, plans = listOf(f.planWrite(initial), second)), false, f.actor)
        val active = before.plans.single { it.id == initial.plans.single().id }
        val inactive = before.plans.single { it.id == second.id }
        // Legacy client sends original active plan status while deactivating parent.
        val off = f.service.save(f.org, f.write(before, plans = before.plans.map { f.planWrite(it) })
            .copy(productStatusId = f.inactiveMembershipStatus), false, f.actor)
        assertEquals(f.inactiveMembershipStatus, off.productStatusId)
        assertTrue(off.plans.all { it.subscriptionPlanStatusId == f.inactivePlanStatus })
        assertEquals(active.versionNo + 1, off.plans.single { it.id == active.id }.versionNo)
        assertEquals(inactive.versionNo, off.plans.single { it.id == inactive.id }.versionNo)
        assertEquals(inactive.updatedAt, off.plans.single { it.id == inactive.id }.updatedAt)
        assertEquals(before.membershipProductCode, off.membershipProductCode)
        assertEquals(before.plans.associate { it.id to it.subscriptionPlanCode }, off.plans.associate { it.id to it.subscriptionPlanCode })

        val edited = f.service.save(f.org, f.write(off, plans = off.plans.map { p ->
            if (p.id == active.id) f.planWrite(p).copy(price = 2.99) else f.planWrite(p)
        }).copy(description = "Inactive configuration edit"), false, f.actor)
        assertEquals("Inactive configuration edit", edited.description)
        assertEquals(f.inactiveMembershipStatus, edited.productStatusId)
        assertEquals(2.99, edited.plans.single { it.id == active.id }.price)
        assertEquals(inactive.versionNo, edited.plans.single { it.id == inactive.id }.versionNo)
        assertTrue(edited.plans.all { it.subscriptionPlanStatusId == f.inactivePlanStatus })

        val activeRequest = f.write(edited, plans = edited.plans.map { p ->
            if (p.id == active.id) f.planWrite(p).copy(subscriptionPlanStatusId = f.activePlanStatus) else f.planWrite(p)
        })
        assertFailsWith<BadRequestException> { f.service.save(f.org, activeRequest, false, f.actor) }
        val error = assertFailsWith<Exception> {
            f.savePlanDirect(edited.id, edited.plans.single { it.id == active.id }, f.activePlanStatus)
        }
        assertEquals("22023", f.sqlState(error))
        assertEquals(edited.versionNo, f.service.get(f.org, edited.id).versionNo)

        val on = f.service.save(f.org, f.write(edited, plans = edited.plans.map { f.planWrite(it) })
            .copy(productStatusId = f.activeMembershipStatus), false, f.actor)
        assertEquals(f.activeMembershipStatus, on.productStatusId)
        assertTrue(on.plans.all { it.subscriptionPlanStatusId == f.inactivePlanStatus })
        assertEquals(edited.plans.associate { it.id to it.versionNo }, on.plans.associate { it.id to it.versionNo })
        val explicit = f.service.save(f.org, f.write(on, plans = on.plans.map { p ->
            if (p.id == active.id) f.planWrite(p).copy(subscriptionPlanStatusId = f.activePlanStatus) else f.planWrite(p)
        }), false, f.actor)
        assertEquals(f.activePlanStatus, explicit.plans.single { it.id == active.id }.subscriptionPlanStatusId)
        assertEquals(f.inactivePlanStatus, explicit.plans.single { it.id == inactive.id }.subscriptionPlanStatusId)
        assertEquals(before.plans.associate { it.id to it.subscriptionPlanCode }, explicit.plans.associate { it.id to it.subscriptionPlanCode })
    }

    @Test
    fun `W343 standalone and parent deletion inactivate plans without changing identifiers`() = withFixture(requireW343 = true) { f ->
        val first = f.create("W343 Delete")
        val extra = f.plan("Extra")
        val withExtra = f.service.save(f.org, f.write(first, plans = listOf(f.planWrite(first), extra)), false, f.actor)
        val old = withExtra.plans.single { it.id == first.plans.single().id }
        val remaining = withExtra.plans.single { it.id == extra.id }
        val afterPlanDelete = f.service.save(f.org, f.write(withExtra, plans = listOf(f.planWrite(remaining))), false, f.actor)
        assertEquals(f.inactivePlanStatus, f.scalar("SELECT subscription_plan_status_id FROM subscription_plans WHERE subscription_plan_id = ? AND is_deleted", old.id))
        val deletedVersion = f.scalar("SELECT version_no::text FROM subscription_plans WHERE subscription_plan_id = ?", old.id)
        val deletedUpdatedAt = f.scalar("SELECT updated_at::text FROM subscription_plans WHERE subscription_plan_id = ?", old.id)
        assertEquals(remaining.versionNo, afterPlanDelete.plans.single().versionNo)
        f.service.delete(f.org, first.id, f.actor)
        assertEquals(f.inactiveMembershipStatus, f.scalar("SELECT product_status_id FROM membership_products WHERE membership_product_id = ? AND is_deleted", first.id))
        assertEquals(first.membershipProductCode, f.scalar("SELECT membership_product_code FROM membership_products WHERE membership_product_id = ?", first.id))
        assertEquals("0", f.scalar("SELECT count(*)::text FROM subscription_plans WHERE membership_product_id = ? AND (NOT is_deleted OR subscription_plan_status_id <> ?)", first.id, f.inactivePlanStatus))
        assertEquals(old.subscriptionPlanCode, f.scalar("SELECT subscription_plan_code FROM subscription_plans WHERE subscription_plan_id = ?", old.id))
        assertEquals(remaining.subscriptionPlanCode, f.scalar("SELECT subscription_plan_code FROM subscription_plans WHERE subscription_plan_id = ?", remaining.id))
        assertEquals(deletedVersion, f.scalar("SELECT version_no::text FROM subscription_plans WHERE subscription_plan_id = ?", old.id))
        assertEquals(deletedUpdatedAt, f.scalar("SELECT updated_at::text FROM subscription_plans WHERE subscription_plan_id = ?", old.id))
        val error = assertFailsWith<Exception> { f.savePlanDirect(first.id, remaining, f.activePlanStatus) }
        assertEquals("P0002", f.sqlState(error))
    }

    @Test
    fun `W343 only changed plans increment version and no-op stale requests still conflict`() = withFixture(requireW343 = true) { f ->
        val first = f.create("W343 Versions")
        val extra = f.plan("Extra")
        val before = f.service.save(f.org, f.write(first, plans = listOf(f.planWrite(first), extra)), false, f.actor)
        val unchanged = before.plans.single { it.id == first.plans.single().id }
        val changed = before.plans.single { it.id == extra.id }
        val membershipCounter = f.scalar("SELECT current_value::text FROM business_code_sequence WHERE sequence_type='MEMBERSHIP_PRODUCT' AND scope_key=?", f.org)
        val planCounter = f.scalar("SELECT current_value::text FROM business_code_sequence WHERE sequence_type='SUBSCRIPTION_PLAN' AND scope_key=?", first.id)
        val updated = f.service.save(f.org, f.write(before, name = "Renamed W343", plans = before.plans.map { p ->
            if (p.id == changed.id) f.planWrite(p).copy(subscriptionPlanName = "Renamed plan", price = 3.99, subscriptionPeriod = 2) else f.planWrite(p)
        }), false, f.actor)
        assertEquals(unchanged.versionNo, updated.plans.single { it.id == unchanged.id }.versionNo)
        assertEquals(unchanged.updatedAt, updated.plans.single { it.id == unchanged.id }.updatedAt)
        assertEquals(changed.versionNo + 1, updated.plans.single { it.id == changed.id }.versionNo)
        assertEquals(changed.subscriptionPlanCode, updated.plans.single { it.id == changed.id }.subscriptionPlanCode)
        assertEquals(before.membershipProductCode, updated.membershipProductCode)
        assertEquals(membershipCounter, f.scalar("SELECT current_value::text FROM business_code_sequence WHERE sequence_type='MEMBERSHIP_PRODUCT' AND scope_key=?", f.org))
        assertEquals(planCounter, f.scalar("SELECT current_value::text FROM business_code_sequence WHERE sequence_type='SUBSCRIPTION_PLAN' AND scope_key=?", first.id))
        assertFailsWith<ConflictException> {
            f.service.save(f.org, f.write(updated, plans = updated.plans.map { p ->
                if (p.id == changed.id) f.planWrite(p).copy(versionNo = changed.versionNo) else f.planWrite(p)
            }), false, f.actor)
        }
        val error = assertFailsWith<Exception> {
            f.savePlanDirect(updated.id, updated.plans.single { it.id == changed.id }.copy(versionNo = changed.versionNo), f.activePlanStatus)
        }
        assertEquals("40001", f.sqlState(error))
    }

    @Test
    fun `W343 display name defaults when blank and preserves supplied custom name`() = withFixture(requireW343 = true) { f ->
        val created = f.create("W343 Display")
        assertEquals("W343 Display", created.displayName)
        val custom = f.service.save(f.org, f.write(created, name = "Internal name").copy(displayName = "Customer name"), false, f.actor)
        assertEquals("Customer name", custom.displayName)
        val renamed = f.service.save(f.org, f.write(custom, name = "Internal name 2").copy(displayName = custom.displayName), false, f.actor)
        assertEquals("Customer name", renamed.displayName)
        val blank = f.service.save(f.org, f.write(renamed).copy(displayName = "   "), false, f.actor)
        assertEquals("Internal name 2", blank.displayName)
        assertEquals(created.membershipProductCode, blank.membershipProductCode)
    }

    @Test
    fun `W343 failure after deactivation rolls back parent and all plan status changes`() = withFixture(requireW343 = true) { f ->
        val first = f.create("W343 Cascade Rollback")
        val invalid = f.planWrite(first).copy(potentialSavingsOverride = com.mynikatech.memgine.net.dto.AdvertisedSavingsMoneyDto(
            amountMinor = 100, currency = "ZZZ", decimalPlaces = 2))
        assertFailsWith<BadRequestException> {
            f.service.save(f.org, f.write(first, plans = listOf(invalid)).copy(productStatusId = f.inactiveMembershipStatus), false, f.actor)
        }
        val after = f.service.get(f.org, first.id)
        assertEquals(first.productStatusId, after.productStatusId)
        assertEquals(first.versionNo, after.versionNo)
        assertEquals(first.plans.single().subscriptionPlanStatusId, after.plans.single().subscriptionPlanStatusId)
        assertEquals(first.plans.single().versionNo, after.plans.single().versionNo)
    }

    @Test
    fun `W343 adding active plans to inactive membership is rejected and inactive plan creation is allowed`() = withFixture(requireW343 = true) { f ->
        val first = f.create("W343 Inactive New Plan")
        val off = f.service.save(f.org, f.write(first).copy(productStatusId = f.inactiveMembershipStatus), false, f.actor)
        val activeNew = f.plan("Extra active")
        assertFailsWith<BadRequestException> {
            f.service.save(f.org, f.write(off, plans = listOf(f.planWrite(off), activeNew)), false, f.actor)
        }
        val inactiveNew = activeNew.copy(subscriptionPlanStatusId = f.inactivePlanStatus)
        val added = f.service.save(f.org, f.write(off, plans = listOf(f.planWrite(off), inactiveNew)), false, f.actor)
        assertEquals(2, added.plans.size)
        assertTrue(added.plans.all { it.subscriptionPlanStatusId == f.inactivePlanStatus })
        assertEquals(2, added.plans.map { it.subscriptionPlanCode }.distinct().size)
    }

    @Test
    fun `W343 inactive plan is not joinable and purchase quote rejects it`() = withFixture(requireW343 = true) { f ->
        val product = f.create("W343 Availability")
        val plan = product.plans.single()
        assertTrue(f.joinablePlan(plan.id))
        assertTrue(f.joinableProduct(product.id))
        assertEquals(plan.id, f.scalar("SELECT \"planId\" FROM membership_purchase_quote(?, ?)", f.org, plan.id))

        val off = f.service.save(f.org, f.write(product, plans = listOf(
            f.planWrite(plan).copy(subscriptionPlanStatusId = f.inactivePlanStatus)
        )), false, f.actor)
        assertEquals(f.activeMembershipStatus, off.productStatusId)
        assertTrue(!f.joinablePlan(plan.id))
        assertTrue(!f.joinableProduct(product.id))
        val rejected = assertFailsWith<PSQLException> {
            f.scalar("SELECT \"planId\" FROM membership_purchase_quote(?, ?)", f.org, plan.id)
        }
        assertEquals("22023", rejected.sqlState)

        val back = f.service.save(f.org, f.write(off, plans = listOf(
            f.planWrite(off.plans.single()).copy(subscriptionPlanStatusId = f.activePlanStatus)
        )), false, f.actor)
        assertEquals(plan.subscriptionPlanCode, back.plans.single().subscriptionPlanCode)
        assertTrue(f.joinablePlan(plan.id))
        assertTrue(f.joinableProduct(product.id))
    }

    @Test
    fun `W343 published discovery respects current parent and plan eligibility without changing snapshot`() = withFixture(requireW343 = true) { f ->
        val first = f.create("W343 Published Availability")
        val product = f.service.save(f.org, f.write(first, plans = listOf(
            f.planWrite(first), f.plan("Additional")
        )), false, f.actor)
        val planA = product.plans.first { it.id == first.plans.single().id }
        val planB = product.plans.first { it.id != planA.id }

        // All publication and direct inconsistent-state simulation is rolled back.
        // The fixture database is disposable and no real payment is performed.
        f.rollbackOnly {
            val release = f.publishTestSnapshot(product.id)
            val snapshotBefore = f.scalar("SELECT md5(snapshot_data::text) FROM customer_experience_release WHERE customer_experience_release_id=?", release)
            assertTrue(f.publicPlanAvailable(product.id, planA.id))
            assertTrue(f.publicPlanAvailable(product.id, planB.id))

            f.execute("UPDATE subscription_plans SET subscription_plan_status_id=? WHERE subscription_plan_id=?", f.inactivePlanStatus, planA.id)
            assertTrue(!f.joinablePlan(planA.id))
            assertTrue(!f.publicPlanAvailable(product.id, planA.id))
            assertTrue(f.publicPlanAvailable(product.id, planB.id))

            // Simulate pre-W343 inconsistent data: active plan under inactive parent.
            f.execute("UPDATE membership_products SET product_status_id=? WHERE membership_product_id=?", f.inactiveMembershipStatus, product.id)
            assertTrue(!f.joinablePlan(planB.id))
            assertTrue(!f.joinableProduct(product.id))
            assertTrue(!f.publicProductAvailable(product.id))

            f.execute("UPDATE membership_products SET product_status_id=? WHERE membership_product_id=?", f.activeMembershipStatus, product.id)
            f.execute("UPDATE subscription_plans SET subscription_plan_status_id=? WHERE subscription_plan_id=?", f.inactivePlanStatus, planB.id)
            assertTrue(!f.publicProductAvailable(product.id))
            f.execute("UPDATE subscription_plans SET subscription_plan_status_id=? WHERE subscription_plan_id=?", f.activePlanStatus, planB.id)
            assertTrue(f.publicPlanAvailable(product.id, planB.id))
            assertTrue(!f.publicPlanAvailable(product.id, planA.id))

            f.execute("UPDATE subscription_plans SET effective_date=CURRENT_DATE+1 WHERE subscription_plan_id=?", planB.id)
            assertTrue(!f.joinablePlan(planB.id))
            assertTrue(!f.publicProductAvailable(product.id))
            f.execute("UPDATE subscription_plans SET effective_date=CURRENT_DATE-2, expiry_date=CURRENT_DATE-1 WHERE subscription_plan_id=?", planB.id)
            assertTrue(!f.publicProductAvailable(product.id))
            f.execute("UPDATE subscription_plans SET effective_date=CURRENT_DATE, expiry_date=CURRENT_DATE WHERE subscription_plan_id=?", planB.id)
            assertTrue(f.publicPlanAvailable(product.id, planB.id))
            f.execute("UPDATE subscription_plans SET is_deleted=true WHERE subscription_plan_id=?", planB.id)
            assertTrue(!f.publicProductAvailable(product.id))
            f.execute("UPDATE subscription_plans SET is_deleted=false WHERE subscription_plan_id=?", planB.id)
            f.execute("UPDATE membership_products SET is_deleted=true WHERE membership_product_id=?", product.id)
            assertTrue(!f.joinablePlan(planB.id))
            assertTrue(!f.publicProductAvailable(product.id))
            assertEquals(snapshotBefore, f.scalar("SELECT md5(snapshot_data::text) FROM customer_experience_release WHERE customer_experience_release_id=?", release))
        }
    }

    private fun withFixture(requireW343: Boolean = false, block: (Fixture) -> Unit) {
        assumeTrue("Set MEMGINE_W342_IT=true for isolated PostgreSQL tests", System.getenv("MEMGINE_W342_IT") == "true")
        val url = required("MEMGINE_W342_IT_JDBC_URL")
        require(url.startsWith("jdbc:postgresql://") && url.substringBefore('?').endsWith("/memgine_membership_it")) {
            "W342 tests require the dedicated memgine_membership_it database"
        }
        val user = required("MEMGINE_W342_IT_DB_USER")
        val password = required("MEMGINE_W342_IT_DB_PASSWORD")
        val schema = required("MEMGINE_W342_IT_SCHEMA")
        require(schema == "memginedev") { "LOCAL and DEV masters use memginedev" }
        val org = required("MEMGINE_W342_IT_ORG_ID")
        val actor = required("MEMGINE_W342_IT_ACTOR_ID")
        val template = required("MEMGINE_W342_IT_TEMPLATE_PRODUCT_ID")
        val owner = DriverManager.getConnection(url, user, password)
        owner.use { db ->
            check(db.createStatement().use { st -> st.executeQuery("SELECT current_database()").use { rs -> rs.next(); rs.getString(1) } } == "memgine_membership_it")
            db.schema = schema
            val f = Fixture(url, user, password, schema, db, org, actor, template)
            check(f.scalar("SELECT count(*)::text FROM databasechangelog WHERE id='342-membership-code-generation'") == "1") { "Apply W342 before running tests" }
            if (requireW343) {
                check(f.scalar("SELECT count(*)::text FROM databasechangelog WHERE id='343-membership-lifecycle-configuration'") == "1") { "Apply W343 before running lifecycle tests" }
                check(f.templateIsActive()) { "W343 tests require an active non-Corporate template and active first plan" }
            }
            block(f)
        }
    }

    private fun required(name: String): String = System.getenv(name)?.takeIf { it.isNotBlank() } ?: error("$name is required")

    private class Fixture(url: String, user: String, password: String, schema: String, private val owner: Connection,
                          val org: String, val actor: String, templateId: String) {
        private val jdbi = Jdbi.create(ConnectionFactory {
            DriverManager.getConnection(url, user, password).also { db ->
                try {
                    db.schema = schema
                    db.createStatement().use { it.execute("SET ROLE memgine_app_dev") }
                } catch (error: Exception) {
                    db.close()
                    throw error
                }
            }
        }).installPlugin(KotlinPlugin()).installPlugin(SqlObjectPlugin()).installPlugin(KotlinSqlObjectPlugin())
        val service = MembershipProductService(jdbi)
        val orgCode = checkNotNull(scalar("SELECT organization_code FROM organization WHERE organization_id=? AND NOT is_deleted", org))
        private val template = service.get(org, templateId)
        private val templatePlan = template.plans.first()
        private val today = LocalDate.now().toString()
        init {
            check(template.benefitIds.isNotEmpty()) { "Template must contain an active benefit" }
            check(template.benefitIds.all { benefit ->
                scalar("""SELECT EXISTS(SELECT 1 FROM benefits b JOIN entity_status es ON es.entity_status_id=b.benefit_status_id JOIN statuses s ON s.status_id=es.status_id WHERE b.benefit_id=? AND NOT b.is_deleted AND s.status_code='ACTIVE')::text""", benefit) == "true"
            }) { "All template benefits must be active" }
            check(scalar("SELECT can_administer_organization(?, ?)::text", org, actor) == "true") { "Actor must administer test organization" }
        }
        private fun id(prefix: String) = "${prefix}_${UUID.randomUUID()}"
        fun suffix(code: String) = code.substringAfterLast('_').toLong()
        fun plan(name: String) = SubscriptionPlanWriteDto(
            id = id("SPL"), subscriptionPlanCode = "DUPLICATE-CLIENT", subscriptionPlanName = name,
            subscriptionPeriod = 1, subscriptionPeriodUnit = "MONTH", price = 0.0,
            currencyId = templatePlan.currencyId, subscriptionPlanStatusId = templatePlan.subscriptionPlanStatusId,
            effectiveDate = today
        )
        fun newRequest(name: String) = MembershipProductWriteDto(
            id = id("MPR"), membershipProductCode = "DUPLICATE-CLIENT", membershipProductName = name,
            productCategoryId = template.productCategoryId, productTypeId = template.productTypeId,
            productStatusId = template.productStatusId, effectiveDate = today,
            benefitIds = template.benefitIds, plans = listOf(plan("Monthly"))
        )
        fun create(name: String) = service.save(org, newRequest(name), true, actor)
        private fun statusId(entityType: String, status: String): String = checkNotNull(scalar("""SELECT es.entity_status_id FROM entity_status es JOIN entity_type et ON et.entity_type_id = es.entity_type_id JOIN statuses st ON st.status_id = es.status_id WHERE et.entity_type_code = ? AND st.status_code = ? AND es.is_active""", entityType, status))
        val inactiveMembershipStatus get() = statusId("MEMBERSHIP_PRODUCT", "INACTIVE")
        val activeMembershipStatus get() = statusId("MEMBERSHIP_PRODUCT", "ACTIVE")
        val inactivePlanStatus get() = statusId("SUBSCRIPTION_PLAN", "INACTIVE")
        val activePlanStatus get() = statusId("SUBSCRIPTION_PLAN", "ACTIVE")
        fun templateIsActive() = template.productStatusId == activeMembershipStatus && templatePlan.subscriptionPlanStatusId == activePlanStatus
        fun planWrite(product: MembershipProductDto): SubscriptionPlanWriteDto = planWrite(product.plans.single())
        fun planWrite(p: SubscriptionPlanDto): SubscriptionPlanWriteDto = SubscriptionPlanWriteDto(
            p.id, "DUPLICATE-CLIENT", p.subscriptionPlanName, p.description,
            p.subscriptionPeriod, p.subscriptionPeriodUnit, p.price, p.currencyId,
            p.subscriptionPlanStatusId, p.effectiveDate, p.expiryDate, p.versionNo)
        fun savePlanDirect(productId: String, p: SubscriptionPlanDto, statusId: String): Boolean =
            jdbi.onDemand(MembershipProductSql::class.java).savePlan(SubscriptionPlanSqlParams(
                org, productId, p.id, p.subscriptionPlanCode, p.subscriptionPlanName, p.description,
                p.subscriptionPeriod, p.subscriptionPeriodUnit, p.price, p.currencyId,
                statusId, p.effectiveDate, p.expiryDate, p.versionNo, actor, false, null, null, null))
        fun sqlState(error: Throwable): String? = generateSequence(error) { it.cause }
            .filterIsInstance<PSQLException>().firstOrNull()?.sqlState
        fun write(product: MembershipProductDto, name: String = product.membershipProductName,
                  plans: List<SubscriptionPlanWriteDto> = listOf(planWrite(product))) = MembershipProductWriteDto(
            id = product.id, membershipProductCode = "DUPLICATE-CLIENT", membershipProductName = name,
            productCategoryId = product.productCategoryId, productTypeId = product.productTypeId,
            productStatusId = product.productStatusId, effectiveDate = product.effectiveDate,
            versionNo = product.versionNo, benefitIds = product.benefitIds, plans = plans
        )
        fun counter(type: String, scope: String, value: Long) {
            execute("INSERT INTO business_code_sequence(sequence_type,scope_key,current_value) VALUES(?,?,?) ON CONFLICT(sequence_type,scope_key) DO UPDATE SET current_value=EXCLUDED.current_value", type, scope, value)
        }
        fun joinablePlan(planId: String): Boolean =
            scalar("SELECT EXISTS(SELECT 1 FROM get_customer_join_plan_ids(?) WHERE id=?)::text", org, planId) == "true"
        fun joinableProduct(productId: String): Boolean =
            scalar("SELECT EXISTS(SELECT 1 FROM get_customer_join_membership_ids(?) WHERE id=?)::text", org, productId) == "true"
        fun publicProductAvailable(productId: String): Boolean = scalar("""
            SELECT EXISTS(SELECT 1 FROM get_customer_discoverable_organization(?) d
            CROSS JOIN LATERAL jsonb_array_elements(d."detailJson"::jsonb->'membershipProducts') product
            WHERE product->>'id'=?)::text
        """, org, productId) == "true"
        fun publicPlanAvailable(productId: String, planId: String): Boolean = scalar("""
            SELECT EXISTS(SELECT 1 FROM get_customer_discoverable_organization(?) d
            CROSS JOIN LATERAL jsonb_array_elements(d."detailJson"::jsonb->'membershipProducts') product
            CROSS JOIN LATERAL jsonb_array_elements(product->'plans') plan
            WHERE product->>'id'=? AND plan->>'id'=?)::text
        """, org, productId, planId) == "true"
        fun rollbackOnly(block: () -> Unit) {
            check(owner.autoCommit)
            owner.autoCommit = false
            try { block() } finally {
                owner.rollback()
                owner.autoCommit = true
            }
        }
        fun publishTestSnapshot(productId: String): String = checkNotNull(scalar("""
            SELECT id FROM publish_customer_experience_release(?, (
                SELECT jsonb_build_object(
                    'organization', jsonb_build_object('id', mp.organization_id, 'name', 'W343 Test'),
                    'membershipProducts', jsonb_build_array(jsonb_build_object(
                        'id', mp.membership_product_id,
                        'membershipProductName', mp.membership_product_name,
                        'displayName', mp.display_name,
                        'productStatusId', mes.status_id,
                        'effectiveDate', mp.effective_date,
                        'expiryDate', mp.expiry_date,
                        'isDeleted', mp.is_deleted,
                        'plans', (SELECT jsonb_agg(jsonb_build_object(
                            'id', sp.subscription_plan_id,
                            'subscriptionPlanName', sp.subscription_plan_name,
                            'subscriptionPlanStatusId', pes.status_id,
                            'effectiveDate', sp.effective_date,
                            'expiryDate', sp.expiry_date,
                            'isDeleted', sp.is_deleted
                        )) FROM subscription_plans sp
                        JOIN entity_status pes ON pes.entity_status_id=sp.subscription_plan_status_id
                        WHERE sp.membership_product_id=mp.membership_product_id AND NOT sp.is_deleted)
                    ))
                ) FROM membership_products mp
                JOIN entity_status mes ON mes.entity_status_id=mp.product_status_id
                WHERE mp.membership_product_id=?
            ), ?)
        """, org, productId, actor)) { "Unable to publish isolated W343 test snapshot" }
        fun execute(sql: String, vararg args: Any) { owner.prepareStatement(sql).use { st -> args.forEachIndexed { i, arg -> st.setObject(i+1,arg) }; st.executeUpdate() } }
        fun scalar(sql: String, vararg args: Any): String? = owner.prepareStatement(sql).use { st ->
            args.forEachIndexed { i, arg -> st.setObject(i+1,arg) }
            st.executeQuery().use { rs -> if (rs.next()) rs.getString(1) else null }
        }
    }
}
