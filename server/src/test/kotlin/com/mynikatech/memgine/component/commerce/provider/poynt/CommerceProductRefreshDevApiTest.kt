package com.mynikatech.memgine.component.commerce

import kotlinx.serialization.json.*
import kotlin.test.*

/** Opt-in live DEV regression test. Refresh updates one existing DEV snapshot. */
class CommerceProductRefreshDevApiTest {
    @Test
    fun refreshMappedProductThroughGuiApi() {
        if (System.getenv("MEMGINE_DEV_PRODUCT_REFRESH_TEST") != "true") {
            println("DEV product refresh: SKIPPED (opt-in required)")
            return
        }
        val productName = required("MEMGINE_TEST_PRODUCT_NAME")
        val catalog = required("MEMGINE_TEST_CATALOG_NAME")
        // Verified DEV Test Lab catalogue IDs from the direct Poynt diagnostic.
        val catalogId = when (catalog.lowercase()) {
            "memgine dev ajax" -> "389e176b-1424-4461-acea-881bfd661e53"
            "memgine dev osc" -> "c5c37c44-1e96-4952-b3d7-bf73540d7de7"
            else -> error("Use Memgine Dev Ajax or Memgine Dev OSC for this DEV fixture")
        }
        val expected = required("MEMGINE_TEST_EXPECTED_PRICE_MINOR").toLong().also { require(it >= 0) }
        MemgineDevTestSession.login().use { session ->
            val root = "/api/v1/organizations/${session.organizationId}/commerce"
            fun read(path: String, key: String): Map<String, JsonObject> {
                val rows = session.get("$root/$path").jsonArray.map { it.jsonObject }
                val indexed = rows.associateBy { assertNotNull(it.str(key), "Missing $key") }
                assertEquals(rows.size, indexed.size, "Duplicate $key")
                return indexed
            }
            fun mappings() = read("product-mappings", "mappingId")
            fun snapshots() = read("product-snapshots", "snapshotId")
            fun snapshot(m: JsonObject) = assertNotNull(m["snapshot"] as? JsonObject, "Mapping snapshot missing")
            fun price(s: JsonObject) = assertNotNull(s.str("unitPriceMinorSnapshot")?.toLongOrNull(), "Snapshot price missing")
            fun identity(m: JsonObject) = listOf("mappingId", "productId", "integrationConfigurationId", "storeId", "externalCatalogId", "externalProductId", "externalVariantId", "active").map { m[it] }
            val before = mappings()
            val beforeSnapshots = snapshots()
            val matches = before.values.filter { it.str("active") == "true" && it.str("externalCatalogId") == catalogId && (it["snapshot"] as? JsonObject)?.str("productName").equals(productName, true) }
            assertEquals(1, matches.size, "Expected exactly one active target mapping; no refresh performed")
            val target = matches.single()
            val targetId = assertNotNull(target.str("mappingId"))
            require(targetId.matches(Regex("[A-Za-z0-9_-]{1,100}")))
            val canonical = assertNotNull(target.str("productId"))
            val external = assertNotNull(target.str("externalProductId"))
            val peers = before.values.filter { it.str("active") == "true" && it.str("productId") == canonical && it.str("externalProductId") == external && it.str("externalVariantId") == target.str("externalVariantId") && it.str("integrationConfigurationId") == target.str("integrationConfigurationId") }
            assertTrue(peers.any { it.str("externalCatalogId") != catalogId && it.str("storeId") != target.str("storeId") }, "Need another store/catalog mapping with the same external product ID")
            val peerSnapshotIds = peers.map { assertNotNull(snapshot(it).str("snapshotId")) }
            assertEquals(peerSnapshotIds.size, peerSnapshotIds.distinct().size, "Shared snapshot ID: isolation already broken")
            val targetSnapshotId = assertNotNull(snapshot(target).str("snapshotId"))
            peers.forEach { println("BEFORE mapping=${it.str("mappingId")} store=${it.str("storeId")} catalog=${it.str("externalCatalogId")} snapshot=${snapshot(it).str("snapshotId")} price=${price(snapshot(it))}") }
            assertNotNull(beforeSnapshots[targetSnapshotId], "Target missing from independent snapshot API")
            assertTrue(price(snapshot(target)) != expected, "Target already has expected price; arrange a different Poynt price first to make the test meaningful")
            assertTrue(peers.any { it.str("mappingId") != targetId && price(snapshot(it)) != expected }, "Need a peer with a different starting price to detect overwrite")
            val refreshed = session.post("$root/product-mappings/$targetId/refresh").jsonObject
            val after = mappings()
            val afterSnapshots = snapshots()
            peers.forEach { old ->
                val current = after[assertNotNull(old.str("mappingId"))]
                println("AFTER mapping=${old.str("mappingId")} snapshot=${current?.let { snapshot(it).str("snapshotId") }} price=${current?.let { price(snapshot(it)) }}")
            }
            assertEquals(before.keys, after.keys, "Mapping set changed")
            assertEquals(beforeSnapshots.keys, afterSnapshots.keys, "Snapshot set changed")
            before.forEach { (id, old) ->
                val current = after.getValue(id)
                assertEquals(identity(old), identity(current), "Mapping identity changed: $id")
                if (id != targetId) assertEquals(old["snapshot"], current["snapshot"], "Unrelated mapping snapshot changed: $id")
            }
            beforeSnapshots.forEach { (id, old) -> if (id != targetSnapshotId) assertEquals(old, afterSnapshots.getValue(id), "Unrelated snapshot changed: $id") }
            val saved = snapshot(after.getValue(targetId))
            assertEquals(targetSnapshotId, saved.str("snapshotId"))
            assertEquals(targetSnapshotId, refreshed.str("snapshotId"))
            assertEquals(expected, price(refreshed))
            assertEquals(expected, price(saved))
            assertEquals(expected, price(afterSnapshots.getValue(targetSnapshotId)))
            println("PASS: selected DEV snapshot refreshed; all other mapping and snapshot records unchanged")
        }
    }
    private fun required(name: String) = System.getenv(name)?.trim()?.takeIf { it.isNotEmpty() } ?: error("Missing environment variable: $name")
    private fun JsonObject.str(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull
}
