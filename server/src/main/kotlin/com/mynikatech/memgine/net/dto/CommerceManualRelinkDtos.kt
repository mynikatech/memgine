package com.mynikatech.memgine.net.dto

import kotlinx.serialization.Serializable

@Serializable
data class CommerceManualRelinkPreviewRequestDto(val targetProductId: String)

@Serializable
data class CommerceManualRelinkConfirmRequestDto(
    val targetProductId: String,
    val expectedMappingVersionNo: Int,
    val expectedTargetProductVersionNo: Int,
    val reason: String
)

@Serializable
data class CommerceBulkRelinkEntryDto(
    val mappingId: String,
    val targetProductId: String,
    val expectedMappingVersionNo: Int? = null,
    val expectedTargetProductVersionNo: Int? = null,
    val benefitCount: Int? = null,
    val offerCount: Int? = null
)

@Serializable
data class CommerceBulkRelinkRequestDto(
    val storeId: String,
    val integrationConfigurationId: String,
    val externalCatalogId: String,
    val targetCatalogId: String,
    val entries: List<CommerceBulkRelinkEntryDto>,
    val approved: Boolean = false,
    val reason: String = "",
    val idempotencyKey: String = ""
)
