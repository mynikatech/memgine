package com.mynikatech.memgine.component.commerce

import com.mynikatech.memgine.exception.ApiException
import com.mynikatech.memgine.exception.BadRequestException
import com.mynikatech.memgine.exception.ConflictException
import com.mynikatech.memgine.exception.ForbiddenException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*
import org.postgresql.util.PSQLException
import java.security.MessageDigest
import java.util.Currency

@Serializable
data class CatalogLifecycleCategory(
    val externalCategoryId: String,
    val categoryName: String? = null,
    val parentExternalCategoryId: String? = null
)

@Serializable
data class CatalogLifecyclePosProduct(
    val externalProductId: String,
    val externalVariantId: String? = null,
    val externalSku: String? = null,
    val shortCode: String? = null,
    val productName: String,
    val description: String? = null,
    val currencyCode: String,
    val unitPriceMinor: Long,
    val sourceUpdatedAt: String? = null,
    val externalCategories: List<CatalogLifecycleCategory> = emptyList()
)

@Serializable
data class CatalogLifecycleDiscovery(
    val integrationId: String,
    val storeId: String,
    val externalCatalogId: String,
    val catalogName: String,
    val activeProductCount: Int
)

@Serializable
data class CatalogLifecycleProviderReview(
    val action: String,
    val integrationId: String,
    val storeId: String,
    val catalogId: String,
    val databaseReview: JsonObject,
    val products: List<CatalogLifecyclePosProduct>,
    val providerToken: String
)

@Serializable
data class CatalogLifecycleProductSelection(
    val externalProductId: String,
    val externalVariantId: String? = null,
    val decision: String,
    val productId: String? = null,
    val productVersion: Int? = null
)

@Serializable
data class CatalogLifecycleProviderApplyRequest(
    val storeId: String,
    val action: String,
    val catalogReviewToken: String,
    val providerToken: String,
    val approved: Boolean = false,
    val selections: List<CatalogLifecycleProductSelection> = emptyList()
)

internal val catalogLifecycleJson = Json { encodeDefaults = true }
internal fun JsonObject.lifecycleString(key: String): String? =
    (this[key] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
internal fun JsonObject.lifecycleArray(key: String): JsonArray =
    this[key] as? JsonArray ?: throw BadRequestException("Catalogue review is incomplete ($key)")
internal fun JsonObject.lifecycleObject(key: String): JsonObject =
    this[key] as? JsonObject ?: throw BadRequestException("Catalogue review is incomplete ($key)")
internal fun lifecycleRequired(value: String?, label: String): String =
    value?.trim()?.takeIf { it.isNotEmpty() && it.length <= 160 }
        ?: throw BadRequestException("$label is required")
internal fun lifecycleHash(value: JsonElement): String = MessageDigest.getInstance("SHA-256")
    .digest(value.toString().toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it.toInt() and 255) }

internal fun lifecycleCurrency(value: String?): String? {
    val normalized = value?.trim()?.uppercase()?.takeIf { it.matches(Regex("^[A-Z]{3}$")) } ?: return null
    return normalized.takeIf { runCatching { Currency.getInstance(it).currencyCode == it }.isSuccess }
}

/** Strict full-catalog parsing. Same wrapper/category structure and price fallback
 * as the ordinary Poynt catalog provider. No business-wide product fallback. */
internal fun parseLifecyclePoyntCatalog(
    body: String, expectedCatalogId: String, expectedBusinessId: String, storeCurrency: String
): Pair<String, List<CatalogLifecyclePosProduct>> {
    try {
        val root = Json.parseToJsonElement(body).jsonObject
        if (root.lifecycleString("id") != expectedCatalogId || root.lifecycleString("businessId") != expectedBusinessId) {
            throw BadRequestException("Poynt full catalogue identity did not match the verified request")
        }
        data class Member(val product: JsonObject, val categories: MutableMap<String, CatalogLifecycleCategory> = linkedMapOf())
        val members = linkedMapOf<String, Member>()
        fun visitProducts(value: JsonElement?, category: CatalogLifecycleCategory?) {
            if (value == null) return
            val entries = value as? JsonArray ?: throw BadRequestException("Poynt catalogue products were invalid")
            for (entry in entries) {
                val product = (entry as? JsonObject)?.get("product") as? JsonObject
                    ?: throw BadRequestException("Poynt catalogue product was missing")
                val id = lifecycleRequired(product.lifecycleString("id"), "Poynt product ID")
                val existing = members[id]
                if (existing != null && existing.product != product) {
                    throw BadRequestException("Poynt catalogue contained inconsistent duplicate product identities")
                }
                val member = existing ?: Member(product).also { members[id] = it }
                if (category != null) {
                    val previous = member.categories.put(category.externalCategoryId, category)
                    if (previous != null && previous != category) throw BadRequestException("Poynt catalogue category identity was inconsistent")
                }
            }
        }
        fun visitCategory(category: JsonObject, parentId: String?) {
            val id = lifecycleRequired(category.lifecycleString("id"), "Poynt category ID")
            val ref = CatalogLifecycleCategory(id, category.lifecycleString("name"), parentId)
            visitProducts(category["products"], ref)
            val nested = category["categories"] ?: return
            for (child in nested as? JsonArray ?: throw BadRequestException("Poynt nested categories were invalid")) {
                visitCategory(child as? JsonObject ?: throw BadRequestException("Poynt category was invalid"), id)
            }
        }
        visitProducts(root["products"], null)
        for (category in root.lifecycleArray("categories")) {
            visitCategory(category as? JsonObject ?: throw BadRequestException("Poynt category was invalid"), null)
        }
        fun active(value: JsonObject): Boolean = value["active"]?.let {
            (it as? JsonPrimitive)?.booleanOrNull ?: throw BadRequestException("Poynt product status was invalid")
        } ?: true
        fun price(value: JsonElement?): Long? {
            if (value == null || value == JsonNull) return null
            val primitive = when (value) {
                is JsonPrimitive -> value
                is JsonObject -> value["amount"] as? JsonPrimitive
                else -> null
            } ?: throw BadRequestException("Poynt product price was invalid")
            val minor = primitive.takeUnless { it.isString }?.longOrNull
                ?: throw BadRequestException("Poynt product price was invalid")
            if (minor !in 0L..9007199254740991L) throw BadRequestException("Poynt product price was outside the supported range")
            return minor
        }
        val rows = members.values.flatMap { member ->
            val product = member.product
            if (!active(product)) return@flatMap emptyList<CatalogLifecyclePosProduct>()
            val id = lifecycleRequired(product.lifecycleString("id"), "Poynt product ID")
            val name = lifecycleRequired(product.lifecycleString("name"), "Poynt product name")
            val variants = product["variants"]?.let { value ->
                (value as? JsonArray)?.map { it as? JsonObject ?: throw BadRequestException("Poynt product variant was invalid") }
                    ?: throw BadRequestException("Poynt product variants were invalid")
            }.orEmpty()
            val choices: List<JsonObject?> = if (variants.isEmpty()) listOf(null) else variants
            choices.filter { it == null || active(it) }.map { variant ->
                val variantId = variant?.let { lifecycleRequired(it.lifecycleString("id"), "Poynt variant ID") }
                val shortCode = product.lifecycleString("shortCode")
                CatalogLifecyclePosProduct(
                    externalProductId = id,
                    externalVariantId = variantId,
                    externalSku = variant?.lifecycleString("sku") ?: product.lifecycleString("sku") ?: shortCode,
                    shortCode = shortCode,
                    productName = listOfNotNull(name, variant?.lifecycleString("name")).joinToString(" - "),
                    description = product.lifecycleString("description"),
                    currencyCode = storeCurrency,
                    unitPriceMinor = price(variant?.get("price")) ?: price(product["price"])
                        ?: throw BadRequestException("Poynt product price was unavailable"),
                    sourceUpdatedAt = variant?.lifecycleString("updatedAt") ?: product.lifecycleString("updatedAt"),
                    externalCategories = member.categories.values.sortedBy { it.externalCategoryId }
                )
            }
        }.sortedWith(compareBy<CatalogLifecyclePosProduct> { it.externalProductId }.thenBy { it.externalVariantId ?: "" })
        if (rows.map { it.externalProductId to it.externalVariantId }.distinct().size != rows.size) {
            throw BadRequestException("Poynt catalogue contained duplicate active product/variant identities")
        }
        if (rows.size > 2000) throw BadRequestException("Catalogue exceeds the 2000-product reviewed operation limit")
        return (root.lifecycleString("name") ?: root.lifecycleString("catalogName") ?: expectedCatalogId) to rows
    } catch (error: ApiException) {
        throw error
    } catch (_: Exception) {
        throw BadRequestException("Poynt full catalogue response was invalid")
    }
}

internal fun translateCatalogLifecycleProviderFailure(error: Exception): Exception {
    if (error is ApiException) return error
    val postgres = generateSequence<Throwable>(error) { it.cause }.filterIsInstance<PSQLException>().firstOrNull() ?: return error
    return when (postgres.sqlState) {
        "42501" -> ForbiddenException("Organization catalogue management is not permitted")
        "55P03", "40P01" -> ConflictException("Catalog is busy. Generate a fresh review after the other operation completes.")
        "40001" -> ConflictException("Catalog, product, or terminal configuration changed. Generate a fresh review.")
        "23514" -> ConflictException("Pending work or an invalid operational mapping prevents this catalogue change. Review the impact again.")
        "23505" -> ConflictException("Product or mapping identity conflicts with an existing record. Review the product choices.")
        "22023", "22001", "23503", "22P02", "P0002" -> BadRequestException("Catalogue operation is incompatible with the current Store, integration or product state. Review the catalog and try again.")
        else -> error
    }
}
