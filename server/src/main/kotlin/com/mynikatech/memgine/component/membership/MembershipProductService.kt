package com.mynikatech.memgine.component.membership

import com.mynikatech.memgine.exception.BadRequestException
import com.mynikatech.memgine.exception.ConflictException
import com.mynikatech.memgine.exception.ForbiddenException
import com.mynikatech.memgine.exception.NotFoundException
import com.mynikatech.memgine.net.dto.*
import kotlinx.serialization.json.Json
import org.jdbi.v3.core.Jdbi
import org.postgresql.util.PSQLException
import java.time.LocalDate

class MembershipProductService(private val jdbi: Jdbi) {
    
    private val corporateAccess = CorporateMembershipAccess(jdbi)

    fun generateCorporateCode(org: String, actor: String): CorporateCodeDto =
        CorporateCodeDto(corporateAccess.generate(org, actor))

    fun corporateCode(org: String, product: String, actor: String): CorporateCodeDto =
        CorporateCodeDto(corporateAccess.view(org, product, actor))

    fun verifyCorporateCode(org: String, product: String, customer: String, code: String): Boolean =
        corporateAccess.verify(org, product, customer, code)

    fun list(organizationId: String, includeSavings: Boolean = true): List<MembershipProductDto> {
        validateId(organizationId, 64)
        val sql = jdbi.onDemand(MembershipProductSql::class.java)
        val savings = if (includeSavings) potentialSavings(sql, organizationId) else emptyMap()
        return sql.list(organizationId).map { assemble(sql, it, savings) }
    }

    fun get(organizationId: String, productId: String): MembershipProductDto {
        validateId(organizationId, 64)
        validateId(productId, 64)
        val sql = jdbi.onDemand(MembershipProductSql::class.java)
        return assemble(sql, sql.get(organizationId, productId)
            ?: throw NotFoundException("Membership product not found"), potentialSavings(sql, organizationId))
    }

    fun save(organizationId: String, request: MembershipProductWriteDto,
             create: Boolean, actorUserId: String): MembershipProductDto {
        validateId(organizationId, 64)
        validateId(request.id, 64)
        // W342: business codes are allocated and preserved by the database.
        // Caller-supplied codes remain in the DTO for compatibility only.
        if (request.membershipProductName.isBlank() || request.membershipProductName.length > 100 ||
            (request.displayName?.length ?: 0) > 100 ||
            (request.description?.length ?: 0) > 1000 ||
            (request.tier?.length ?: 0) > 50 ||
            (request.tierSequence != null && request.tierSequence < 1)) {
            throw BadRequestException("Invalid membership product fields")
        }
        validateDates(request.effectiveDate, request.expiryDate)
        if (request.plans.isEmpty() || request.benefitIds.isEmpty()) {
            throw BadRequestException("Membership requires a plan and an active Benefit")
        }
        if (request.plans.map { it.id }.distinct().size != request.plans.size ||
            request.benefitIds.distinct().size != request.benefitIds.size) {
            throw BadRequestException("Duplicate membership plan or Benefit")
        }
        val lookup = jdbi.onDemand(MembershipProductSql::class.java)
        if (!lookup.categoryExists(request.productCategoryId) ||
            !lookup.typeExists(request.productTypeId) ||
            !lookup.statusExists("MEMBERSHIP_PRODUCT", request.productStatusId)) {
            throw BadRequestException("Invalid membership category, type or status")
        }
        val isCorporate = corporateAccess.isCorporateType(request.productTypeId)
        if (!isCorporate && request.corporateAccessCode != null) {
            throw BadRequestException("Only Corporate memberships accept an access code")
        }
        if (request.corporateAccessCode != null &&
            !Regex("^[0-9]{6}$").matches(request.corporateAccessCode)) {
            throw BadRequestException("Corporate access code must contain exactly six digits")
        }
        if (isCorporate && request.corporateAccessCode == null &&
            (create || !corporateAccess.hasCode(organizationId, request.id))) {
            throw BadRequestException("Generate a Corporate access code before saving")
        }
        request.benefitIds.forEach { benefitId ->
            validateId(benefitId, 64)
            if (!lookup.activeBenefitExists(organizationId, benefitId)) {
                throw BadRequestException("Benefit does not belong to this organization or is inactive")
            }
        }
        request.plans.forEach { plan ->
            validateId(plan.id, 64)
            if (plan.subscriptionPlanName.isBlank() || plan.subscriptionPlanName.length > 100 ||
                (plan.description?.length ?: 0) > 1000 ||
                plan.subscriptionPeriod < 1 || plan.subscriptionPeriodUnit.isBlank() ||
                plan.subscriptionPeriodUnit.length > 20 ||
                !plan.price.isFinite() || plan.price < 0 || plan.price > 9999999999.99) {
                throw BadRequestException("Invalid subscription plan fields")
            }
            validateDates(plan.effectiveDate, plan.expiryDate)
            if (!lookup.currencyExists(plan.currencyId) ||
                !lookup.statusExists("SUBSCRIPTION_PLAN", plan.subscriptionPlanStatusId)) {
                throw BadRequestException("Invalid subscription plan currency or status")
            }
        }
        return try { jdbi.inTransaction<MembershipProductDto, Exception> { handle ->
            val sql = handle.attach(MembershipProductSql::class.java)
            // All membership/plan writes take the parent lock first. This also
            // protects the plan snapshot from direct database plan edits.
            if (!create && sql.lockProductForUpdate(organizationId, request.id) == null) {
                throw NotFoundException("Membership product not found")
            }
            val existing = sql.get(organizationId, request.id)
            if (create && existing != null) throw ConflictException("Membership product already exists")
            if (!create && existing == null) throw NotFoundException("Membership product not found")
            if (!create && existing!!.versionNo != request.versionNo) {
                throw ConflictException("Membership product changed since it was loaded")
            }
            val oldPlans = if (create) emptyList() else sql.plans(organizationId, request.id)
            val oldBenefits = if (create) emptyList() else sql.benefitIds(organizationId, request.id)
            val oldPlansById = oldPlans.associateBy { it.id }
            // Validate the client's original plan versions before the cascade changes them.
            request.plans.forEach { plan ->
                val old = oldPlansById[plan.id]
                if (old != null && old.versionNo != plan.versionNo) {
                    throw ConflictException("Subscription plan changed since it was loaded")
                }
            }
            val inactiveParent = request.productStatusId ==
                sql.statusId("MEMBERSHIP_PRODUCT", "INACTIVE")
            val deactivating = inactiveParent && existing != null &&
                existing.productStatusId != request.productStatusId
            val inactivePlanStatus = if (inactiveParent)
                sql.statusId("SUBSCRIPTION_PLAN", "INACTIVE") else null
            if (inactiveParent && !deactivating &&
                request.plans.any { it.subscriptionPlanStatusId != inactivePlanStatus }) {
                throw BadRequestException("Subscription plans must be inactive while their membership is inactive")
            }
            sql.save(MembershipProductSqlParams(
                organizationId, request.id, request.membershipProductCode,
                request.membershipProductName, request.displayName,
                request.productCategoryId, request.productTypeId, request.tier,
                request.tierSequence, request.description, request.productStatusId,
                request.effectiveDate, request.expiryDate, request.versionNo,
                actorUserId, create
            ))
            // Save or regenerate the Corporate Membership access code
            // within the same database transaction.
            if (isCorporate && request.corporateAccessCode != null) {
                corporateAccess.saveOnProductTransaction(
                    handle,
                    organizationId,
                    request.id,
                    actorUserId,
                    request.corporateAccessCode
                )
            }
            // The parent cascade may increment plan versions. Read the resulting
            // versions inside the same locked transaction, after validating the
            // original versions above. Do not replay active plan statuses on deactivation.
            val currentPlansById = if (inactiveParent && !create)
                sql.plans(organizationId, request.id).associateBy { it.id } else oldPlansById
            request.plans.forEach { plan ->
                val old = oldPlansById[plan.id]
                val current = currentPlansById[plan.id]
                if (old != null && current == null) {
                    throw ConflictException("Subscription plan changed since it was loaded")
                }
                sql.savePlan(SubscriptionPlanSqlParams(
                    organizationId, request.id, plan.id, plan.subscriptionPlanCode,
                    plan.subscriptionPlanName, plan.description, plan.subscriptionPeriod,
                    plan.subscriptionPeriodUnit, plan.price, plan.currencyId,
                    if (deactivating) requireNotNull(inactivePlanStatus) else plan.subscriptionPlanStatusId,
                    plan.effectiveDate, plan.expiryDate,
                    current?.versionNo ?: plan.versionNo, actorUserId, old == null,
                    plan.potentialSavingsOverride?.amountMinor, plan.potentialSavingsOverride?.currency,
                    plan.potentialSavingsOverride?.decimalPlaces
                ))
            }
            oldPlans.filter { old -> request.plans.none { it.id == old.id } }
                .forEach { sql.deletePlan(organizationId, request.id, it.id, actorUserId) }
            request.benefitIds.forEachIndexed { index, benefitId ->
                sql.assignBenefit(organizationId, request.id, benefitId, index + 1, actorUserId)
            }
            oldBenefits.filter { it !in request.benefitIds }
                .forEach { sql.deleteBenefit(organizationId, request.id, it, actorUserId) }
            assemble(sql, sql.get(organizationId, request.id)
                ?: throw NotFoundException("Membership product not found after save"), potentialSavings(sql, organizationId))
        } } catch (error: Exception) { translateDatabaseError(error) }
    }

    fun delete(organizationId: String, productId: String, actorUserId: String): DeleteMembershipProductDto {
        validateId(organizationId, 64)
        validateId(productId, 64)
        try {
            jdbi.onDemand(MembershipProductSql::class.java)
                .delete(organizationId, productId, actorUserId)
        } catch (error: Exception) {
            translateDatabaseError(error)
        }
        return DeleteMembershipProductDto(productId, true)
    }

    private fun potentialSavings(sql: MembershipProductSql, organizationId: String) =
        Json.decodeFromString<Map<String, MembershipPotentialSavingsDto>>(sql.potentialSavings(organizationId))

    private fun assemble(sql: MembershipProductSql, row: MembershipProductRowDto, savings: Map<String, MembershipPotentialSavingsDto> = emptyMap()) =
        MembershipProductDto(
            row.id, row.organizationId, row.membershipProductCode,
            row.membershipProductName, row.displayName, row.productCategoryId,
            row.productTypeId, row.tier, row.tierSequence, row.description,
            row.productStatusId, row.effectiveDate, row.expiryDate,
            sql.benefitIds(row.organizationId, row.id),
            sql.plans(row.organizationId, row.id).map { it.copy(potentialSavings = savings[it.id]) }, row.createdAt, row.createdBy,
            row.updatedAt, row.updatedBy, row.isDeleted, row.versionNo
        )

    private fun validateId(id: String, maxLength: Int) {
        if (id.isBlank() || id.length > maxLength) throw BadRequestException("Invalid id")
    }

    private fun validateDates(effective: String, expiry: String?) {
        val start = try { LocalDate.parse(effective) }
            catch (_: Exception) { throw BadRequestException("Effective date must be YYYY-MM-DD") }
        val end = try { expiry?.let { LocalDate.parse(it) } }
            catch (_: Exception) { throw BadRequestException("Expiry date must be YYYY-MM-DD") }
        if (end != null && end.isBefore(start)) {
            throw BadRequestException("Expiry date cannot precede effective date")
        }
    }

    private fun translateDatabaseError(error: Exception): Nothing {
        var cause: Throwable? = error
        while (cause != null) {
            if (cause is PSQLException) {
                when (cause.sqlState) {
                    "23505", "40001" -> throw ConflictException(
                        "Membership data changed or its code is already in use"
                    )
                    "23503", "22023" -> throw BadRequestException(
                        "Membership contains an invalid reference or value"
                    )
                    "42501" -> throw ForbiddenException(
                        "Actor cannot administer this organization"
                    )
                    "P0002" -> throw NotFoundException(
                        "Membership record not found in this organization"
                    )
                }
            }
            cause = cause.cause
        }
        throw error
    }
}
