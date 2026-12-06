package com.mynikatech.memgine.component.commerce.provider.poynt

import kotlin.test.Test
import kotlinx.serialization.json.*

/** Opt-in, live merchant diagnostic. OAuth + GET only; no Memgine database access. */
class PoyntProductionProductPriceDiagnosticTest {
    @Test
    fun inspectProductionProductAcrossCatalogs() {
        if (System.getenv("POYNT_PRODUCT_PRICE_DIAGNOSTIC") != "true") {
            println("Product price diagnostic: SKIPPED")
            return
        }
        val target = required("POYNT_DIAGNOSTIC_ENV").uppercase(java.util.Locale.ROOT)
        val config = when (target) {
            "DEV" -> MerchantConfig(
                "08ecfebe-ad09-4afa-9974-81deb66b131e",
                "urn:aid:fb9d62bd-12ab-4520-bf9e-54617622ed5f",
                "8ecb77f6-9197-4e61-88e9-950ab428f8a7",
                "memgine/dev/poynt-dev/cloud-app"
            )
            "PROD" -> MerchantConfig(
                "41413bb9-379c-45a7-aad4-f9ab128b6e26",
                "urn:aid:c8a26e96-9791-4ff8-bd77-36955012d5e0",
                "1e5e94c1-e646-4b5a-8f50-d85eeb11f4b4",
                "memgine/prod/poynt/cloud-app"
            )
            else -> error("POYNT_DIAGNOSTIC_ENV must be DEV or PROD")
        }
        val businessId = id(config.businessId)
        val baseUrl = BASE_URL
        val secret = config.secretReference
        val applicationId = config.applicationId
        val region = "ca-central-1"
        val expectedStoreId = id(config.storeId)
        val name = env("POYNT_DIAGNOSTIC_PRODUCT_NAME") ?: env("POYNT_PROD_PRODUCT_NAME")
        val sku = env("POYNT_DIAGNOSTIC_SKU") ?: env("POYNT_PROD_SHARED_SKU")
        check(name != null || sku != null) { "Supply POYNT_DIAGNOSTIC_PRODUCT_NAME or POYNT_DIAGNOSTIC_SKU" }
        val printRaw = (env("POYNT_DIAGNOSTIC_PRINT_PRODUCT_JSON") ?: env("POYNT_PROD_PRINT_PRODUCT_JSON")) == "true"
        println("Diagnostic target: $target | merchant=$businessId | read-only")
        val transport = PoyntCloudHttpTransport(baseUrl, API_VERSION)
        val token = PoyntTokenService(
            credentials = AwsSecretsManagerPoyntCredentialResolver(region),
            transport = PoyntCloudTokenTransport(baseUrl, API_VERSION),
            audience = baseUrl,
        ).token(PoyntCatalogConfiguration(
            integrationConfigurationId = "product-price-diagnostic",
            organizationId = "product-price-diagnostic",
            applicationId = applicationId,
            businessId = businessId,
            providerStoreId = null,
            secretReference = secret,
            merchantCurrencyCode = "CAD", // configuration only; never used as a reported price currency
            lastIncrementalSyncAt = null,
        ))
        val authorization = "${token.tokenType} ${token.value}"
        fun read(uri: java.net.URI, label: String): JsonElement {
            val response = transport.get(uri, authorization)
            println("$label | GET $uri | HTTP ${response.statusCode}")
            check(response.statusCode == 200) { "$label failed: HTTP ${response.statusCode}" }
            return Json.parseToJsonElement(response.body)
        }
        val business = read(java.net.URI.create("$baseUrl/businesses/$businessId?ignoreDeactivatedDevices=false"), "Business GET").jsonObject
        check(str(business, "id") == businessId) { "Business identity mismatch" }
        val storesRoot = read(transport.storesUri(businessId), "Stores GET")
        val storeList = when (storesRoot) {
            is JsonArray -> storesRoot
            is JsonObject -> (storesRoot["stores"] ?: storesRoot["items"] ?: storesRoot["data"]) as? JsonArray
            else -> null
        } ?: error("Unrecognized stores response")
        val stores = storeList.map { it.jsonObject }.distinctBy { str(it, "id") }
        check(stores.any { str(it, "id") == expectedStoreId }) { "Configured merchant store was not in the discovered business stores" }
        val assignments = mutableListOf<Assignment>()
        val warnings = mutableListOf<String>()
        println("Discovered stores: ${stores.size}")
        for (store in stores) {
            val storeId = id(str(store, "id") ?: error("Store ID missing"))
            val detail = read(transport.storeUri(businessId, storeId), "Store $storeId GET").jsonObject
            check(str(detail, "id") == storeId) { "Store identity mismatch" }
            check(str(detail, "businessId")?.let { it == businessId } != false) { "Store business mismatch" }
            val storeName = first(detail, "name", "displayName") ?: first(store, "name", "displayName") ?: storeId
            val currency = first(detail, "currency", "currencyCode")
            val devices = listOf("storeDevices", "devices").flatMap { key ->
                (detail[key] as? JsonArray).orEmpty().map { it.jsonObject }
            }.distinct()
            println("STORE ${safe(storeName)} | id=$storeId | currency=${safe(currency)} | devices=${devices.size}")
            if (devices.isEmpty()) warnings += "No device assignments exposed for store $storeId"
            for (device in devices) {
                val deviceId = first(device, "deviceId", "id") ?: "NOT_EXPOSED"
                val deviceName = first(device, "deviceName", "name", "displayName", "terminalName") ?: deviceId
                val owner = first(device, "storeId", "merchantStoreId")
                if (owner != null && owner != storeId) {
                    warnings += "Device $deviceId store mismatch"; continue
                }
                val ids = catalogIds(device)
                if (ids.size != 1) {
                    warnings += "Device $deviceId has ${ids.size} distinct catalogue assignments"; continue
                }
                assignments += Assignment(storeId, storeName, currency, deviceId, deviceName, id(ids.single()))
            }
        }
        check(assignments.isNotEmpty()) { "No unambiguous catalogue assignments discovered" }
        // Unsupported candidate routes are diagnostic only; they must not abort the baseline.
        fun probe(path: String, label: String): JsonElement? {
            val uri = java.net.URI.create("$baseUrl/businesses/$businessId$path")
            return try {
                val response = transport.get(uri, authorization)
                println("PROBE $label | GET $uri | HTTP ${response.statusCode}")
                if (response.statusCode != 200) null else Json.parseToJsonElement(response.body)
            } catch (e: Exception) {
                println("PROBE $label | GET $uri | unavailable (${e.javaClass.simpleName})")
                null
            }
        }
        val extended = env("POYNT_DIAGNOSTIC_EXTENDED") == "true"
        val catalogs = linkedMapOf<String, JsonObject>()
        val inventories = linkedMapOf<String, Map<String, String>>()
        val candidatePrices = mutableListOf<String>()
        val catalogList = if (extended) probe("/catalogs", "catalogue list") else null
        if (catalogList != null) {
            println("CATALOG LIST response keys=${(catalogList as? JsonObject)?.keys ?: emptySet<String>()}")
            catalogueObjects(catalogList).forEach { c ->
                println("CATALOG LIST ENTRY | id=${first(c, "id", "catalogId")} | name=${first(c, "name", "catalogName")} | priceBookId=${str(c, "priceBookId")}")
            }
        }
        val businessProducts = mutableMapOf<String, JsonObject>()
        val results = mutableListOf<Result>()
        for ((catalogId, links) in assignments.distinct().groupBy { it.catalogId }) {
            val catalog = read(transport.catalogFullUri(businessId, catalogId), "Catalog $catalogId GET").jsonObject
            check(listOfNotNull(str(catalog, "id"), str(catalog, "catalogId")).toSet() == setOf(catalogId) && str(catalog, "businessId")?.let { it == businessId } != false) { "Catalogue identity mismatch" }
            catalogs[catalogId] = catalog
            val catalogName = first(catalog, "name", "catalogName") ?: catalogId
            val matches = mutableListOf<Match>()
            val inventory = linkedMapOf<String, String>()
            var entryCount = 0
            fun visit(node: JsonObject, path: String) {
                for (key in listOf("products", "items")) {
                    val entries = node[key] ?: continue
                    check(entries is JsonArray) { "Unexpected product array at $path.$key" }
                    entries.forEachIndexed { index, element ->
                        val wrapper = element.jsonObject
                        val product = (wrapper["product"] as? JsonObject) ?: wrapper
                        val productName = first(product, "name", "displayName")
                        val baseSku = first(product, "sku", "shortCode")
                        entryCount++
                        first(product, "id", "productId")?.let { pid ->
                            inventory[pid] = listOfNotNull(productName, baseSku).joinToString(" | ")
                        }
                        val variants = (product["variants"] as? JsonArray).orEmpty().map { it.jsonObject }
                        val choices: List<JsonObject?> = if (variants.isEmpty()) listOf(null) else variants
                        for (variant in choices) {
                            val variantName = variant?.let { first(it, "name", "displayName") }
                            val actualSku = variant?.let { first(it, "sku", "shortCode") } ?: baseSku
                            val fullName = listOfNotNull(productName, variantName).joinToString(" - ")
                            if (name != null && !fullName.contains(name, ignoreCase = true)) continue
                            if (sku != null && !actualSku.equals(sku, ignoreCase = true)) continue
                            val productId = id(str(product, "id") ?: error("Matching product ID missing"))
                            val variantId = variant?.let { str(it, "id") ?: error("Matching variant ID missing") }
                            val price = variant?.let { priceNode(it) } ?: priceNode(product)
                            val currency = currency(price)
                            matches += Match(productId, variantId, fullName, actualSku, amount(price), currency,
                                str(variant ?: product, "updatedAt") ?: str(product, "updatedAt"),
                                "$path.$key[$index]", product, wrapper)
                        }
                    }
                }
                val children = node["categories"] ?: return
                check(children is JsonArray) { "Unexpected category array at $path" }
                children.forEachIndexed { index, child -> visit(child.jsonObject, "$path.categories[$index]") }
            }
            visit(catalog, "catalog")
            inventories[catalogId] = inventory
            println("CATALOG ${safe(catalogName)} | requestedId=$catalogId | returnedId=${first(catalog, "id", "catalogId")} | matched occurrences=${matches.size}")
            println("CATALOG METADATA | businessId=${str(catalog, "businessId")} | storeId=${str(catalog, "storeId")} | priceBookId=${str(catalog, "priceBookId")} | entries=$entryCount | uniqueProductIds=${inventory.size} | keys=${catalog.keys.sorted()} | updatedAt=${str(catalog, "updatedAt")}")
            val rawCatalog = if (extended) probe("/catalogs/$catalogId", "raw catalogue (candidate)") else null
            val catalogProducts = if (extended) probe("/catalogs/$catalogId/products", "catalogue products (candidate)") else null
            if (extended) {
                links.distinctBy { it.deviceId }.filter { it.deviceId != "NOT_EXPOSED" }.forEach { link ->
                    val device = link.deviceId

                    val encodedDevice = java.net.URLEncoder.encode(
                        device,
                        java.nio.charset.StandardCharsets.UTF_8
                    )

                    println(
                        "DEVICE ASSIGNMENT | deviceId=${safe(device)}" +
                            " | deviceName=${safe(link.deviceName)}" +
                            " | catalog=$catalogId"
                    )

                    val deviceResult = probe(
                        "/catalogs?deviceId=$encodedDevice",
                        "device-filtered catalogue list (candidate)"
                    )
                    if (deviceResult != null) {
                        val returned = catalogueObjects(deviceResult).mapNotNull { first(it, "id", "catalogId") }
                        println("DEVICE CATALOG | device=$device | expected=$catalogId | returned=$returned | filterVerified=${returned == listOf(catalogId)}")
                    }
                }
            }
            val unique = matches.distinctBy { listOf(it.productId, it.variantId, it.sku, it.amount, it.currency, it.product, it.wrapper) }
            if (unique.isEmpty()) warnings += "No matching product exposed in catalogue $catalogId"
            for (match in unique) {
                if (extended) {
                    val direct = probe("/catalogs/$catalogId/products/${match.productId}", "catalogue-qualified product (candidate)")
                    for ((label, root) in listOf("raw-catalogue" to rawCatalog, "catalogue-products" to catalogProducts, "catalogue-product" to direct)) {
                        if (root == null) continue
                        val hits = matchingNodes(root, match.productId, match.sku)
                        println("CANDIDATE | $label | requestedCatalog=$catalogId | product=${match.productId} | matchingNodes=${hits.size} | responseKeys=${(root as? JsonObject)?.keys ?: emptySet<String>()}")
                        for ((path, node) in hits) {
                            val product = (node["product"] as? JsonObject) ?: node
                            val variant = match.variantId?.let { vid ->
                                (product["variants"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }.singleOrNull { str(it, "id") == vid }
                            }
                            val nested = if (match.variantId != null) variant?.let(::priceNode) else priceNode(product)
                            val outer = if (node != product) priceNode(node) else null
                            val line = "CANDIDATE PRICE | $label | catalog=$catalogId | path=$path | nestedAmount=${amount(nested)} | wrapperAmount=${amount(outer)} | keys=${node.keys.sorted()}"
                            candidatePrices += line
                            println(line)
                            if (printRaw) println("CANDIDATE MATCH JSON $node")
                        }
                    }
                    println("FULL ENTRY PRICE | catalog=$catalogId | nestedAmount=${match.amount} | wrapperAmount=${if (match.wrapper != match.product) amount(priceNode(match.wrapper)) else null} | wrapperKeys=${match.wrapper.keys.sorted()}")
                }
                val providerProduct = businessProducts.getOrPut(match.productId) {
                    read(transport.productUri(businessId, match.productId), "Business product ${match.productId} GET").jsonObject.also {
                        check(str(it, "id") == match.productId) { "Business product identity mismatch" }
                    }
                }
                val providerVariant = match.variantId?.let { vid ->
                    (providerProduct["variants"] as? JsonArray).orEmpty().map { it.jsonObject }.singleOrNull { str(it, "id") == vid }
                }
                // A missing variant is not evidence of the base price for that variant.
                val businessPrice = if (match.variantId != null && providerVariant == null) null
                    else providerVariant?.let { priceNode(it) } ?: priceNode(providerProduct)
                for (link in links.groupBy { it.storeId }.values) {
                    val store = link.first()
                    val result = Result(store, catalogName, match, amount(businessPrice), currency(businessPrice))
                    results += result
                    println("MATCH | store=${safe(store.storeName)} | storeId=${store.storeId} | terminals=${link.joinToString { safe(it.deviceName) }} | catalog=${safe(catalogName)} | catalogId=$catalogId | product=${safe(match.name)} | productId=${match.productId} | variantId=${match.variantId ?: "NONE"} | sku=${safe(match.sku)} | catalogPriceMinor=${match.amount ?: "NOT_EXPOSED"} | catalogCurrency=${safe(match.currency)} | storeCurrency=${safe(store.currency)} | businessPriceMinor=${result.businessAmount ?: "NOT_EXPOSED"} | businessCurrency=${safe(result.businessCurrency)} | updatedAt=${safe(match.updatedAt)} | path=${match.path}")
                }
                // Only matching product/catalogue entry JSON; never tokens, store or business documents.
                if (printRaw) {
                    println("RAW MATCHING CATALOG ENTRY | catalogId=$catalogId | productId=${match.productId}")
                    println(match.wrapper)
                    println("RAW MATCHING BUSINESS PRODUCT | productId=${match.productId}")
                    println(providerProduct)
                }
            }
        }
        println("=== CATALOGUE CONTENT COMPARISON ===")
        val inventoryEntries = inventories.entries.toList()
        for (i in inventoryEntries.indices) for (j in i + 1 until inventoryEntries.size) {
            val a = inventoryEntries[i]; val b = inventoryEntries[j]
            val onlyA = a.value.keys - b.value.keys
            val onlyB = b.value.keys - a.value.keys
            println("CATALOG DIFF | ${a.key} vs ${b.key} | shared=${a.value.keys.intersect(b.value.keys).size} | onlyFirst=${onlyA.size} | onlySecond=${onlyB.size}")
            println("ONLY FIRST sample=" + onlyA.take(10).map { "${it}: ${a.value[it]}" })
            println("ONLY SECOND sample=" + onlyB.take(10).map { "${it}: ${b.value[it]}" })
        }
        if (extended) {
            println("=== CANDIDATE ENDPOINT SUMMARY ===")
            candidatePrices.forEach(::println)
            println("Candidate HTTP 200 alone does not verify catalogue filtering or price authority.")
        }
        println("=== CROSS-CATALOGUE PRICE COMPARISON (raw minor units) ===")
        // Group by identity, not product name: same-name distinct products are not interchangeable.
        results.groupBy { it.match.productId to it.match.variantId }.forEach { (identity, rows) ->
            val distinctCatalogs = rows.map { it.assignment.catalogId }.distinct()
            val prices = rows.map { it.match.amount to it.match.currency }.distinct()
            println("IDENTITY $identity | catalogues=${distinctCatalogs.size} | observations=$prices")
        }
        warnings.forEach { println("INCOMPLETE: $it") }
        println("Matching observations=${results.size}; retrieved distinct catalogues=${catalogs.size}; warnings=${warnings.size}")
        println("Catalogue entry prices are observations, not proof of terminal checkout price authority. Memgine persistence not inspected.")
        check(results.isNotEmpty()) { "No matching product returned by any discovered catalogue" }
    }

    private fun catalogueObjects(root: JsonElement): List<JsonObject> = when (root) {
        is JsonArray -> root.mapNotNull { it as? JsonObject }
        is JsonObject -> {
            val list = listOf("catalogs", "items", "data", "results").firstNotNullOfOrNull { root[it] as? JsonArray }
            if (list != null) list.mapNotNull { it as? JsonObject }
            else if (first(root, "id", "catalogId") != null) listOf(root) else emptyList()
        }
        else -> emptyList()
    }
    private fun matchingNodes(root: JsonElement, productId: String, sku: String?): List<Pair<String, JsonObject>> {
        val hits = mutableListOf<Pair<String, JsonObject>>()
        fun visit(value: JsonElement, path: String) {
            when (value) {
                is JsonObject -> {
                    val nested = value["product"] as? JsonObject
                    val product = nested ?: value
                    val identity = first(product, "id", "productId") ?: str(value, "productId")
                    val actualSku = str(product, "sku")
                    if (identity == productId || (sku != null && actualSku.equals(sku, ignoreCase = true))) {
                        hits += path to value
                    }
                    value.forEach { (key, child) ->
                        if (!(nested != null && key == "product" && hits.lastOrNull()?.first == path)) visit(child, "$path.$key")
                    }
                }
                is JsonArray -> value.forEachIndexed { index, child -> visit(child, "$path[$index]") }
                else -> Unit
            }
        }
        visit(root, "response")
        return hits
    }
    private fun catalogIds(device: JsonObject): Set<String> = buildSet {
        listOf("catalogId", "productCatalogId").forEach { str(device, it)?.let(::add) }
        listOf("catalog", "productCatalog").forEach { key ->
            (device[key] as? JsonObject)?.let { str(it, "id")?.let(::add) }
        }
        listOf("catalogIds", "productCatalogIds", "catalogs", "productCatalogs").forEach { key ->
            (device[key] as? JsonArray).orEmpty().forEach { value ->
                when (value) {
                    is JsonObject -> str(value, "id")?.let(::add)
                    is JsonPrimitive -> value.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }?.let(::add)
                    else -> Unit
                }
            }
        }
    }
    private fun str(obj: JsonObject, key: String): String? = (obj[key] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    private fun first(obj: JsonObject, vararg keys: String): String? = keys.firstNotNullOfOrNull { str(obj, it) }
    private fun priceNode(obj: JsonObject): JsonElement? = (obj["price"] ?: obj["unitPrice"])?.takeUnless { it == JsonNull }
    private fun amount(value: JsonElement?): Long? = when (value) {
        is JsonObject -> (value["amount"] as? JsonPrimitive)?.longOrNull
        is JsonPrimitive -> value.longOrNull
        else -> null
    }
    private fun currency(value: JsonElement?): String? = (value as? JsonObject)?.let { first(it, "currency", "currencyCode") }
    private fun env(key: String): String? = System.getenv(key)?.trim()?.takeIf { it.isNotEmpty() }
    private fun required(key: String): String = env(key) ?: error("Missing environment variable: $key")
    private fun id(value: String): String = value.also { check(it.matches(Regex("[A-Za-z0-9_-]{1,160}"))) { "Invalid provider identity format" } }
    private fun safe(value: String?): String = value?.replace(Regex("[\\r\\n\\t]"), " ") ?: "NOT_EXPOSED"
    private data class MerchantConfig(val businessId: String, val applicationId: String, val storeId: String, val secretReference: String)
    private data class Assignment(val storeId: String, val storeName: String, val currency: String?, val deviceId: String, val deviceName: String, val catalogId: String)
    private data class Match(val productId: String, val variantId: String?, val name: String, val sku: String?, val amount: Long?, val currency: String?, val updatedAt: String?, val path: String, val product: JsonObject, val wrapper: JsonObject)
    private data class Result(val assignment: Assignment, val catalogName: String, val match: Match, val businessAmount: Long?, val businessCurrency: String?)
    private companion object {
        const val BASE_URL = "https://services.poynt.net"
        const val API_VERSION = "1.2"
    }
}
