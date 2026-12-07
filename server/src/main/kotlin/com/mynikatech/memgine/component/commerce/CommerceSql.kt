package com.mynikatech.memgine.component.commerce

import org.jdbi.v3.sqlobject.config.RegisterBeanMapper
import org.jdbi.v3.sqlobject.customizer.Bind
import org.jdbi.v3.sqlobject.statement.SqlQuery

data class CommerceIntegrationRow(
    var integrationConfigurationId: String = "",
    var integrationName: String = "",
    var providerCode: String = "",
    var integrationTypeCode: String = ""
)

data class CommercePaymentProviderRouteRow(
    var routeId: String = "",
    var organizationId: String = "",
    var storeId: String? = null,
    var sourceChannel: String = "",
    var providerCode: String = "",
    var integrationConfigurationId: String? = null,
    var enabled: Boolean = true,
    var createdAt: String = "",
    var createdBy: String = "",
    var updatedAt: String? = null,
    var updatedBy: String? = null,
    var isDeleted: Boolean = false,
    var versionNo: Int = 1
)

data class CommerceStoreCatalogSourceRow(
    var organizationId: String = "",
    var storeId: String = "",
    var integrationConfigurationId: String = "",
    var integrationName: String = "",
    var providerCode: String = "",
    var catalogId: String? = null,
    var catalogName: String? = null,
    var versionNo: Int = 0
)

data class CommerceStoreCatalogSourceCandidateRow(
    var integrationConfigurationId: String = "",
    var integrationName: String = "",
    var providerCode: String = "",
    var catalogId: String? = null,
    var catalogName: String? = null,
    var eligible: Boolean = false,
    var ineligibilityReason: String? = null
)

data class CommerceSnapshotCategoryMetadataRow(
    var snapshotId: String = "",
    var externalCategoriesJson: String? = null,
    var categoryMetadataAvailable: Boolean = false,
    var externalCatalogId: String? = null
)

data class CommerceMappingCatalogMetadataRow(
    var mappingId: String = "",
    var externalCatalogId: String? = null
)

data class CommerceProductSnapshotRow(
    var snapshotId: String = "",
    var organizationId: String = "",
    var integrationConfigurationId: String = "",
    var storeId: String? = null,
    var externalProductId: String = "",
    var externalVariantId: String? = null,
    var externalSku: String? = null,
    var productName: String = "",
    var description: String? = null,
    var currencyCode: String = "",
    var unitPriceMinorSnapshot: Long = 0,
    var active: Boolean = true,
    var sourceUpdatedAt: String? = null,
    var lastSyncedAt: String = "",
    var versionNo: Int = 1,
    var externalCatalogId: String? = null
)

data class CommerceProductMappingRow(
    var mappingId: String = "",
    var organizationId: String = "",
    var productId: String? = null,
    var integrationConfigurationId: String = "",
    var storeId: String? = null,
    var externalProductId: String = "",
    var externalVariantId: String? = null,
    var externalSku: String? = null,
    var active: Boolean = true,
    var versionNo: Int = 1,
    var externalCatalogId: String? = null
)

data class MembershipOfferApplicabilityRow(
    var applicabilityId: String = "", var offerId: String = "", var behavior: String = "",
    var targetMembershipProductId: String? = null, var targetSubscriptionPlanId: String? = null,
    var sourceMembershipProductId: String? = null, var sourceSubscriptionPlanId: String? = null,
    var adjustmentType: String = "", var percentage: Double? = null, var amountMinor: Long? = null,
    var currencyCode: String? = null, var active: Boolean = true, var versionNo: Int = 1,
    var customerApplicability: String = "ALL", var membershipTargetMode: String = "ALL_MEMBERSHIP_PRODUCTS",
    var selectedMembershipProductIds: List<String> = emptyList()
)
data class CommerceApplicabilityRow(
    var adjustmentId: String = "",
    var organizationId: String = "",
    var adjustmentType: String = "",
    var percentage: Double? = null,
    var amountMinor: Long? = null,
    var currencyCode: String? = null,
    var active: Boolean = true,
    var versionNo: Int = 1
)

interface CommerceSql {
    @SqlQuery("SELECT commerce_preview_catalog_lifecycle(:organizationId, :catalogId, :storeId, :actorUserId)::text")
    fun previewCatalogLifecycle(
        @Bind("organizationId") organizationId: String,
        @Bind("catalogId") catalogId: String,
        @Bind("storeId") storeId: String?,
        @Bind("actorUserId") actorUserId: String
    ): String

    @SqlQuery("SELECT commerce_apply_catalog_lifecycle_reviewed(:organizationId, :catalogId, :storeId, :action, :reviewToken, CAST(:verification AS jsonb), CAST(:decisions AS jsonb), :actorUserId)::text")
    fun applyCatalogLifecycle(
        @Bind("organizationId") organizationId: String,
        @Bind("catalogId") catalogId: String,
        @Bind("storeId") storeId: String?,
        @Bind("action") action: String,
        @Bind("reviewToken") reviewToken: String,
        @Bind("verification") verification: String?,
        @Bind("decisions") decisions: String?,
        @Bind("actorUserId") actorUserId: String
    ): String

    @SqlQuery("""SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'actionId', history.lifecycle_action_id, 'catalogId', history.product_catalog_id,
        'previousCatalogId', history.previous_product_catalog_id, 'storeId', history.store_id,
        'action', history.action_code, 'actorId', history.actor_id,
        'recordedAt', history.recorded_at, 'outcome', history.outcome
    ) ORDER BY history.recorded_at DESC, history.lifecycle_action_id DESC), '[]'::jsonb)::text
    FROM commerce_get_catalog_lifecycle_history(:organizationId, :catalogId,
        CAST(:before AS timestamptz), CAST(:beforeId AS uuid), :pageSize, :actorUserId) history""")
    fun catalogLifecycleHistory(
        @Bind("organizationId") organizationId: String,
        @Bind("catalogId") catalogId: String?,
        @Bind("before") before: String?,
        @Bind("beforeId") beforeId: String?,
        @Bind("pageSize") pageSize: Int,
        @Bind("actorUserId") actorUserId: String
    ): String

    @SqlQuery("SELECT mapping_id FROM commerce_get_operational_catalog_mappings(:organizationId, :integrationId, :actorUserId)")
    fun operationalCatalogMappingIds(
        @Bind("organizationId") organizationId: String,
        @Bind("integrationId") integrationId: String,
        @Bind("actorUserId") actorUserId: String
    ): List<String>

    @SqlQuery("""
        SELECT EXISTS(
            SELECT 1
            FROM integration_configurations i
            JOIN commerce_provider_catalog_configurations c
              ON c.integration_configuration_id = i.integration_configuration_id
             AND c.organization_id = i.organization_id
             AND NOT c.is_deleted
            WHERE i.organization_id = :organizationId
              AND i.integration_configuration_id = :integrationId
              AND upper(i.provider) = 'POYNT'
              AND NOT i.is_deleted
              AND c.connection_status = 'VERIFIED'
        )
    """)
    fun verifiedPoyntIntegration(
        @Bind("organizationId") organizationId: String,
        @Bind("integrationId") integrationId: String
    ): Boolean

    @SqlQuery("""SELECT * FROM commerce_prepare_internal_membership_order(
        :organizationId, :storeId, :staffId, :customerUserId, :subscriptionPlanId,
        :idempotencyKey, :actorUserId)""")
    @RegisterBeanMapper(InternalMembershipOrderRow::class)
    fun prepareInternalMembershipOrder(
        @Bind("organizationId") organizationId: String,
        @Bind("storeId") storeId: String,
        @Bind("staffId") staffId: String,
        @Bind("customerUserId") customerUserId: String,
        @Bind("subscriptionPlanId") subscriptionPlanId: String,
        @Bind("idempotencyKey") idempotencyKey: String,
        @Bind("actorUserId") actorUserId: String
    ): InternalMembershipOrderRow

    @SqlQuery("SELECT * FROM get_organization_commerce_integrations(:organizationId, :actorUserId)")
    @RegisterBeanMapper(CommerceIntegrationRow::class)
    fun integrations(
        @Bind("organizationId") organizationId: String,
        @Bind("actorUserId") actorUserId: String
    ): List<CommerceIntegrationRow>

    @SqlQuery("SELECT * FROM commerce_resolve_payment_provider_route(:organizationId, :storeId, :sourceChannel, :actorUserId)")
    @RegisterBeanMapper(CommercePaymentProviderRouteRow::class)
    fun resolvePaymentProviderRoute(
        @Bind("organizationId") organizationId: String,
        @Bind("storeId") storeId: String?,
        @Bind("sourceChannel") sourceChannel: String,
        @Bind("actorUserId") actorUserId: String
    ): CommercePaymentProviderRouteRow?

    @SqlQuery("SELECT * FROM commerce_list_payment_provider_routes(:organizationId, :storeId, :actorUserId)")
    @RegisterBeanMapper(CommercePaymentProviderRouteRow::class)
    fun paymentProviderRoutes(
        @Bind("organizationId") organizationId: String,
        @Bind("storeId") storeId: String?,
        @Bind("actorUserId") actorUserId: String
    ): List<CommercePaymentProviderRouteRow>

    @SqlQuery("SELECT commerce_save_payment_provider_route(:routeId, :organizationId, :storeId, :sourceChannel, :providerCode, :integrationConfigurationId, :enabled, :versionNo, :actorUserId, :create)")
    fun savePaymentProviderRoute(
        @Bind("routeId") routeId: String?,
        @Bind("organizationId") organizationId: String,
        @Bind("storeId") storeId: String?,
        @Bind("sourceChannel") sourceChannel: String,
        @Bind("providerCode") providerCode: String,
        @Bind("integrationConfigurationId") integrationConfigurationId: String?,
        @Bind("enabled") enabled: Boolean,
        @Bind("versionNo") versionNo: Int,
        @Bind("actorUserId") actorUserId: String,
        @Bind("create") create: Boolean
    ): String

    @SqlQuery("SELECT commerce_delete_payment_provider_route(:organizationId, :routeId, :versionNo, :actorUserId)")
    fun deletePaymentProviderRoute(
        @Bind("organizationId") organizationId: String,
        @Bind("routeId") routeId: String,
        @Bind("versionNo") versionNo: Int,
        @Bind("actorUserId") actorUserId: String
    ): Boolean

    @SqlQuery("SELECT * FROM commerce_get_store_catalog_source(:organizationId, :storeId, :actorUserId)")
    @RegisterBeanMapper(CommerceStoreCatalogSourceRow::class)
    fun storeCatalogSource(
        @Bind("organizationId") organizationId: String,
        @Bind("storeId") storeId: String,
        @Bind("actorUserId") actorUserId: String
    ): CommerceStoreCatalogSourceRow?

    @SqlQuery("SELECT * FROM commerce_list_store_catalog_source_candidates(:organizationId, :storeId, :actorUserId)")
    @RegisterBeanMapper(CommerceStoreCatalogSourceCandidateRow::class)
    fun storeCatalogSourceCandidates(
        @Bind("organizationId") organizationId: String,
        @Bind("storeId") storeId: String,
        @Bind("actorUserId") actorUserId: String
    ): List<CommerceStoreCatalogSourceCandidateRow>

    @SqlQuery("SELECT commerce_save_store_catalog_source(:organizationId, :storeId, :integrationConfigurationId, :versionNo, :actorUserId)")
    fun saveStoreCatalogSource(
        @Bind("organizationId") organizationId: String,
        @Bind("storeId") storeId: String,
        @Bind("integrationConfigurationId") integrationConfigurationId: String,
        @Bind("versionNo") versionNo: Int,
        @Bind("actorUserId") actorUserId: String
    ): String

    @SqlQuery("SELECT * FROM get_commerce_product_snapshots(:organizationId, :actorUserId)")
    @RegisterBeanMapper(CommerceProductSnapshotRow::class)
    fun snapshots(
        @Bind("organizationId") organizationId: String,
        @Bind("actorUserId") actorUserId: String
    ): List<CommerceProductSnapshotRow>

    @SqlQuery("SELECT * FROM commerce_get_manual_relink_candidates(:organizationId, :mappingId, :actorUserId, :search)")
    @RegisterBeanMapper(CommerceManualRelinkCandidateRow::class)
    fun manualRelinkCandidates(
        @Bind("organizationId") organizationId: String,
        @Bind("mappingId") mappingId: String,
        @Bind("actorUserId") actorUserId: String,
        @Bind("search") search: String
    ): List<CommerceManualRelinkCandidateRow>

    @SqlQuery("SELECT CAST(commerce_preview_bulk_product_relink(:org,:store,:integration,:catalog,:targetCatalog,CAST(:entries AS jsonb),:actor) AS text)")
    fun previewBulkProductRelink(
        @Bind("org") organizationId: String, @Bind("store") storeId: String,
        @Bind("integration") integrationId: String, @Bind("catalog") externalCatalogId: String,
        @Bind("targetCatalog") targetCatalogId: String, @Bind("entries") entries: String,
        @Bind("actor") actorUserId: String
    ): String

    @SqlQuery("SELECT CAST(commerce_confirm_bulk_product_relink(:org,:store,:integration,:catalog,:targetCatalog,CAST(:entries AS jsonb),:reason,:key,:actor) AS text)")
    fun confirmBulkProductRelink(
        @Bind("org") organizationId: String, @Bind("store") storeId: String,
        @Bind("integration") integrationId: String, @Bind("catalog") externalCatalogId: String,
        @Bind("targetCatalog") targetCatalogId: String, @Bind("entries") entries: String,
        @Bind("reason") reason: String, @Bind("key") idempotencyKey: String,
        @Bind("actor") actorUserId: String
    ): String
    
    @SqlQuery("SELECT CAST(commerce_product_details_read(:organizationId, :productId, :actorUserId) AS text)")
    fun productDetailsRead(
        @Bind("organizationId") organizationId: String,
        @Bind("productId") productId: String,
        @Bind("actorUserId") actorUserId: String
    ): String

    @SqlQuery("SELECT CAST(commerce_preview_manual_product_relink(:organizationId, :mappingId, :targetProductId, :actorUserId) AS text)")
    fun previewManualProductRelink(
        @Bind("organizationId") organizationId: String,
        @Bind("mappingId") mappingId: String,
        @Bind("targetProductId") targetProductId: String,
        @Bind("actorUserId") actorUserId: String
    ): String

    @SqlQuery("SELECT CAST(commerce_confirm_manual_product_relink(:organizationId, :mappingId, :targetProductId, :expectedMappingVersionNo, :expectedTargetProductVersionNo, :reason, :actorUserId) AS text)")
    fun confirmManualProductRelink(
        @Bind("organizationId") organizationId: String,
        @Bind("mappingId") mappingId: String,
        @Bind("targetProductId") targetProductId: String,
        @Bind("expectedMappingVersionNo") expectedMappingVersionNo: Int,
        @Bind("expectedTargetProductVersionNo") expectedTargetProductVersionNo: Int,
        @Bind("reason") reason: String,
        @Bind("actorUserId") actorUserId: String
    ): String

    // W230-B1: Fetch snapshot categories once per organization; no per-product N+1 queries.
    // Require organization-admin authorization even when called outside mappings().
    @SqlQuery("""SELECT commerce_product_snapshot_id AS "snapshotId",
                        external_categories::text AS "externalCategoriesJson",
                        category_metadata_available AS "categoryMetadataAvailable",
                        external_catalog_id AS "externalCatalogId"
                   FROM commerce_product_snapshots
                  WHERE organization_id = :organizationId
                    AND NOT is_deleted
                    AND can_administer_organization(:organizationId, :actorUserId)""")
    @RegisterBeanMapper(CommerceSnapshotCategoryMetadataRow::class)
    fun snapshotCategoryMetadata(
        @Bind("organizationId") organizationId: String,
        @Bind("actorUserId") actorUserId: String
    ): List<CommerceSnapshotCategoryMetadataRow>

    // The legacy organization-wide mapping reader does not expose catalog identity.
    // Read it from the owning mapping row, never infer it from a selected Store.
    @SqlQuery("""SELECT commerce_product_mapping_id AS "mappingId",
                        external_catalog_id AS "externalCatalogId"
                   FROM commerce_product_mappings
                  WHERE organization_id = :organizationId
                    AND NOT is_deleted
                    AND can_administer_organization(:organizationId, :actorUserId)""")
    @RegisterBeanMapper(CommerceMappingCatalogMetadataRow::class)
    fun mappingCatalogMetadata(
        @Bind("organizationId") organizationId: String,
        @Bind("actorUserId") actorUserId: String
    ): List<CommerceMappingCatalogMetadataRow>

    @SqlQuery("SELECT * FROM get_commerce_product_mappings(:organizationId, :actorUserId)")
    @RegisterBeanMapper(CommerceProductMappingRow::class)
    fun mappings(
        @Bind("organizationId") organizationId: String,
        @Bind("actorUserId") actorUserId: String
    ): List<CommerceProductMappingRow>

    /** W222 catalog-qualified reads. Unlike the legacy functions, these expose
     * external_catalog_id and never mix mappings from other Poynt catalogs.
     * Use only after migration 222 has been applied; SECURITY DEFINER authorizes reads. */
    @SqlQuery("SELECT * FROM commerce_get_catalog_product_mappings(:organizationId, :integrationId, :externalCatalogId, :actorUserId)")
    @RegisterBeanMapper(CommerceProductMappingRow::class)
    fun catalogMappings(
        @Bind("organizationId") organizationId: String,
        @Bind("integrationId") integrationId: String,
        @Bind("externalCatalogId") externalCatalogId: String,
        @Bind("actorUserId") actorUserId: String
    ): List<CommerceProductMappingRow>

    @SqlQuery("SELECT * FROM commerce_get_catalog_product_snapshots(:organizationId, :integrationId, :externalCatalogId, :actorUserId)")
    @RegisterBeanMapper(CommerceProductSnapshotRow::class)
    fun catalogSnapshots(
        @Bind("organizationId") organizationId: String,
        @Bind("integrationId") integrationId: String,
        @Bind("externalCatalogId") externalCatalogId: String,
        @Bind("actorUserId") actorUserId: String
    ): List<CommerceProductSnapshotRow>

    /** W222: only active mapped Products for the Store's currently selected
     * Poynt integration and effective catalog. No organization-wide fallback. */
    @SqlQuery("SELECT * FROM commerce_get_store_eligible_poynt_mappings(:organizationId, :storeId, :actorUserId)")
    @RegisterBeanMapper(CommerceProductMappingRow::class)
    fun storeEligiblePoyntMappings(
        @Bind("organizationId") organizationId: String,
        @Bind("storeId") storeId: String,
        @Bind("actorUserId") actorUserId: String
    ): List<CommerceProductMappingRow>

    @SqlQuery("SELECT deactivate_commerce_product_mapping(:organizationId, :mappingId, :actorUserId)")
    fun deactivateMapping(
        @Bind("organizationId") organizationId: String,
        @Bind("mappingId") mappingId: String,
        @Bind("actorUserId") actorUserId: String
    ): Boolean

    @SqlQuery("SELECT resolve_organization_product_mapping(:organizationId, :productId, :selectedMappingId, :actorUserId)")
    fun resolveProductMapping(
        @Bind("organizationId") organizationId: String,
        @Bind("productId") productId: String,
        @Bind("selectedMappingId") selectedMappingId: String,
        @Bind("actorUserId") actorUserId: String
    ): Boolean

    @SqlQuery("SELECT * FROM get_commerce_adjustment_mappings(:organizationId, :adjustmentId, :actorUserId)")
    @RegisterBeanMapper(CommerceProductMappingRow::class)
    fun adjustmentMappings(
        @Bind("organizationId") organizationId: String,
        @Bind("adjustmentId") adjustmentId: String,
        @Bind("actorUserId") actorUserId: String
    ): List<CommerceProductMappingRow>

    @SqlQuery("SELECT * FROM get_benefit_commerce_applicability(:organizationId, :benefitId, :actorUserId)")
    @RegisterBeanMapper(CommerceApplicabilityRow::class)
    fun benefitApplicability(
        @Bind("organizationId") organizationId: String,
        @Bind("benefitId") benefitId: String,
        @Bind("actorUserId") actorUserId: String
    ): CommerceApplicabilityRow?

    @SqlQuery("SELECT * FROM get_offer_commerce_applicability(:organizationId, :offerId, :actorUserId)")
    @RegisterBeanMapper(CommerceApplicabilityRow::class)
    fun offerApplicability(
        @Bind("organizationId") organizationId: String,
        @Bind("offerId") offerId: String,
        @Bind("actorUserId") actorUserId: String
    ): CommerceApplicabilityRow?

    @SqlQuery("SELECT * FROM get_membership_offer_applicability(:organizationId, :offerId, :actorUserId)")
    @RegisterBeanMapper(MembershipOfferApplicabilityRow::class)
    fun membershipOfferApplicability(@Bind("organizationId") organizationId: String, @Bind("offerId") offerId: String, @Bind("actorUserId") actorUserId: String): MembershipOfferApplicabilityRow?

    @SqlQuery("""SELECT save_membership_offer_applicability(:organizationId, :offerId, :behavior, :targetMembershipProductId, :targetSubscriptionPlanId, :sourceMembershipProductId, :sourceSubscriptionPlanId, :adjustmentType, CAST(:percentage AS numeric), :amountMinor, :currencyCode, :active, :customerApplicability, :membershipTargetMode, :selectedMembershipProductIds, :actorUserId)""")
    fun saveMembershipOfferApplicability(
        @Bind("organizationId") organizationId: String, @Bind("offerId") offerId: String,
        @Bind("behavior") behavior: String, @Bind("targetMembershipProductId") targetMembershipProductId: String?,
        @Bind("targetSubscriptionPlanId") targetSubscriptionPlanId: String?, @Bind("sourceMembershipProductId") sourceMembershipProductId: String?,
        @Bind("sourceSubscriptionPlanId") sourceSubscriptionPlanId: String?, @Bind("adjustmentType") adjustmentType: String,
        @Bind("percentage") percentage: Double?, @Bind("amountMinor") amountMinor: Long?, @Bind("currencyCode") currencyCode: String?,
        @Bind("active") active: Boolean, @Bind("customerApplicability") customerApplicability: String,
        @Bind("membershipTargetMode") membershipTargetMode: String, @Bind("selectedMembershipProductIds") selectedMembershipProductIds: Array<String>, @Bind("actorUserId") actorUserId: String
    ): String

    @SqlQuery("SELECT deactivate_offer_commerce_applicability(:organizationId, :offerId, :actorUserId)")
    fun deactivateOfferApplicability(
        @Bind("organizationId") organizationId: String,
        @Bind("offerId") offerId: String,
        @Bind("actorUserId") actorUserId: String
    ): Boolean

    @SqlQuery("SELECT deactivate_membership_offer_applicability(:organizationId, :offerId, :actorUserId)")
    fun deactivateMembershipOfferApplicability(
        @Bind("organizationId") organizationId: String,
        @Bind("offerId") offerId: String,
        @Bind("actorUserId") actorUserId: String
    ): Boolean
    @SqlQuery("""SELECT save_commerce_product_snapshot(
        :organizationId, :integrationConfigurationId, :storeId, :externalProductId,
        :externalVariantId, :externalSku, :productName, :description, :currencyCode,
        :unitPriceMinorSnapshot, :active, CAST(:sourceUpdatedAt AS timestamptz), :actorUserId)""")
    fun saveSnapshot(
        @Bind("organizationId") organizationId: String,
        @Bind("integrationConfigurationId") integrationConfigurationId: String,
        @Bind("storeId") storeId: String?,
        @Bind("externalProductId") externalProductId: String,
        @Bind("externalVariantId") externalVariantId: String?,
        @Bind("externalSku") externalSku: String?,
        @Bind("productName") productName: String,
        @Bind("description") description: String?,
        @Bind("currencyCode") currencyCode: String,
        @Bind("unitPriceMinorSnapshot") unitPriceMinorSnapshot: Long,
        @Bind("active") active: Boolean,
        @Bind("sourceUpdatedAt") sourceUpdatedAt: String?,
        @Bind("actorUserId") actorUserId: String
    ): String

    /** Catalog-qualified snapshot persistence through the W222 stored function.
     * No direct table writes; database authorization and identity validation remain authoritative. */
    @SqlQuery("""SELECT save_commerce_product_snapshot(
        :organizationId, :integrationConfigurationId, :storeId, :externalCatalogId,
        :mappingId, :externalProductId, :externalVariantId, :externalSku,
        :productName, :description, :currencyCode, :unitPriceMinorSnapshot,
        :active, CAST(:sourceUpdatedAt AS timestamptz), :actorUserId)""")
    fun saveCatalogQualifiedSnapshot(
        @Bind("organizationId") organizationId: String,
        @Bind("integrationConfigurationId") integrationConfigurationId: String,
        @Bind("storeId") storeId: String,
        @Bind("externalCatalogId") externalCatalogId: String,
        @Bind("mappingId") mappingId: String,
        @Bind("externalProductId") externalProductId: String,
        @Bind("externalVariantId") externalVariantId: String?,
        @Bind("externalSku") externalSku: String?,
        @Bind("productName") productName: String,
        @Bind("description") description: String?,
        @Bind("currencyCode") currencyCode: String,
        @Bind("unitPriceMinorSnapshot") unitPriceMinorSnapshot: Long,
        @Bind("active") active: Boolean,
        @Bind("sourceUpdatedAt") sourceUpdatedAt: String?,
        @Bind("actorUserId") actorUserId: String
    ): String

    @SqlQuery("""SELECT save_commerce_product_mapping(
        :organizationId, :integrationConfigurationId, :storeId, :externalProductId,
        :externalVariantId, :externalSku, :active, :actorUserId)""")
    fun saveMapping(
        @Bind("organizationId") organizationId: String,
        @Bind("integrationConfigurationId") integrationConfigurationId: String,
        @Bind("storeId") storeId: String?,
        @Bind("externalProductId") externalProductId: String,
        @Bind("externalVariantId") externalVariantId: String?,
        @Bind("externalSku") externalSku: String?,
        @Bind("active") active: Boolean,
        @Bind("actorUserId") actorUserId: String
    ): String

    @SqlQuery("""SELECT save_benefit_commerce_applicability(
        :organizationId, :entityId, :adjustmentType, CAST(:percentage AS numeric),
        :amountMinor, :currencyCode, :active, :mappingIds, :actorUserId)""")
    fun saveBenefitApplicability(
        @Bind("organizationId") organizationId: String,
        @Bind("entityId") entityId: String,
        @Bind("adjustmentType") adjustmentType: String,
        @Bind("percentage") percentage: Double?,
        @Bind("amountMinor") amountMinor: Long?,
        @Bind("currencyCode") currencyCode: String?,
        @Bind("active") active: Boolean,
        @Bind("mappingIds") mappingIds: Array<String>,
        @Bind("actorUserId") actorUserId: String
    ): String

    @SqlQuery("""SELECT save_offer_commerce_applicability(
        :organizationId, :entityId, :adjustmentType, CAST(:percentage AS numeric),
        :amountMinor, :currencyCode, :active, :mappingIds, :actorUserId)""")
    fun saveOfferApplicability(
        @Bind("organizationId") organizationId: String,
        @Bind("entityId") entityId: String,
        @Bind("adjustmentType") adjustmentType: String,
        @Bind("percentage") percentage: Double?,
        @Bind("amountMinor") amountMinor: Long?,
        @Bind("currencyCode") currencyCode: String?,
        @Bind("active") active: Boolean,
        @Bind("mappingIds") mappingIds: Array<String>,
        @Bind("actorUserId") actorUserId: String
    ): String
    @SqlQuery("SELECT commerce_save_catalog_configuration(:organizationId,:integrationId,:applicationId,:businessId,:providerStoreId,:secretReference,:currencyCode,:actorUserId)")
    fun saveCatalogConfiguration(@Bind("organizationId") organizationId:String,@Bind("integrationId") integrationId:String,@Bind("applicationId") applicationId:String,@Bind("businessId") businessId:String,@Bind("providerStoreId") providerStoreId:String?,@Bind("secretReference") secretReference:String,@Bind("currencyCode") currencyCode:String,@Bind("actorUserId") actorUserId:String):Boolean
    @SqlQuery("SELECT commerce_record_catalog_sync(:organizationId,:integrationId,:storeId,:incremental,:status,:errorCode,:errorMessage,:actorUserId)")
    fun recordCatalogSync(@Bind("organizationId") organizationId:String,@Bind("integrationId") integrationId:String,@Bind("storeId") storeId:String?,@Bind("incremental") incremental:Boolean,@Bind("status") status:String,@Bind("errorCode") errorCode:String?,@Bind("errorMessage") errorMessage:String?,@Bind("actorUserId") actorUserId:String):Boolean
    @SqlQuery("SELECT commerce_create_transaction(:organizationId, :storeId, :customerUserId, :subscriptionId, :integrationConfigurationId, :sourceChannel, :idempotencyKey, :actorUserId)")
    fun createTransaction(@Bind("organizationId") organizationId: String, @Bind("storeId") storeId: String?, @Bind("customerUserId") customerUserId: String?, @Bind("subscriptionId") subscriptionId: String?, @Bind("integrationConfigurationId") integrationConfigurationId: String?, @Bind("sourceChannel") sourceChannel: String, @Bind("idempotencyKey") idempotencyKey: String, @Bind("actorUserId") actorUserId: String): String
    @SqlQuery("SELECT commerce_add_external_product_line(:transactionId, :mappingId, :quantity, :description, :actorUserId)")
    fun addExternalProductLine(@Bind("transactionId") transactionId: String, @Bind("mappingId") mappingId: String, @Bind("quantity") quantity: Int, @Bind("description") description: String, @Bind("actorUserId") actorUserId: String): String
    @SqlQuery("SELECT commerce_add_membership_line(:transactionId, :planId, :quantity, :actorUserId)")
    fun addMembershipLine(@Bind("transactionId") transactionId: String, @Bind("planId") planId: String, @Bind("quantity") quantity: Int, @Bind("actorUserId") actorUserId: String): String
    @SqlQuery("SELECT commerce_attach_redemption(:transactionId, :redemptionTransactionId, :actorUserId)")
    fun attachRedemption(@Bind("transactionId") transactionId: String, @Bind("redemptionTransactionId") redemptionTransactionId: String, @Bind("actorUserId") actorUserId: String): String
    @SqlQuery("SELECT commerce_materialize_adjustment(:transactionId, :sourceType, :sourceId, :targetLineId, :actorUserId)")
    fun materializeAdjustment(@Bind("transactionId") transactionId: String, @Bind("sourceType") sourceType: String, @Bind("sourceId") sourceId: String, @Bind("targetLineId") targetLineId: String?, @Bind("actorUserId") actorUserId: String): String
    @SqlQuery("SELECT commerce_mark_ready(:transactionId, :actorUserId)")
    fun markReady(@Bind("transactionId") transactionId: String, @Bind("actorUserId") actorUserId: String): Boolean
    @SqlQuery("""SELECT commerce_persist_provider_order(
        :transactionId, :providerOrderId, CAST(:linePricesJson AS jsonb), :subtotalMinor,
        :adjustmentTotalMinor, :taxTotalMinor, :totalMinor, :currencyCode, :actorUserId)""")
    fun persistProviderOrder(
        @Bind("transactionId") transactionId: String,
        @Bind("providerOrderId") providerOrderId: String,
        @Bind("linePricesJson") linePricesJson: String,
        @Bind("subtotalMinor") subtotalMinor: Long,
        @Bind("adjustmentTotalMinor") adjustmentTotalMinor: Long,
        @Bind("taxTotalMinor") taxTotalMinor: Long,
        @Bind("totalMinor") totalMinor: Long,
        @Bind("currencyCode") currencyCode: String,
        @Bind("actorUserId") actorUserId: String
    ): Boolean
    @SqlQuery("""SELECT commerce_persist_materialized_provider_order(
        :transactionId, :providerOrderId, CAST(:linePricesJson AS jsonb), CAST(:adjustmentsJson AS jsonb),
        :subtotalMinor, :adjustmentTotalMinor, :taxTotalMinor, :totalMinor, :currencyCode, :actorUserId)""")
    fun persistMaterializedProviderOrder(
        @Bind("transactionId") transactionId: String,
        @Bind("providerOrderId") providerOrderId: String,
        @Bind("linePricesJson") linePricesJson: String,
        @Bind("adjustmentsJson") adjustmentsJson: String,
        @Bind("subtotalMinor") subtotalMinor: Long,
        @Bind("adjustmentTotalMinor") adjustmentTotalMinor: Long,
        @Bind("taxTotalMinor") taxTotalMinor: Long,
        @Bind("totalMinor") totalMinor: Long,
        @Bind("currencyCode") currencyCode: String,
        @Bind("actorUserId") actorUserId: String
    ): Boolean
    @SqlQuery(
        "SELECT commerce_start_terminal_payment(:organizationId, :transactionId, :actorUserId)"
    )
    fun startTerminalPayment(
        @Bind("organizationId") organizationId: String,
        @Bind("transactionId") transactionId: String,
        @Bind("actorUserId") actorUserId: String
    ): Boolean
    @SqlQuery(
        """
        SELECT commerce_record_terminal_payment_result(
            :organizationId,
            :transactionId,
            :providerTransactionId,
            :providerStatus,
            :amountMinor,
            :currencyCode,
            :failureCode,
            :failureMessage,
            :actorUserId
        )
        """
    )
    fun recordTerminalPaymentResult(
        @Bind("organizationId") organizationId: String,
        @Bind("transactionId") transactionId: String,
        @Bind("providerTransactionId") providerTransactionId: String?,
        @Bind("providerStatus") providerStatus: String,
        @Bind("amountMinor") amountMinor: Long,
        @Bind("currencyCode") currencyCode: String,
        @Bind("failureCode") failureCode: String?,
        @Bind("failureMessage") failureMessage: String?,
        @Bind("actorUserId") actorUserId: String
    ): Boolean
    @SqlQuery("SELECT * FROM commerce_begin_remote_terminal_payment(:organizationId,:transactionId,:posDeviceId,:referenceId,:actorUserId)")
    @RegisterBeanMapper(CommerceRemotePaymentStartRow::class)
    fun beginRemoteTerminalPayment(@Bind("organizationId") organizationId:String,@Bind("transactionId") transactionId:String,@Bind("posDeviceId") posDeviceId:String,@Bind("referenceId") referenceId:String,@Bind("actorUserId") actorUserId:String): CommerceRemotePaymentStartRow
    @SqlQuery("SELECT * FROM commerce_get_active_remote_terminal_payment_attempt(:organizationId,:transactionId,:actorUserId)")
    @RegisterBeanMapper(CommerceRemotePaymentAttemptRow::class)
    fun activeRemoteTerminalPaymentAttempt(@Bind("organizationId") organizationId:String,@Bind("transactionId") transactionId:String,@Bind("actorUserId") actorUserId:String): CommerceRemotePaymentAttemptRow?
    @SqlQuery("SELECT commerce_get_remote_terminal_payment_attempt_state(:organizationId,:transactionId,:referenceId,:actorUserId)")
    fun remoteTerminalPaymentAttemptState(@Bind("organizationId") organizationId:String,@Bind("transactionId") transactionId:String,@Bind("referenceId") referenceId:String,@Bind("actorUserId") actorUserId:String): String
    @SqlQuery("SELECT commerce_mark_remote_payment_dispatched(:referenceId)")
    fun markRemotePaymentDispatched(@Bind("referenceId") referenceId:String): Boolean
    @SqlQuery("SELECT commerce_record_remote_payment_callback(:referenceId,:callbackStatus,:providerTransactionId,:transactionStatus,:amountMinor,:currencyCode,:providerBusinessId,:providerStoreId)")
    fun recordRemotePaymentCallback(@Bind("referenceId") referenceId:String,@Bind("callbackStatus") callbackStatus:String,@Bind("providerTransactionId") providerTransactionId:String?,@Bind("transactionStatus") transactionStatus:String?,@Bind("amountMinor") amountMinor:Long?,@Bind("currencyCode") currencyCode:String?,@Bind("providerBusinessId") providerBusinessId:String?,@Bind("providerStoreId") providerStoreId:String?): Boolean
    @SqlQuery("SELECT commerce_record_remote_payment_callback_detail(:referenceId,:callbackStatus,:providerTransactionId,:transactionStatus,:amountMinor,:currencyCode,:providerBusinessId,:providerStoreId,:failureCode,:failureMessage)")
    fun recordRemotePaymentCallbackDetail(@Bind("referenceId") referenceId:String,@Bind("callbackStatus") callbackStatus:String,@Bind("providerTransactionId") providerTransactionId:String?,@Bind("transactionStatus") transactionStatus:String?,@Bind("amountMinor") amountMinor:Long?,@Bind("currencyCode") currencyCode:String?,@Bind("providerBusinessId") providerBusinessId:String?,@Bind("providerStoreId") providerStoreId:String?,@Bind("failureCode") failureCode:String?,@Bind("failureMessage") failureMessage:String?): Boolean
    @SqlQuery("SELECT * FROM commerce_get_transaction(:organizationId, :transactionId, :actorUserId)") @RegisterBeanMapper(CommerceTransactionRow::class)
    fun transaction(@Bind("organizationId") organizationId: String, @Bind("transactionId") transactionId: String, @Bind("actorUserId") actorUserId: String): CommerceTransactionRow?
    @SqlQuery("SELECT * FROM commerce_get_transaction_lines(:organizationId, :transactionId, :actorUserId)") @RegisterBeanMapper(CommerceTransactionLineRow::class)
    fun transactionLines(@Bind("organizationId") organizationId: String, @Bind("transactionId") transactionId: String, @Bind("actorUserId") actorUserId: String): List<CommerceTransactionLineRow>
    @SqlQuery("SELECT * FROM commerce_get_transaction_adjustments(:organizationId, :transactionId, :actorUserId)") @RegisterBeanMapper(CommerceTransactionAdjustmentRow::class)
    fun transactionAdjustments(@Bind("organizationId") organizationId: String, @Bind("transactionId") transactionId: String, @Bind("actorUserId") actorUserId: String): List<CommerceTransactionAdjustmentRow>
    @SqlQuery("SELECT * FROM commerce_get_transaction_redemptions(:organizationId, :transactionId, :actorUserId)") @RegisterBeanMapper(CommerceTransactionRedemptionRow::class)
    fun transactionRedemptions(@Bind("organizationId") organizationId: String, @Bind("transactionId") transactionId: String, @Bind("actorUserId") actorUserId: String): List<CommerceTransactionRedemptionRow>
    @SqlQuery("SELECT commerce_record_provider_result(:transactionId, :providerStatus, :providerOrderId, :providerTransactionId, :subtotalMinor, :adjustmentTotalMinor, :taxTotalMinor, :totalMinor, :currencyCode, :failureCode, :failureMessage, :actorUserId)")
    fun recordProviderResult(@Bind("transactionId") transactionId: String, @Bind("providerStatus") providerStatus: String, @Bind("providerOrderId") providerOrderId: String?, @Bind("providerTransactionId") providerTransactionId: String?, @Bind("subtotalMinor") subtotalMinor: Long?, @Bind("adjustmentTotalMinor") adjustmentTotalMinor: Long?, @Bind("taxTotalMinor") taxTotalMinor: Long?, @Bind("totalMinor") totalMinor: Long?, @Bind("currencyCode") currencyCode: String?, @Bind("failureCode") failureCode: String?, @Bind("failureMessage") failureMessage: String?, @Bind("actorUserId") actorUserId: String): Boolean
    @SqlQuery("SELECT commerce_mark_fulfillment_pending(:transactionId, :actorUserId)")
    fun markFulfillmentPending(@Bind("transactionId") transactionId: String, @Bind("actorUserId") actorUserId: String): Boolean
    @SqlQuery("SELECT commerce_complete_fulfillment(:transactionId, :actorUserId)")
    fun completeFulfillment(@Bind("transactionId") transactionId: String, @Bind("actorUserId") actorUserId: String): Boolean
}

data class CommerceTransactionRow(
    var transactionId: String = "", var organizationId: String = "", var storeId: String? = null,
    var customerUserId: String? = null, var subscriptionId: String? = null, var integrationConfigurationId: String? = null,
    var sourceChannel: String = "", var status: String = "", var currencyCode: String? = null,
    var subtotalMinor: Long? = null, var adjustmentTotalMinor: Long? = null, var taxTotalMinor: Long? = null,
    var totalMinor: Long? = null, var providerOrderId: String? = null, var providerTransactionId: String? = null,
    var idempotencyKey: String = "", var failureCode: String? = null, var failureMessage: String? = null,
    var createdAt: String = "", var updatedAt: String = "", var completedAt: String? = null, var versionNo: Int = 1
)
data class CommerceTransactionLineRow(
    var lineId: String = "", var transactionId: String = "", var lineType: String = "", var sourceEntityType: String? = null, var sourceEntityId: String? = null,
    var productMappingId: String? = null, var subscriptionPlanId: String? = null, var externalProductId: String? = null, var externalVariantId: String? = null,
    var description: String = "", var quantity: Int = 1, var unitPriceMinorSnapshot: Long? = null, var unitPriceMinorAuthoritative: Long? = null,
    var lineSubtotalMinor: Long? = null, var currencyCode: String? = null, var priceSource: String = "", var metadataJson: String? = null, var versionNo: Int = 1
)
data class CommerceTransactionAdjustmentRow(
    var adjustmentId: String = "", var transactionId: String = "", var targetLineId: String? = null, var commerceAdjustmentId: String = "", var sourceType: String = "", var sourceId: String = "", var adjustmentType: String = "",
    var percentage: Double? = null, var requestedAmountMinor: Long? = null, var appliedAmountMinor: Long? = null, var currencyCode: String? = null, var status: String = "", var versionNo: Int = 1
)
data class CommerceTransactionRedemptionRow(var associationId: String = "", var transactionId: String = "", var redemptionTransactionId: String = "", var redemptionStatus: String = "", var versionNo: Int = 1)

// Phase 3D-A remote terminal bridge rows.
data class CommerceRemotePaymentAttemptRow(
    var providerReferenceId: String = "",
    var providerStatus: String = ""
)

data class CommerceRemotePaymentStartRow(
    var alreadyDispatched: Boolean = false, var integrationConfigurationId: String = "",
    var providerOrderId: String = "", var amountMinor: Long = 0, var currencyCode: String = "",
    var providerBusinessId: String = "", var providerStoreId: String = "", var providerDeviceId: String = "", var providerReferenceId: String = ""
)

data class InternalMembershipOrderRow(
    var commerceTransactionId: String = "",
    var providerOrderId: String = "",
    var amountMinor: Long = 0,
    var currencyCode: String = "",
    var status: String = ""
)
