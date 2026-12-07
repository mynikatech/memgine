package com.mynikatech.memgine.component.commerce

import com.mynikatech.memgine.component.commerce.provider.poynt.PoyntCatalogConfiguration
import com.mynikatech.memgine.component.commerce.provider.poynt.PoyntHttpTransport
import com.mynikatech.memgine.component.commerce.provider.poynt.PoyntTokenService
import com.mynikatech.memgine.exception.ApiException
import com.mynikatech.memgine.exception.BadRequestException
import com.mynikatech.memgine.exception.ConflictException
import com.mynikatech.memgine.exception.ForbiddenException
import org.postgresql.util.PSQLException
import com.mynikatech.memgine.net.dto.PoyntOperationalStoreDto
import com.mynikatech.memgine.net.dto.PoyntOperationalStoresDto
import com.mynikatech.memgine.net.dto.PoyntOperationalTerminalDto
import com.mynikatech.memgine.net.dto.PoyntOperationalTerminalsDto
import com.mynikatech.memgine.net.dto.PoyntStoreCatalogConfigurationDto
import com.mynikatech.memgine.net.dto.PoyntStoreCatalogConfigurationsDto
import com.mynikatech.memgine.net.dto.PoyntStoreTerminalAssignmentDto
import com.mynikatech.memgine.net.dto.PoyntStoreTerminalAssignmentWriteDto
import kotlinx.serialization.json.*
import kotlinx.serialization.encodeToString
import kotlinx.serialization.Serializable
import org.jdbi.v3.sqlobject.config.RegisterBeanMapper
import org.jdbi.v3.sqlobject.customizer.Bind
import org.jdbi.v3.sqlobject.statement.SqlQuery

data class PoyntOperationalConfigurationRow(
    var organizationId: String = "",
    var integrationConfigurationId: String = "",
    var applicationId: String = "",
    var providerBusinessId: String = "",
    var credentialSecretReference: String = "",
    var merchantCurrencyCode: String = ""
)

data class PoyntStoreCatalogConfigurationRow(
    var storeId: String = "",
    var storeName: String = "",
    var poyntStoreId: String? = null,
    var effectiveCatalogId: String? = null,
    var effectiveCatalogName: String? = null,
    var configurationStatus: String = "NOT_CONFIGURED"
)

interface PoyntOperationalDiscoverySql {
    @SqlQuery("SELECT commerce_preview_catalog_lifecycle_products(:organizationId,:catalogId,:storeId,:actorUserId)::text")
    fun lifecycleProductReview(@Bind("organizationId") organizationId: String, @Bind("catalogId") catalogId: String,
        @Bind("storeId") storeId: String, @Bind("actorUserId") actorUserId: String): String

    @SqlQuery("SELECT commerce_apply_catalog_lifecycle_reviewed(:organizationId,:catalogId,:storeId,:action,:reviewToken,CAST(:evidence AS jsonb),CAST(:rows AS jsonb),:actorUserId)::text")
    fun applyLifecycleProductReview(@Bind("organizationId") organizationId: String, @Bind("catalogId") catalogId: String,
        @Bind("storeId") storeId: String, @Bind("action") action: String, @Bind("reviewToken") reviewToken: String,
        @Bind("evidence") evidence: String, @Bind("rows") rows: String, @Bind("actorUserId") actorUserId: String): String

    @SqlQuery("SELECT * FROM organization_get_poynt_operational_configuration(:organizationId,:integrationId,:actorUserId)")
    @RegisterBeanMapper(PoyntOperationalConfigurationRow::class)
    fun configuration(@Bind("organizationId") organizationId: String, @Bind("integrationId") integrationId: String, @Bind("actorUserId") actorUserId: String): PoyntOperationalConfigurationRow?

    @SqlQuery("SELECT * FROM organization_list_poynt_store_catalog_configurations(:organizationId,:integrationId,:actorUserId)")
    @RegisterBeanMapper(PoyntStoreCatalogConfigurationRow::class)
    fun configurations(@Bind("organizationId") organizationId: String, @Bind("integrationId") integrationId: String, @Bind("actorUserId") actorUserId: String): List<PoyntStoreCatalogConfigurationRow>

    @SqlQuery("SELECT organization_save_poynt_store_terminal_assignment(:organizationId,:integrationId,:storeId,:poyntStoreId,:catalogId,:catalogName,:terminalId,:deviceName,:actorUserId,CAST(:verifiedBindingsJson AS jsonb))")
    fun save(@Bind("organizationId") organizationId: String, @Bind("integrationId") integrationId: String, @Bind("storeId") storeId: String, @Bind("poyntStoreId") poyntStoreId: String, @Bind("catalogId") catalogId: String, @Bind("catalogName") catalogName: String?, @Bind("terminalId") terminalId: String, @Bind("deviceName") deviceName: String, @Bind("actorUserId") actorUserId: String, @Bind("verifiedBindingsJson") verifiedBindingsJson: String): String
}

class PoyntOperationalDiscoveryService(
    private val sql: PoyntOperationalDiscoverySql,
    private val terminalBindings: OrganizationPoyntTerminalBindingService,
    private val tokens: PoyntTokenService,
    private val transport: PoyntHttpTransport
) {
    fun stores(organizationId: String, integrationId: String, actorUserId: String): PoyntOperationalStoresDto {
        val configuration = configuration(organizationId, integrationId, actorUserId)
        val body = get(configuration, transport.storesUri(configuration.businessId))
        return PoyntOperationalStoresDto(parseStores(body))
    }

    fun terminals(
        organizationId: String,
        integrationId: String,
        poyntStoreId: String,
        actorUserId: String
    ): PoyntOperationalTerminalsDto {
        val store = poyntStoreId.trim().takeIf { it.isNotEmpty() }
            ?: throw BadRequestException("Poynt Store ID is required")

        val configuration = configuration(organizationId, integrationId, actorUserId)
        val discovered = discoverTerminals(configuration, store)

        // Resolve each distinct catalog only once per discovery request.
        // A failed name lookup must not make terminal discovery unavailable.
        val catalogNames = discovered
            .filter { it.configurationEligible && !it.catalogId.isNullOrBlank() }
            .mapNotNull { it.catalogId }
            .distinct()
            .associateWith { catalogId ->
                try {
                    verifyCatalog(configuration, catalogId).name
                } catch (_: BadRequestException) {
                    null
                }
            }

        return PoyntOperationalTerminalsDto(
            discovered.map { terminal ->
                terminal.copy(
                    catalogName = terminal.catalogId
                        ?.let { catalogNames[it] }
                        ?: terminal.catalogName
                ).dto()
            }
        )
    }

    fun configurations(organizationId: String, integrationId: String, actorUserId: String): PoyntStoreCatalogConfigurationsDto {
        configuration(organizationId, integrationId, actorUserId)
        val bindings = terminalBindings.list(organizationId, integrationId, actorUserId).groupBy { it.storeId }
        return PoyntStoreCatalogConfigurationsDto(sql.configurations(organizationId, integrationId, actorUserId).map { row ->
            PoyntStoreCatalogConfigurationDto(row.storeId, row.storeName, row.poyntStoreId, row.effectiveCatalogId, row.effectiveCatalogName, row.configurationStatus, bindings[row.storeId].orEmpty())
        })
    }

    fun save(organizationId: String, integrationId: String, request: PoyntStoreTerminalAssignmentWriteDto, actorUserId: String): PoyntStoreTerminalAssignmentDto {
        val configuration = configuration(organizationId, integrationId, actorUserId)
        val memgineStoreId = request.storeId.trim().takeIf { it.isNotEmpty() && it.length <= 64 }
            ?: throw BadRequestException("Memgine Store ID is required")
        val storeId = request.poyntStoreId.trim().takeIf { it.isNotEmpty() } ?: throw BadRequestException("Poynt Store ID is required")
        val terminalId = request.terminalId.trim().takeIf { it.isNotEmpty() } ?: throw BadRequestException("Poynt terminal ID is required")
        val terminals = discoverTerminals(configuration, storeId)
        val terminal = terminals.singleOrNull { it.bindingTerminalId == terminalId }
            ?: throw BadRequestException("Poynt terminal is not available for the selected Poynt Store")
        if (!terminal.configurationEligible || terminal.catalogId.isNullOrBlank()) {
            throw BadRequestException(terminal.ineligibilityReason ?: "Poynt terminal does not have a verified catalog assignment")
        }
        val verifiedCatalog = verifyCatalog(configuration, terminal.catalogId)
        val existingBindings = terminalBindings.list(organizationId, integrationId, actorUserId)
            .filter { it.active && it.storeId == memgineStoreId }
        val verifiedBindings = existingBindings.map { binding ->
            if (binding.poyntBusinessId != configuration.businessId || binding.poyntStoreId != storeId) {
                throw BadRequestException("Existing terminal bindings require reconciliation before catalog configuration")
            }
            val existingTerminal = terminals.singleOrNull { it.bindingTerminalId == binding.poyntTerminalId }
                ?: throw BadRequestException("Existing terminal bindings require reconciliation before catalog configuration")
            if (!existingTerminal.configurationEligible || existingTerminal.catalogId.isNullOrBlank()) {
                throw BadRequestException("Existing terminal bindings require reconciliation before catalog configuration")
            }
            val existingCatalog = verifyCatalog(configuration, existingTerminal.catalogId)
            if (existingCatalog.id != verifiedCatalog.id) {
                throw BadRequestException("Existing terminal bindings require reconciliation before catalog configuration")
            }
            VerifiedBindingSnapshot(
                binding.bindingId,
                binding.posDeviceId,
                binding.poyntTerminalId,
                binding.poyntBusinessId,
                binding.poyntStoreId,
                existingCatalog.id,
                binding.active
            )
        }

        val bindingId = try {
            sql.save(
                organizationId,
                integrationId,
                memgineStoreId,
                storeId,
                verifiedCatalog.id,
                verifiedCatalog.name,
                terminalId,
                terminal.name?.trim().takeUnless { it.isNullOrEmpty() } ?: terminalId,
                actorUserId,
                Json.encodeToString(verifiedBindings)
            )
        } catch (error: Exception) {
            throw translatePoyntAssignmentFailure(error)
        }
        return PoyntStoreTerminalAssignmentDto(bindingId)
    }

    private data class LifecycleProviderState(
        val externalCatalogId: String,
        val catalogName: String,
        val products: List<CatalogLifecyclePosProduct>,
        val evidence: JsonObject
    )

    /** Discover the actual POS assignment for every live binding at this Store.
     * The client cannot choose a different provider business, terminal or price. */
    private fun lifecycleProviderState(organizationId: String, integrationId: String, storeId: String, actorUserId: String): LifecycleProviderState {
        val config = configuration(organizationId, integrationId, actorUserId)
        val bindings = terminalBindings.list(organizationId, integrationId, actorUserId)
            .filter { it.active && it.storeId == storeId }.sortedBy { it.bindingId }
        if (bindings.isEmpty()) throw BadRequestException("This Store has no active Poynt terminal in the selected integration")
        val providerStoreId = bindings.map { it.poyntStoreId }.distinct().singleOrNull()
            ?: throw BadRequestException("Active terminal bindings refer to different Poynt Stores")
        if (bindings.any { it.poyntBusinessId != config.businessId }) throw BadRequestException("Active terminal bindings refer to a different Poynt business")
        val discovered = discoverTerminals(config, providerStoreId)
        val assigned = bindings.map { binding ->
            val terminal = discovered.singleOrNull { it.bindingTerminalId == binding.poyntTerminalId }
                ?: throw BadRequestException("An active terminal could not be verified in Poynt")
            if (!terminal.configurationEligible || terminal.catalogId.isNullOrBlank()) throw BadRequestException("An active terminal has no unique verified catalogue")
            terminal.catalogId
        }
        val externalCatalogId = assigned.distinct().singleOrNull()
            ?: throw BadRequestException("Active terminals use different Poynt catalogues. Reconcile the terminal assignments first.")
        val providerStore = Json.parseToJsonElement(get(config, transport.storeUri(config.businessId, providerStoreId))).jsonObject
        val returnedStoreId = providerStore.lifecycleString("id") ?: providerStore.lifecycleString("storeId")
        val returnedBusinessId = providerStore.lifecycleString("businessId")
        if (returnedStoreId != providerStoreId || (returnedBusinessId != null && returnedBusinessId != config.businessId)) throw BadRequestException("Poynt Store identity did not match the configured business")
        val currency = lifecycleCurrency(providerStore.lifecycleString("currency") ?: providerStore.lifecycleString("currencyCode"))
            ?: throw BadRequestException("Poynt Store currency was unavailable")
        if (currency != lifecycleCurrency(config.merchantCurrencyCode)) throw BadRequestException("Poynt Store currency does not match the Memgine integration")
        val (name, products) = parseLifecyclePoyntCatalog(
            get(config, transport.catalogFullUri(config.businessId, externalCatalogId)), externalCatalogId, config.businessId, currency
        )
        val evidence = buildJsonObject {
            put("poyntBusinessId",config.businessId); put("poyntStoreId",providerStoreId); put("catalogId",externalCatalogId)
            put("terminals", JsonArray(bindings.map { binding -> buildJsonObject {
                put("bindingId",binding.bindingId); put("posDeviceId",binding.posDeviceId); put("terminalId",binding.poyntTerminalId)
                put("poyntBusinessId",binding.poyntBusinessId); put("poyntStoreId",binding.poyntStoreId)
                put("catalogId",externalCatalogId); put("active",true)
            } }))
        }
        return LifecycleProviderState(externalCatalogId, name, products, evidence)
    }

    fun discoverLifecycleCatalog(organizationId: String, integrationId: String, storeId: String, actorUserId: String): CatalogLifecycleDiscovery = try {
        val org=validId(organizationId); val integration=validId(integrationId); val store=validId(storeId)
        val provider = lifecycleProviderState(org,integration,store,actorUserId)
        CatalogLifecycleDiscovery(integration,store,provider.externalCatalogId,provider.catalogName,provider.products.size)
    } catch (error: Exception) { throw translateCatalogLifecycleProviderFailure(error) }

    private fun buildLifecycleReview(organizationId: String, integrationId: String, catalogId: String, storeId: String, action: String, actorUserId: String): Pair<CatalogLifecycleProviderReview,LifecycleProviderState> {
        if (action !in setOf("LINK","REPLACE","RESTORE")) throw BadRequestException("Invalid provider catalogue operation")
        val database=Json.parseToJsonElement(sql.lifecycleProductReview(organizationId,catalogId,storeId,actorUserId)).jsonObject
        if (database.lifecycleString("integrationId") != integrationId) throw BadRequestException("Catalogue does not belong to the selected integration")
        val impact=database.lifecycleObject("impact")
        val selected=impact.lifecycleString("selectedCatalogId")
        if ((impact["active"] as? JsonPrimitive)?.booleanOrNull != true) throw BadRequestException("Activate the target catalogue before linking or restoring it")
        if (action=="LINK" && selected!=null || action=="REPLACE" && (selected==null || selected==catalogId) || action=="RESTORE" && selected!=null && selected!=catalogId) {
            throw BadRequestException("Operation is incompatible with the current Store catalogue selection")
        }
        val provider=lifecycleProviderState(organizationId,integrationId,storeId,actorUserId)
        if (provider.externalCatalogId != database.lifecycleString("externalCatalogId")) throw BadRequestException("The active Poynt terminals use a different catalogue. Discover the current POS catalogue first.")
        if (provider.products.isEmpty()) throw BadRequestException("The verified catalogue has no active products. Empty catalogue replacement is not supported by this reviewed workflow.")
        val token=lifecycleHash(buildJsonObject {
            put("catalogReviewToken",database.lifecycleString("catalogReviewToken") ?: throw BadRequestException("Catalogue review token missing"))
            put("action",action); put("integrationId",integrationId); put("storeId",storeId); put("catalogId",catalogId)
            put("evidence",provider.evidence); put("products",catalogLifecycleJson.encodeToJsonElement(provider.products))
        })
        return CatalogLifecycleProviderReview(action,integrationId,storeId,catalogId,database,provider.products,token) to provider
    }

    fun previewLifecycleProducts(organizationId: String, integrationId: String, catalogId: String, storeId: String, action: String, actorUserId: String): CatalogLifecycleProviderReview = try {
        buildLifecycleReview(validId(organizationId),validId(integrationId),validId(catalogId),validId(storeId),action.trim().uppercase(),actorUserId).first
    } catch (error: Exception) { throw translateCatalogLifecycleProviderFailure(error) }

    fun applyLifecycleProducts(organizationId: String, integrationId: String, catalogId: String, request: CatalogLifecycleProviderApplyRequest, actorUserId: String): JsonObject = try {
        val org=validId(organizationId); val integration=validId(integrationId); val catalog=validId(catalogId); val store=validId(request.storeId)
        val action=request.action.trim().uppercase()
        if (!request.approved || !request.providerToken.matches(Regex("^[a-f0-9]{64}$")) || !request.catalogReviewToken.matches(Regex("^[a-f0-9]{64}$")) || request.selections.size !in 1..2000) {
            throw BadRequestException("Review and explicitly approve all active POS product decisions")
        }
        val (review,provider)=buildLifecycleReview(org,integration,catalog,store,action,actorUserId)
        if (review.providerToken!=request.providerToken || review.databaseReview.lifecycleString("catalogReviewToken")!=request.catalogReviewToken) throw ConflictException("Catalogue impact or POS products changed. Generate a fresh review.")
        val selections=request.selections.associateBy { it.externalProductId to it.externalVariantId }
        val identities=provider.products.map { it.externalProductId to it.externalVariantId }.toSet()
        if (selections.size!=request.selections.size || selections.keys!=identities) throw BadRequestException("Every active POS product/variant requires exactly one reviewed decision")
        val mappings=review.databaseReview.lifecycleArray("destinationMappings").map { it.jsonObject }
            .groupBy { it.lifecycleString("externalProductId") to it.lifecycleString("externalVariantId") }
        val rows=provider.products.map { product ->
            val key=product.externalProductId to product.externalVariantId
            val selection=selections.getValue(key)
            val existing=mappings[key].orEmpty()
            if (existing.size>1) throw ConflictException("Multiple existing mappings for a destination POS product")
            val mapping=existing.singleOrNull()
            val fields=mutableMapOf<String,JsonElement>("decision" to JsonPrimitive(selection.decision))
            if (mapping!=null) {
                if (selection.decision!="KEEP" || (mapping["productActive"] as? JsonPrimitive)?.booleanOrNull!=true || selection.productId!=null || selection.productVersion!=null) throw BadRequestException("Existing destination mapping must keep its reviewed Memgine product")
                val active=(mapping["active"] as? JsonPrimitive)?.booleanOrNull==true
                if (!active && (mapping.lifecycleString("retiredBy")==null || action=="LINK")) throw BadRequestException("This inactive mapping requires an explicit catalogue restoration")
                val snapshots=mapping.lifecycleArray("snapshots").map { it.jsonObject }.filter {
                    (it["active"] as? JsonPrimitive)?.booleanOrNull==true || (it.lifecycleString("retiredBy")!=null && it.lifecycleString("retiredBy")==mapping.lifecycleString("retiredBy"))
                }
                val snapshot=snapshots.singleOrNull() ?: throw ConflictException("A reviewed destination mapping has no unique current or retired price snapshot")
                for (field in listOf("mappingId","mappingVersion","productId","productVersion")) fields[field]=mapping[field] ?: throw ConflictException("Destination mapping is incomplete")
                for (field in listOf("snapshotId","snapshotVersion")) fields[field]=snapshot[field] ?: throw ConflictException("Destination price snapshot is incomplete")
            } else when (selection.decision) {
                "CREATE" -> if (selection.productId!=null || selection.productVersion!=null) throw BadRequestException("Create decision must not select an existing Memgine product")
                "LINK" -> {
                    fields["productId"]=JsonPrimitive(validId(selection.productId ?: throw BadRequestException("Select a Memgine product")))
                    fields["productVersion"]=JsonPrimitive(selection.productVersion?.takeIf { it>0 } ?: throw BadRequestException("Memgine product version is required"))
                }
                else -> throw BadRequestException("Choose whether to create or link each new POS product")
            }
            JsonObject(catalogLifecycleJson.encodeToJsonElement(product).jsonObject+fields)
        }
        Json.parseToJsonElement(sql.applyLifecycleProductReview(org,catalog,store,action,request.catalogReviewToken,provider.evidence.toString(),JsonArray(rows).toString(),actorUserId)).jsonObject
    } catch (error: Exception) { throw translateCatalogLifecycleProviderFailure(error) }

    private fun configuration(organizationId: String, integrationId: String, actorUserId: String): PoyntCatalogConfiguration {
        val row = sql.configuration(validId(organizationId), validId(integrationId), actorUserId)
            ?: throw BadRequestException("Verified Poynt integration is not available")
        return PoyntCatalogConfiguration(row.integrationConfigurationId, row.organizationId, row.applicationId, row.providerBusinessId, null, row.credentialSecretReference, row.merchantCurrencyCode, null)
    }

    private fun get(configuration: PoyntCatalogConfiguration, uri: java.net.URI): String {
        repeat(2) { attempt ->
            val token = tokens.token(configuration)
            val response = transport.get(uri, "${token.tokenType} ${token.value}")
            if (response.statusCode in 200..299) return response.body
            if (response.statusCode == 401 && attempt == 0) {
                tokens.invalidate(configuration.integrationConfigurationId)
                return@repeat
            }
            throw BadRequestException("Poynt operational discovery failed (HTTP ${response.statusCode})")
        }
        throw BadRequestException("Poynt operational discovery was not authorized")
    }

    private fun discoverTerminals(
        configuration: PoyntCatalogConfiguration,
        poyntStoreId: String
    ): List<DiscoveredTerminal> {
        val stores = parseStores(get(configuration, transport.storesUri(configuration.businessId)))
        if (stores.none { it.id == poyntStoreId }) {
            throw BadRequestException("Poynt Store is not available for this integration")
        }
        return parseTerminals(
            get(configuration, transport.storeUri(configuration.businessId, poyntStoreId)),
            poyntStoreId
        )
    }

    private fun verifyCatalog(
        configuration: PoyntCatalogConfiguration,
        assignedCatalogId: String
    ): VerifiedCatalog {
        val expectedId = assignedCatalogId.trim().takeIf { it.isNotEmpty() }
            ?: throw BadRequestException("Poynt terminal does not have a verified catalog assignment")
        val root = try {
            Json.parseToJsonElement(
                get(configuration, transport.catalogFullUri(configuration.businessId, expectedId))
            ).jsonObject
        } catch (_: BadRequestException) {
            throw BadRequestException("Poynt terminal catalog is unavailable")
        } catch (_: Exception) {
            throw BadRequestException("Poynt terminal catalog response was invalid")
        }
        val identities = listOfNotNull(root.string("id"), root.string("catalogId")).toSet()
        if (identities.size != 1 || identities.single() != expectedId) {
            throw BadRequestException("Poynt terminal catalog identity could not be verified")
        }
        return VerifiedCatalog(expectedId, root.string("name") ?: root.string("catalogName"))
    }

    private fun parseStores(body: String): List<PoyntOperationalStoreDto> = try {
        val root = Json.parseToJsonElement(body)
        val stores = when (root) {
            is JsonArray -> root
            is JsonObject -> (root["stores"] ?: root["items"] ?: root["data"])?.jsonArray ?: throw IllegalArgumentException()
            else -> throw IllegalArgumentException()
        }
        stores.mapNotNull { element ->
            val store = element as? JsonObject ?: return@mapNotNull null
            val id = store.string("id") ?: return@mapNotNull null
            PoyntOperationalStoreDto(id, store.string("name") ?: store.string("displayName"))
        }
    } catch (_: Exception) { throw BadRequestException("Poynt stores response was invalid") }

    private fun parseTerminals(body: String, selectedStoreId: String): List<DiscoveredTerminal> = try {
        val root = Json.parseToJsonElement(body).jsonObject
        val devices = root["storeDevices"]?.jsonArray ?: root["devices"]?.jsonArray ?: throw IllegalArgumentException()
        val responseStoreId = root.string("storeId") ?: root.string("merchantStoreId")
        devices.mapNotNull { element ->
            val device = element as? JsonObject ?: return@mapNotNull null
            // PoyntCloudMessage names this field deviceId. The Poynt resource id and an
            // external terminal identifier are distinct and cannot replace it.
            val deviceId = device.string("deviceId") ?: return@mapNotNull null
            val resourceId = device.string("id")
            val externalTerminalId = device.string("externalTerminalId")
            val deviceStoreId = device.string("storeId") ?: device.string("merchantStoreId")
            val catalog = device["catalog"] as? JsonObject ?: device["productCatalog"] as? JsonObject
            val catalogIds = linkedSetOf<String>().apply {
                device.string("catalogId")?.let(::add)
                device.string("productCatalogId")?.let(::add)
                catalog?.string("id")?.let(::add)
                listOf("catalogIds", "productCatalogIds", "catalogs", "productCatalogs").forEach { key ->
                    (device[key] as? JsonArray).orEmpty().forEach { value ->
                        when (value) {
                            is JsonObject -> value.string("id")?.let(::add)
                            else -> (value as? kotlinx.serialization.json.JsonPrimitive)
                                ?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }?.let(::add)
                        }
                    }
                }
            }
            val catalogId = catalogIds.singleOrNull()
            val catalogName = device.string("catalogName") ?: catalog?.string("name")
            val reason = when {
                responseStoreId != null && responseStoreId != selectedStoreId -> "Poynt Store response did not match the selected Store"
                deviceStoreId != null && deviceStoreId != selectedStoreId -> "Poynt terminal belongs to another Poynt Store"
                catalogIds.size > 1 -> "Poynt terminal exposes multiple catalog assignments"
                catalogId.isNullOrBlank() -> "Poynt terminal catalog assignment was not returned"
                else -> null
            }
            DiscoveredTerminal(
                deviceId,
                resourceId,
                externalTerminalId,
                device.string("deviceName") ?: device.string("name") ?: device.string("displayName") ?: device.string("terminalName"),
                selectedStoreId,
                catalogId,
                catalogName,
                reason == null,
                reason
            )
        }
    } catch (_: Exception) { throw BadRequestException("Poynt terminal response was invalid") }

    private fun JsonObject.string(key: String): String? = this[key]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    private fun validId(value: String): String = value.trim().takeIf { it.isNotEmpty() && it.length <= 64 } ?: throw BadRequestException("Invalid id")

    private data class VerifiedCatalog(val id: String, val name: String?)

    @Serializable
    private data class VerifiedBindingSnapshot(
        val bindingId: String,
        val posDeviceId: String,
        val terminalId: String,
        val poyntBusinessId: String,
        val poyntStoreId: String,
        val catalogId: String,
        val active: Boolean
    )

    private data class DiscoveredTerminal(
        val bindingTerminalId: String,
        val providerResourceId: String?,
        val externalTerminalId: String?,
        val name: String?,
        val storeId: String,
        val catalogId: String?,
        val catalogName: String?,
        val configurationEligible: Boolean,
        val ineligibilityReason: String?
    ) {
        fun dto() = PoyntOperationalTerminalDto(
            bindingTerminalId,
            name,
            storeId,
            catalogId,
            catalogName,
            configurationEligible,
            ineligibilityReason
        )
    }
}


/** Translate expected assignment failures without exposing database diagnostics. */
internal fun translatePoyntAssignmentFailure(error: Exception): Exception {
    if (error is ApiException) return error
    val cause = generateSequence<Throwable>(error) { it.cause }
        .filterIsInstance<PSQLException>()
        .firstOrNull() ?: return error
    val message = cause.serverErrorMessage?.message
    return when {
        cause.sqlState == "22023" &&
            message == "Existing Poynt terminal binding requires explicit reconciliation or activation" ->
            ConflictException(
                "This terminal has a previous assignment that must be reconciled before it can be assigned to another store.",
                "POYNT_TERMINAL_RECONCILIATION_REQUIRED"
            )
        cause.sqlState == "23505" &&
            message == "Poynt terminal is already bound to another Memgine store" ->
            ConflictException("This terminal is already assigned to another store. Release it before reassigning.",
                "POYNT_TERMINAL_ALREADY_ASSIGNED")
        cause.sqlState == "23505" &&
            message == "Memgine store already has a different verified Poynt store or catalog" ->
            ConflictException("This terminal uses a different Poynt store or product catalog from the selected store.",
                "POYNT_STORE_CATALOG_MISMATCH")
        cause.sqlState == "22023" &&
            message == "Existing terminal bindings are inconsistent with the verified Poynt Store configuration" ->
            ConflictException("Existing terminal assignments do not match the verified Poynt store configuration. Refresh and review the assignments.",
                "POYNT_TERMINAL_CONFIGURATION_CONFLICT")
        cause.sqlState == "40001" ->
            ConflictException("Terminal assignments changed while they were being verified. Refresh and try again.",
                "POYNT_TERMINAL_CONFIGURATION_CHANGED")
        cause.sqlState == "23505" ->
            ConflictException("The terminal assignment conflicts with an existing configuration. Refresh and try again.",
                "POYNT_TERMINAL_ASSIGNMENT_CONFLICT")
        cause.sqlState == "42501" ->
            ForbiddenException("You do not have permission to manage terminal assignments.")
        cause.sqlState == "23503" && message == "Verified Poynt integration is required" ->
            ConflictException("The Poynt integration must be verified before assigning terminals.",
                "POYNT_INTEGRATION_NOT_VERIFIED")
        cause.sqlState == "22023" && message in setOf(
            "Verified terminal binding snapshot is required",
            "Validated Poynt store, catalog and terminal are required",
            "Memgine store does not belong to the organization"
        ) -> BadRequestException("The terminal or store selection could not be verified. Refresh and try again.")
        else -> error
    }
}
