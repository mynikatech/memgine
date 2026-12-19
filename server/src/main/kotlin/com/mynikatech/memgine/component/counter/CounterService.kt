package com.mynikatech.memgine.component.counter

import com.mynikatech.memgine.exception.ApiException
import com.mynikatech.memgine.exception.BadRequestException
import com.mynikatech.memgine.exception.ConflictException
import com.mynikatech.memgine.exception.ForbiddenException
import com.mynikatech.memgine.exception.NotFoundException
import com.mynikatech.memgine.component.otp.BusinessOtpContextRow
import com.mynikatech.memgine.component.otp.BusinessOtpService
import com.mynikatech.memgine.component.otp.OtpPurpose
import com.mynikatech.memgine.component.otp.OtpRequestResult
import com.mynikatech.memgine.component.commerce.CounterCommercePaymentService
import com.mynikatech.memgine.component.notification.NotificationDispatchService
import com.mynikatech.memgine.component.payment.PaymentService
import com.mynikatech.memgine.component.redemption.RedemptionService
import com.mynikatech.memgine.net.dto.*
import kotlinx.serialization.json.Json
import kotlinx.serialization.encodeToString
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import io.ktor.http.HttpStatusCode
import com.mynikatech.memgine.security.AuthenticatedPrincipal
import com.mynikatech.memgine.security.PhoneNormalizer
import com.mynikatech.memgine.component.customer.CustomerService
import org.jdbi.v3.core.Jdbi
import org.postgresql.util.PSQLException
import java.time.LocalDate
import java.time.format.DateTimeParseException
import kotlinx.serialization.json.contentOrNull

class CounterService(
    private val jdbi: Jdbi,
    private val businessOtp: BusinessOtpService,
    private val payments: PaymentService,
    private val counterCommercePayments: CounterCommercePaymentService,
    private val redemptions: RedemptionService,
    private val phoneNormalizer: PhoneNormalizer = PhoneNormalizer(),
    private val customerService: CustomerService,
private val notificationDispatch: NotificationDispatchService? = null
) {
    private fun sql(): CounterSql = jdbi.onDemand(CounterSql::class.java)

    private fun id(value: String, name: String) {
        if (value.isBlank() || value.length > 40) throw BadRequestException("Invalid $name")
    }

    private fun authorize(organizationId: String, storeId: String, staffId: String, principal: AuthenticatedPrincipal) {
        id(organizationId, "organization id")
        id(storeId, "store id")
        id(staffId, "staff id")
        principal.posContext?.let { context ->
            if (context.organizationId != organizationId || context.storeId != storeId || context.staffId != staffId) {
                throw ForbiddenException("Fixed POS context does not match this Counter operation")
            }
        }
        if (!sql().canOperate(organizationId, storeId, staffId, principal.userId)) {
            throw ForbiddenException("Staff is not active at this store")
        }
    }

    fun orderStores(org: String, principal: AuthenticatedPrincipal): JsonArray {
        id(org, "organization id")
        val fixed = principal.posContext
        if (fixed != null && fixed.organizationId != org) throw ForbiddenException("Fixed POS context does not match this business")
        return Json.parseToJsonElement(sql().orderStores(org, principal.userId, fixed?.staffId, fixed?.storeId)).jsonArray
    }

    fun verifyPickup(org: String, store: String, staff: String, credential: String, principal: AuthenticatedPrincipal): CounterPickupLookupResult {
        authorize(org, store, staff, principal)
        val hash = counterPickupDigest(credential) ?: return CounterPickupLookupResult("INVALID")
        val result = try {
            sql().verifyPickup(org, store, staff, principal.userId, hash)
        } catch (_: Exception) {
            // Driver exceptions can include bound parameters. Do not attach the cause to the public error or logs.
            throw ApiException(HttpStatusCode.ServiceUnavailable, "PICKUP_VERIFICATION_UNAVAILABLE", "Pickup verification is temporarily unavailable")
        }
        return pickupLookupResult(result, "VERIFIED")
    }

    fun authorizePickupCode(org: String, store: String, staff: String, code: String, expectedOrderId: String?,
        principal: AuthenticatedPrincipal): CounterPickupLookupResult {
        authorize(org, store, staff, principal)
        if (!code.matches(Regex("[0-9]{6}"))) throw BadRequestException("Enter a six-digit Pickup Code")
        val result = try {
            val (current, previous) = PickupCodeSecurity.digests(org, store, code)
            sql().authorizePickupCode(org, store, staff, principal.userId, current, previous, expectedOrderId)
        } catch (error: kotlin.coroutines.cancellation.CancellationException) {
            throw error
        } catch (_: Exception) {
            throw ApiException(HttpStatusCode.ServiceUnavailable, "PICKUP_CODE_UNAVAILABLE",
                "Pickup Code verification is temporarily unavailable")
        }
        return pickupLookupResult(result, "VERIFIED")
    }

    fun pickupOrderReference(org: String, store: String, staff: String, reference: String, principal: AuthenticatedPrincipal): CounterPickupLookupResult {
        authorize(org, store, staff, principal)
        val validReference = counterPickupOrderReference(reference) ?: throw BadRequestException("Enter an order reference")
        return pickupLookupResult(sql().pickupOrderReference(org, store, staff, principal.userId, validReference), "LOCATED")
    }


    private fun pickupLookupResult(raw: String, successCode: String): CounterPickupLookupResult {
        val result = Json.parseToJsonElement(raw).jsonObject
        val code = result.getValue("code").jsonPrimitive.content

        if (code == "FORBIDDEN") {
            throw ForbiddenException("Order access is unavailable for this Store")
        }

        val canReturnOrder =
            code == successCode ||
            (successCode == "VERIFIED" && code == "ALREADY_VERIFIED")

        return CounterPickupLookupResult(
            code,
            if (canReturnOrder) result["orderId"]?.jsonPrimitive?.content else null,
            if (canReturnOrder) result["transactionId"]?.jsonPrimitive?.content else null,
            if (canReturnOrder) result["transactionNumber"]?.jsonPrimitive?.content else null,
            if (canReturnOrder) result["status"]?.jsonPrimitive?.content else null,
            if (canReturnOrder) result["expiresAt"]?.jsonPrimitive?.content else null
        )
    }


    fun orders(org: String, store: String, staff: String, status: String?, search: String?, pickupDay: String?,
        limit: Int?, offset: Int?, principal: AuthenticatedPrincipal, expectedOrderId: String? = null
    ): JsonObject {
        val filter = status ?: "ACTIVE"
        if (filter !in setOf("ACTIVE", "ALL", "PLACED", "PREPARING", "READY", "FULFILLED", "CANCEL_REQUESTED", "CANCELLED")) {
            throw BadRequestException("Invalid order status")
        }
        val reference = search?.trim()?.takeIf { it.isNotEmpty() }
        if (reference != null && (reference.length > 64 || reference.any { it.isISOControl() })) {
            throw BadRequestException("Invalid order reference")
        }
        val pickup = pickupDay?.let {
            val date = try { LocalDate.parse(it) } catch (_: DateTimeParseException) { throw BadRequestException("Invalid pickup date") }
            if (date.year !in 1..9999) throw BadRequestException("Invalid pickup date")
            date
        }
        if (expectedOrderId != null) {
            if (expectedOrderId.isBlank() || expectedOrderId.length > 64 || expectedOrderId.any { it.isISOControl() }) {
                throw BadRequestException("Invalid order id")
            }
            if (reference == null) throw BadRequestException("Enter a customer name or phone number")
            // The existing SQL accepts an exact order ID. Do not return any
            // other order when the staff-assisted verification popup searches.
            return readOrders(org, store, staff, principal, expectedOrderId, null, reference, null, 1, 0)
        }
        return readOrders(org, store, staff, principal, null, filter.takeUnless { it == "ALL" }, reference, pickup,
            (limit ?: 25).coerceIn(1, 50), (offset ?: 0).coerceIn(0, 5000))
    }

    fun order(org: String, store: String, staff: String, orderId: String, principal: AuthenticatedPrincipal): JsonObject {
        if (orderId.isBlank() || orderId.length > 64) throw BadRequestException("Invalid order id")
        authorize(org, store, staff, principal)
        val order = sql().orderLifecycle(org, store, staff, principal.userId, orderId)
            ?: throw NotFoundException("Order not found at this Store")
        val extension = sql().collectionExtension(org, store, staff, principal.userId, orderId)
        val detail = Json.parseToJsonElement(order).jsonObject
        // Reuse the authorized 347 read with an exact order ID. The search term
        // activates its existing masked projection; no raw credential is returned.
        val lifecycle = detail["lifecycle"] as? JsonObject
        val masked = if (lifecycle?.get("canAuthorizeCollection")?.jsonPrimitive?.contentOrNull == "true") {
            readOrders(org, store, staff, principal, orderId, null, orderId, null, 1, 0)
                .get("orders")?.jsonArray?.firstOrNull()?.jsonObject
        } else null
        val display = listOf("customerPhoneLast4", "membershipNumberLast4")
            .mapNotNull { key -> masked?.get(key)?.let { key to it } }.toMap()
        return JsonObject(detail + display + ("collectionExtension" to (extension?.let { Json.parseToJsonElement(it) } ?: kotlinx.serialization.json.JsonNull)))
    }

    fun changeCollectionExtension(org: String, store: String, staff: String, order: String, request: CounterCollectionExtensionRequest, principal: AuthenticatedPrincipal): CounterOrderActionResult {
        authorize(org, store, staff, principal)
        id(order, "order id")
        if (request.version < 1 || request.action !in setOf("APPROVE", "REJECT", "EXTEND")) throw BadRequestException("Invalid extension request")
        if (request.action != "APPROVE" && request.reason?.trim()?.length !in 5..500) throw BadRequestException("Enter a reason of 5 to 500 characters")
        if (request.action != "EXTEND" && request.requestId.isNullOrBlank()) throw BadRequestException("Extension request is required")
        if (request.action == "EXTEND") try { java.time.LocalDateTime.parse(request.localTime) } catch (_: Exception) { throw BadRequestException("Enter a valid local collection date and time") }
        val code = if (notificationDispatch == null) {
            sql().changeCollectionExtension(
                org,
                store,
                staff,
                principal.userId,
                order,
                request.version,
                request.action,
                request.requestId,
                request.localTime,
                request.reason?.trim()
            )
        } else {
            val envelope = sql().changeCollectionExtensionWithNotifications(
                org,
                store,
                staff,
                principal.userId,
                order,
                request.version,
                request.action,
                request.requestId,
                request.localTime,
                request.reason?.trim()
            )

            requireNotNull(
                notificationDispatch.afterConfiguredCommit(envelope)
            )
        }
        if (code == "FORBIDDEN") throw ForbiddenException("Order access is unavailable for this Store")
        if (code != "UPDATED") throw ConflictException("Extension could not be applied. Check the Store hours, time and latest order status.", code)
        return CounterOrderActionResult(code)
    }

    fun orderSupportCandidates(org: String, store: String, staff: String, order: String,
        search: String?, principal: AuthenticatedPrincipal): JsonArray {
        authorize(org, store, staff, principal)
        id(order, "order id")
        if (search != null && (search.length > 80 || search.any { it.isISOControl() })) {
            throw BadRequestException("Invalid Support case search")
        }
        return Json.parseToJsonElement(sql().orderSupportCandidates(org, store, staff,
            principal.userId, order, search, 20)).jsonArray
    }

    fun reportOrderNoShow(org: String, store: String, staff: String, order: String,
        request: CounterOrderNoShowRequest, principal: AuthenticatedPrincipal): JsonObject {
        authorize(org, store, staff, principal)
        id(order, "order id")
        if (request.version < 1 || request.reason.trim().length !in 5..500) {
            throw BadRequestException("Enter a no-show reason of 5 to 500 characters")
        }
        val response = Json.parseToJsonElement(sql().reportOrderNoShow(org, store, staff,
            principal.userId, order, request.version, request.reason.trim())).jsonObject
        val code = response.getValue("code").jsonPrimitive.content
        if (code == "STALE_ORDER" || code == "INVALID_TRANSITION") {
            throw ConflictException("Order changed or no-show reporting is unavailable. Refresh the order.")
        }
        return response
    }

    fun updateOrder(org: String, store: String, staff: String, order: String, version: Int,
        command: CounterOrderCommand, credential: String?, principal: AuthenticatedPrincipal
    ): CounterOrderActionResult {
        authorize(org, store, staff, principal)
        id(order, "order id")
        if (version < 1) throw BadRequestException("Invalid order version")
        val evidence = when (command) {
            CounterOrderCommand.AUTHORIZE_PICKUP_QR -> credential?.let(::counterPickupDigest)
                ?: throw ApiException(HttpStatusCode.BadRequest, "INVALID_CREDENTIAL", "Scan a valid pickup QR")
            CounterOrderCommand.AUTHORIZE_PICKUP_ASSISTED -> counterAssistedEvidence(credential, phoneNormalizer)
            CounterOrderCommand.AUTHORIZE_PICKUP_OTP,
            CounterOrderCommand.LINK_SUPPORT, CounterOrderCommand.REQUEST_CANCELLATION, CounterOrderCommand.REPORT_NO_SHOW ->
                credential?.trim()?.takeIf { it.matches(Regex("[A-Za-z0-9_-]{1,64}")) }
                    ?: throw BadRequestException("Invalid collection verification evidence")
            else -> null
        }
        val result = try {

            if (notificationDispatch == null) {
            sql().updateOrderLifecycle(
                org,
                store,
                staff,
                principal.userId,
                order,
                version,
                command.name,
                evidence
            )
        } else {
            val envelope = sql().updateOrderLifecycleWithNotifications(
                org,
                store,
                staff,
                principal.userId,
                order,
                version,
                command.name,
                evidence
            )

            requireNotNull(
                notificationDispatch.afterConfiguredCommit(envelope)
            )
        }
        } catch (_: Exception) {
            // Avoid forwarding a driver error that can contain a credential digest.
            throw ApiException(HttpStatusCode.ServiceUnavailable, "ORDER_UPDATE_UNAVAILABLE",
                "The order update could not be confirmed. Refresh the order before trying again.")
        }
        when (result) {
            "ORDER_UPDATED", "COLLECTION_COMPLETED", "COLLECTION_AUTHORIZED", "CASH_STARTED", "PAYMENT_RECORDED" ->
                return CounterOrderActionResult(result)
            "FORBIDDEN" -> throw ForbiddenException("Order access is unavailable for this Store")
            "ORDER_NOT_FOUND" -> throw NotFoundException("Order not found at this Store")
        }
        val message = when (result) {
            "STALE_ORDER" -> "Another Counter session updated this order. Review the latest details."
            "ALREADY_FULFILLED" -> "This order was already collected."
            "INVALID_TRANSITION" -> "This action is no longer available for the order."
            "INVALID_CREDENTIAL" -> if (command == CounterOrderCommand.AUTHORIZE_PICKUP_ASSISTED) {
                if (evidence?.startsWith("PHONE:") == true)
                    "The registered phone number does not match this order. Check the country code and full number, or use Phone OTP."
                else "The membership number does not match this order. Check the number or use Phone OTP."
            } else "The verification evidence does not match this order."
            "WRONG_STORE" -> "This pickup QR belongs to a different Store."
            "CREDENTIAL_EXPIRED" -> "The pickup QR expired. Ask the customer to open a fresh QR."
            "CREDENTIAL_REVOKED" -> "The pickup QR was replaced. Ask for the latest QR."
            "CREDENTIAL_USED" -> "The pickup QR has already been used."
            "AUTHORIZATION_REQUIRED" -> "Verify the customer for this order before collection."
            "AUTHORIZATION_EXPIRED" -> "Collection verification expired. Verify the customer again."
            "AUTHORIZATION_REVOKED" -> "Collection verification is unavailable. Verify the customer again."
            "PAYMENT_REQUIRED" -> "Verified payment is required before collection."
            "PAYMENT_UNRESOLVED" -> "Payment could not be verified. Check the existing payment record before collection."
            "FINANCIAL_EXCEPTION", "REFUND_CONFLICT" -> "Resolve the financial exception or refund before collection."
            "SUPPORT_UNRESOLVED" -> "Resolve the linked Support case before taking payment or completing collection."
            "SUPPORT_CASE_UNAVAILABLE" -> "Enter an open Support case number for the customer on this order."
            "ENTITLEMENT_CONFLICT" -> "The order's reserved benefits or offers are unavailable."
            else -> throw ApiException(HttpStatusCode.ServiceUnavailable, "ORDER_UPDATE_UNAVAILABLE",
                "The order update could not be confirmed.")
        }
        throw ApiException(HttpStatusCode.Conflict, result, message)
    }

    fun decideOrderCancellation(org: String, store: String, staff: String, order: String,
        version: Int, decision: String, reason: String, principal: AuthenticatedPrincipal
    ): CounterOrderActionResult {
        authorize(org, store, staff, principal)
        id(order, "order id")
        if (version < 1) throw BadRequestException("Invalid order version")
        if (decision !in setOf("APPROVE", "REJECT", "CANCEL") || reason.trim().length !in 5..500 ||
            reason.any { it.isISOControl() }) throw BadRequestException("Enter a reason between 5 and 500 characters")
        val code = try {
            if (notificationDispatch == null) {
            sql().decideOrderCancellation(
                org,
                store,
                staff,
                principal.userId,
                order,
                version,
                decision,
                reason.trim()
            )
        } else {
            val envelope = sql().decideOrderCancellationWithNotifications(
                org,
                store,
                staff,
                principal.userId,
                order,
                version,
                decision,
                reason.trim()
            )

            requireNotNull(
                notificationDispatch.afterConfiguredCommit(envelope)
            )
        }
        } catch (e: kotlin.coroutines.cancellation.CancellationException) {
            throw e
        } catch (_: Exception) {
            throw ApiException(HttpStatusCode.ServiceUnavailable, "ORDER_CANCELLATION_UNAVAILABLE",
                "Cancellation outcome could not be confirmed. Refresh this order before trying again.")
        }
        when (code) {
            "ORDER_CANCELLED", "ORDER_CANCELLED_REFUND_REVIEW", "CANCELLATION_REJECTED" -> return CounterOrderActionResult(code)
            "FORBIDDEN" -> throw ForbiddenException("Order access is unavailable for this Store")
            "ORDER_NOT_FOUND" -> throw NotFoundException("Order not found at this Store")
        }
        val message = when (code) {
            "STALE_ORDER" -> "The order changed. Refresh and review it before deciding cancellation."
            "ALREADY_FULFILLED" -> "This order has already been collected; use the post-collection refund/reversal process."
            "ALREADY_CANCELLED" -> "This order is already cancelled. Refresh its status."
            "INVALID_REASON" -> "Enter a cancellation reason between 5 and 500 characters."
            "INVALID_TRANSITION" -> "This cancellation action is not available in the current order state."
            "PAYMENT_UNRESOLVED" -> "Payment or refund status is unresolved. Reconcile it before cancellation."
            "ENTITLEMENT_CONFLICT" -> "The order entitlement is unavailable for cancellation."
            else -> "The cancellation could not be confirmed. Refresh the order."
        }
        throw ApiException(HttpStatusCode.Conflict, code, message)
    }

    fun requestOrderPickupOtp(org: String, store: String, staff: String, order: String,
        principal: AuthenticatedPrincipal
    ): CounterOrderPickupChallenge {
        authorize(org, store, staff, principal)
        id(order, "order id")
        val target = sql().orderPickupOtpTarget(org, store, staff, principal.userId, order, null)
            ?.let { Json.parseToJsonElement(it).jsonObject } ?: throw NotFoundException("Order is unavailable for phone verification")
        val customer = target.getValue("customerId").jsonPrimitive.content
        val subscription = target.getValue("subscriptionId").jsonPrimitive.content
        val phone = sql().customers(org, principal.userId).firstOrNull { it.userId == customer }?.primaryPhone
            ?: throw BadRequestException("A verified customer phone is unavailable")
        val binding = JsonObject(mapOf("collectionOrderId" to kotlinx.serialization.json.JsonPrimitive(order),
            "counterActorId" to kotlinx.serialization.json.JsonPrimitive(principal.userId)))
        val request = businessOtp.request(phone, null, OtpPurpose.COUNTER_REDEMPTION_VERIFY, org, store,
            subscriptionId = subscription, userId = customer, staffId = staff, payloadJson = binding.toString())
        return CounterOrderPickupChallenge(request.challengeId, request.devCode)
    }

    fun startOrderTerminalPayment(org: String, store: String, staff: String, orderId: String,
        version: Int, principal: AuthenticatedPrincipal
    ): CommerceRemoteTerminalPaymentDispatchDto {
        val lifecycle = order(org, store, staff, orderId, principal)["lifecycle"]?.jsonObject
            ?: throw ConflictException("Order is unavailable for terminal payment")
        if (lifecycle["version"]?.jsonPrimitive?.content != version.toString()) {
            throw ConflictException("The order changed. Refresh before taking payment.", "STALE_ORDER")
        }
        if (lifecycle["canStartTerminal"]?.jsonPrimitive?.content != "true") {
            throw ConflictException("Terminal payment is unavailable. Check the existing payment status.")
        }
        val redemption = lifecycle.getValue("redemptionId").jsonPrimitive.content
        return counterCommercePayments.startRedemptionRemoteTerminalPayment(org, redemption, store, staff, principal.userId,
            advanceOrder = true)
    }

      suspend fun simulateAdvanceOrderTerminalPayment(
        org: String,
        store: String,
        staff: String,
        orderId: String,
        version: Int,
        outcome: String,
        principal: AuthenticatedPrincipal
    ): CounterRedemptionCheckoutDto {
        val lifecycle = order(
            org, store, staff, orderId, principal
        )["lifecycle"]?.jsonObject
            ?: throw ConflictException(
                "Order is unavailable for DEV terminal simulation"
            )

        if (lifecycle["version"]?.jsonPrimitive?.content != version.toString()) {
            throw ConflictException(
                "The order changed. Refresh before simulating payment.",
                "STALE_ORDER"
            )
        }

        if (
            lifecycle["journey"]?.jsonPrimitive?.content !=
                "ADVANCE_PAY_AT_COUNTER" ||
            lifecycle["canStartTerminal"]?.jsonPrimitive?.content != "true" ||
            lifecycle["verificationMethod"]?.jsonPrimitive?.contentOrNull == null ||
            lifecycle["collectionBlocker"]?.jsonPrimitive?.contentOrNull != null
        ) {
            throw ConflictException(
                "The order is not eligible for DEV payment simulation"
            )
        }

        val redemptionId =
            lifecycle["redemptionId"]?.jsonPrimitive?.contentOrNull
                ?: throw ConflictException(
                    "Order redemption is unavailable"
                )

        return counterCommercePayments.simulateRedemptionTerminalPayment(
            organizationId = org,
            redemptionTransactionId = redemptionId,
            storeId = store,
            staffId = staff,
            actorUserId = principal.userId,
            requestedOutcome = outcome,
            advanceOrderId = orderId,
            expectedOrderVersion = version
        )
    }

    fun recoverOrderTerminalPayment(org: String, store: String, staff: String, orderId: String,
        request: CounterOrderTerminalRecoveryRequest, principal: AuthenticatedPrincipal
    ): com.mynikatech.memgine.component.commerce.CounterTimeoutRecoveryResult {
        val lifecycle = order(org, store, staff, orderId, principal)["lifecycle"]?.jsonObject
            ?: throw ConflictException("Order is unavailable for payment recovery")
        if (lifecycle["version"]?.jsonPrimitive?.content != request.version.toString()) {
            throw ConflictException("The order changed. Refresh before recovering payment.", "STALE_ORDER")
        }
        if (lifecycle["terminalRecoveryAttemptId"]?.jsonPrimitive?.content != request.paymentAttemptId) {
            throw ConflictException("The terminal attempt is unavailable for recovery")
        }
        val redemption = lifecycle.getValue("redemptionId").jsonPrimitive.content
        return counterCommercePayments.recoverTimedOutRedemptionPayment(org, redemption, store, staff, principal.userId,
            request.paymentAttemptId, "CASH", request.confirmedNoSuccessfulPayment)
    }

    fun authorizeOrderPickupOtp(org: String, store: String, staff: String, order: String,
        request: CounterOrderPickupOtpRequest, principal: AuthenticatedPrincipal
    ): CounterOrderActionResult {
        authorize(org, store, staff, principal)
        id(order, "order id")
        id(request.challengeId, "challenge id")
        if (!request.otp.matches(Regex("[0-9]{4,8}"))) throw BadRequestException("Invalid verification code")
        if (sql().orderPickupOtpTarget(org, store, staff, principal.userId, order, request.challengeId) == null) {
            throw ForbiddenException("Verification is unavailable for this order")
        }
        val purpose = OtpPurpose.COUNTER_REDEMPTION_VERIFY
        val verified = try {
            businessOtp.resolveVerified(request.challengeId, purpose)
        } catch (_: BadRequestException) {
            businessOtp.verifyAndResolve(request.challengeId, request.otp, purpose)
        }
        val binding = Json.parseToJsonElement(verified.payload).jsonObject
        if (verified.organizationId != org || verified.storeId != store || verified.staffId != staff ||
            binding["collectionOrderId"]?.jsonPrimitive?.content != order ||
            binding["counterActorId"]?.jsonPrimitive?.content != principal.userId) {
            throw ForbiddenException("Verification is unavailable for this order")
        }
        return updateOrder(org, store, staff, order, request.version, CounterOrderCommand.AUTHORIZE_PICKUP_OTP,
            request.challengeId, principal)
    }

    private fun readOrders(org: String, store: String, staff: String, principal: AuthenticatedPrincipal, order: String?,
        status: String?, search: String?, pickup: LocalDate?, limit: Int, offset: Int
    ): JsonObject {
        authorize(org, store, staff, principal)
        val data = sql().orders(org, store, staff, principal.userId, order, status, search, pickup, limit, offset)
            ?: throw ForbiddenException("Order access is unavailable for this Store")
        return Json.parseToJsonElement(data).jsonObject
    }

    fun customers(org: String, store: String, staff: String, principal: AuthenticatedPrincipal): List<OrgAdminCustomerDto> {
        authorize(org, store, staff, principal)
        return sql().customers(org, principal.userId)
    }

    fun lookupCustomer(
        org: String,
        store: String,
        staff: String,
        request: CounterCustomerLookupRequest,
        principal: AuthenticatedPrincipal
    ): CounterCustomerLookupDto? {
        authorize(org, store, staff, principal)
        val phone = phoneNormalizer.normalize(request.phone, request.regionCode).e164
        return sql().lookupCustomer(org, phone, principal.userId)
    }

    fun subscriptions(org: String, store: String, staff: String, principal: AuthenticatedPrincipal): List<CounterSubscriptionDto> {
        authorize(org, store, staff, principal)
        return sql().subscriptions(org, principal.userId)
    }

    fun verifyCorporateCode(
        org: String,
        request: CounterCorporateCodeVerifyDto,
        principal: AuthenticatedPrincipal
    ): CorporateCodeVerificationDto {
        val purchase = resolveCounterPurchase(
            org, request.challengeId, request.counterPurchaseId, principal
        )
        val customer = purchase.customerUserId
            ?: throw BadRequestException("Complete customer verification before entering Corporate code")
        val matchesPlan = jdbi.withHandle<Boolean, Exception> { handle ->
            handle.createQuery("""SELECT EXISTS (
                SELECT 1 FROM subscription_plans sp
                JOIN membership_products mp ON mp.membership_product_id=sp.membership_product_id
                WHERE sp.subscription_plan_id=:plan AND mp.membership_product_id=:product
                  AND mp.organization_id=:org AND NOT sp.is_deleted AND NOT mp.is_deleted
            )""")
                .bind("plan", purchase.planId).bind("product", request.productId)
                .bind("org", org).mapTo(Boolean::class.java).one()
        }
        if (!matchesPlan) throw BadRequestException("Corporate plan does not match this purchase")
        return customerService.verifyCorporateCode(
            org, customer, CorporateCodeVerifyDto(request.productId, request.code)
        )
    }

    fun subscriptionsForCustomer(
        org: String,
        store: String,
        staff: String,
        customerUserId: String,
        principal: AuthenticatedPrincipal
    ): List<CounterSubscriptionDto> {
        id(customerUserId, "customer user id")
        return subscriptions(org, store, staff, principal)
            .filter { it.userId == customerUserId }
    }

    fun subscriptionBenefits(
        org: String,
        store: String,
        staff: String,
        subscriptionId: String,
        principal: AuthenticatedPrincipal
    ): List<BenefitDto> {
        authorize(org, store, staff, principal)
        id(subscriptionId, "subscription id")

        return sql().subscriptionBenefits(
            org,
            subscriptionId,
            principal.userId
        )
    }

    /**
     * Reads the same customer-status function used by the customer basket after
     * first proving the calling operator can work at this Counter store.
     */
    fun redemptionSelection(
        org: String,
        store: String,
        staff: String,
        subscriptionId: String,
        customerUserId: String,
        principal: AuthenticatedPrincipal
    ): CounterRedemptionSelectionDto {
        authorize(org, store, staff, principal)
        id(subscriptionId, "subscription id")
        id(customerUserId, "customer user id")
        return translate {
            val lookup = sql()
            val statuses = lookup.redemptionItemStatuses(
                org,
                subscriptionId,
                customerUserId,
                store,
                staff,
                principal.userId
            ).associateBy { "${it.itemType}:${it.itemId}" }
            val benefits = lookup.subscriptionBenefits(org, subscriptionId, principal.userId)
                .mapNotNull { benefit ->
                    val status = statuses["BENEFIT:${benefit.id}"] ?: return@mapNotNull null
                    CounterRedemptionSelectionItemDto(
                        id = benefit.id,
                        itemType = "BENEFIT",
                        displayName = benefit.displayName?.takeIf { it.isNotBlank() } ?: benefit.benefitName,
                        description = benefit.description,
                        status = status.status,
                        displayReason = status.displayReason,
                        disclaimerText = benefit.disclaimerText
                    )
                }
            val offersById = lookup.customerOffers(org, customerUserId).associateBy { it.id }
            val offers = statuses.values
                .filter { it.itemType == "OFFER" }
                .mapNotNull { status ->
                    val offer = offersById[status.itemId] ?: return@mapNotNull null
                    CounterRedemptionSelectionItemDto(
                        id = offer.id,
                        itemType = "OFFER",
                        displayName = offer.offerName,
                        description = offer.description,
                        status = status.status,
                        displayReason = status.displayReason,
                        badgeText = offer.badgeText,
                        discountPercentage = offer.discountPercentage,
                        promotionImageUrl = offer.promotionImageUrl,
                        disclaimerText = offer.disclaimerText
                    )
                }
            CounterRedemptionSelectionDto(benefits, offers)
        }
    }

    fun redemptions(org: String, store: String, staff: String, principal: AuthenticatedPrincipal): List<OrgAdminRedemptionDto> {
        authorize(org, store, staff, principal)
        return sql().redemptions(org, principal.userId)
    }

    fun qrSamples(org: String, store: String, staff: String, principal: AuthenticatedPrincipal): List<CounterQrDto> {
        authorize(org, store, staff, principal)
        return sql().qrCodes(org, null)
    }

    fun staffName(org: String, store: String, staff: String, principal: AuthenticatedPrincipal): String? {
        authorize(org, store, staff, principal)
        return sql().staffName(org, staff)
    }

    fun resolveMembershipPurchaseOfferQr(
        org: String,
        store: String,
        staff: String,
        token: String,
        principal: AuthenticatedPrincipal
    ): CounterMembershipOfferQrDto {
        authorize(org, store, staff, principal)
        if (token.isBlank() || token.length > 200) {
            throw BadRequestException("Membership Offer QR is invalid")
        }
        return translate {
            sql().resolveMembershipPurchaseOfferQr(
                org,
                store,
                staff,
                token.trim(),
                principal.userId
            ) ?: throw NotFoundException("Membership Offer QR is unavailable")
        }
    }

    fun purchaseQuote(
        org: String,
        store: String,
        staff: String,
        planId: String,
        customerUserId: String?,
        principal: AuthenticatedPrincipal,
        explicitOfferId: String? = null
    ): CounterMembershipPurchaseQuoteDto {
        authorize(org, store, staff, principal)
        id(planId, "membership plan id")
        customerUserId?.let { id(it, "customer user id") }
        explicitOfferId?.let { id(it, "membership offer id") }
        return translate {
            sql().purchaseQuote(
                org,
                store,
                staff,
                customerUserId,
                planId,
                principal.userId,
                explicitOfferId
            ) ?: throw NotFoundException("Membership plan was not found")
        }
    }

    fun eligibility(org: String, store: String, staff: String,
                    subscriptionId: String, benefitIds: List<String>, principal: AuthenticatedPrincipal): List<CounterEligibilityDto> {
        authorize(org, store, staff, principal)
        id(subscriptionId, "subscription id")
        if (benefitIds.isEmpty() || benefitIds.size > 100) throw BadRequestException("Select benefits")
        benefitIds.forEach { id(it, "benefit id") }
        val lookup = sql()
        return benefitIds.distinct().map { CounterEligibilityDto(it, lookup.rejection(org, subscriptionId, it)) }
    }

    fun purchase(org: String, request: CounterPurchaseRequest, principal: AuthenticatedPrincipal): CounterPurchaseResult {
        authorize(org, request.storeId, request.staffId, principal)
        id(request.planId, "plan id")
        request.customerUserId?.let { id(it, "customer user id") }
        if (request.customerUserId == null && (request.firstName.isNullOrBlank() ||
            request.lastName.isNullOrBlank() || request.primaryPhone.isNullOrBlank())) {
            throw BadRequestException("New customer name and phone are required")
        }
        return translate {
            sql().purchase(org, request.storeId, request.staffId, request.planId,
                request.customerUserId, request.firstName, request.lastName,
                request.primaryEmail, request.primaryPhone, principal.userId)
                ?: throw ConflictException("Purchase was not created")
        }
    }

    fun requestPurchaseOtp(
        org: String,
        input: CounterBusinessOtpRequest,
        principal: AuthenticatedPrincipal
    ): CounterPurchaseOtpResult {
        val requestedPurchase = input.purchase ?: throw BadRequestException("Purchase details are required")
        if (input.redemption != null) throw BadRequestException("Only one Counter action may be verified")
        validatePurchase(org, requestedPurchase, principal)

        val request = if (requestedPurchase.customerUserId == null) {
            resolveProspectiveCustomer(org, requestedPurchase, input.regionCode, principal)
        } else {
            requestedPurchase
        }

        val customerUserId = request.customerUserId
            ?: throw BadRequestException("Prospective customer could not be resolved")

        val verificationPhone = sql().customers(org, principal.userId)
            .firstOrNull { it.userId == customerUserId }
            ?.primaryPhone
            ?: throw BadRequestException("Customer is not active in this organization")

        val counterPurchaseId = translate {
            sql().preparePurchaseIdentity(
                input.counterPurchaseId,
                org,
                request.storeId,
                request.staffId,
                customerUserId,
                request.planId,
                principal.userId
            )
        }

        val challenge = businessOtp.request(
            verificationPhone,
            input.regionCode,
            OtpPurpose.COUNTER_PURCHASE_VERIFY,
            org,
            request.storeId,
            request.planId,
            null,
            request.customerUserId,
            request.staffId,
            null,
            Json.encodeToString(request)
        )

        translate {
            if (!sql().bindPurchaseOtpContext(
                    counterPurchaseId,
                    challenge.challengeId,
                    org,
                    request.storeId,
                    request.staffId,
                    customerUserId,
                    request.planId
                )) {
                throw ConflictException("Counter purchase verification could not be bound")
            }
        }

        return CounterPurchaseOtpResult(
            challengeId = challenge.challengeId,
            expiresAt = challenge.expiresAt,
            resendAt = challenge.resendAt,
            destination = challenge.destination,
            devCode = challenge.devCode,
            counterPurchaseId = counterPurchaseId
        )
    }

    /**
     * Counter onboarding uses the existing prospective-customer upsert before
     * delivery. That workflow serializes canonical phone identity, preserves an
     * existing user's profile, and creates the CUSTOMER relationship when needed.
     */
    private fun resolveProspectiveCustomer(
        org: String,
        request: CounterPurchaseRequest,
        regionCode: String?,
        principal: AuthenticatedPrincipal
    ): CounterPurchaseRequest {
        val canonicalPhone = phoneNormalizer.normalize(
            request.primaryPhone ?: throw BadRequestException("New customer phone is required"),
            regionCode
        ).e164
        val firstName = request.firstName?.trim().orEmpty()
        val lastName = request.lastName?.trim().orEmpty()
        val email = request.primaryEmail?.trim()?.takeIf { it.isNotEmpty() }

        translate {
            sql().createProspectiveCustomer(
                org,
                request.storeId,
                request.staffId,
                firstName,
                lastName,
                email,
                canonicalPhone,
                principal.userId
            )
        }

        val customer = sql().customers(org, principal.userId)
            .firstOrNull { it.primaryPhone == canonicalPhone }
            ?: throw BadRequestException("Prospective customer could not be resolved")

        return request.copy(customerUserId = customer.userId, primaryPhone = canonicalPhone)
    }

    /**
     * Verifies the one Counter purchase OTP, but deliberately does NOT create
     * the subscription yet. Payment happens after this succeeds.
     */
    fun verifyPurchaseOtp(org: String, input: CounterBusinessOtpCompleteRequest,
                          principal: AuthenticatedPrincipal): Boolean {
        val context = businessOtp.verifyAndResolve(
            input.challengeId,
            input.otp,
            OtpPurpose.COUNTER_PURCHASE_VERIFY
        )
        validatePurchaseContext(org, context, principal)
        return true
    }

    /**
     * Finalizes a previously verified Counter purchase after payment succeeds.
     * No second OTP is requested or verified here.
     */
    fun finalizePurchaseOtp(org: String, input: CounterBusinessOtpFinalizeRequest,
                            principal: AuthenticatedPrincipal): CounterPurchaseResult {
        throw BadRequestException("Membership purchase requires verified payment confirmation")
    }

    /** Resolve the verified customer's identity from the Counter purchase OTP. */
        private fun verifiedAgreementPurchase(
            org: String,
            challengeId: String,
            principal: AuthenticatedPrincipal
        ): CounterPurchaseRequest {
            val context = businessOtp.resolveVerified(
                challengeId,
                OtpPurpose.COUNTER_PURCHASE_VERIFY
            )

            return validatePurchaseContext(org, context, principal).also {
                if (it.customerUserId.isNullOrBlank()) {
                    throw BadRequestException(
                        "Verified customer identity is required for agreement"
                    )
                }
            }
        }

        fun counterAgreementPreview(
            org: String,
            challengeId: String?,
            counterPurchaseId: String?,
            principal: AuthenticatedPrincipal,
            offerId: String?
        ): CounterAgreementReviewDto {
            val purchase = resolveCounterPurchase(
                org = org,
                challengeId = challengeId,
                counterPurchaseId = counterPurchaseId,
                principal = principal
            )

            val agreement = customerService.membershipAgreementPreview(
                org,
                purchase.customerUserId!!,
                purchase.planId,
                offerId
            )

            val quote = purchaseQuote(
                org,
                purchase.storeId,
                purchase.staffId,
                purchase.planId,
                purchase.customerUserId,
                principal,
                offerId
            )

            return CounterAgreementReviewDto(
                agreement.organizationId,
                agreement.membershipProductId,
                agreement.planId,
                agreement.agreementText,
                agreement.agreementSha256,
                quote
            )
        }

        fun counterAgreementAccept(
            org: String,
            request: CounterAgreementAcceptanceRequest,
            principal: AuthenticatedPrincipal
        ) = run {
            if (request.acceptanceChannel != "COUNTER_CUSTOMER") {
                throw BadRequestException(
                    "Counter agreement channel is invalid"
                )
            }

            val purchase = resolveCounterPurchase(
                org = org,
                challengeId = request.challengeId,
                counterPurchaseId = request.counterPurchaseId,
                principal = principal
            )

            if (
                purchase.storeId != request.storeId ||
                purchase.staffId != request.staffId ||
                purchase.planId != request.planId ||
                request.idempotencyKey !in setOf(
                    "${request.challengeId ?: request.counterPurchaseId}:provider",
                    "${request.challengeId ?: request.counterPurchaseId}:cash"
                )
            ) {
                throw BadRequestException(
                    "Agreement does not match verified Counter purchase"
                )
            }

            customerService.acceptMembershipAgreement(
                org,
                purchase.customerUserId!!,
                AcceptMembershipAgreementDto(
                    request.planId,
                    request.idempotencyKey,
                    request.agreementSha256,
                    request.explicitOfferId,
                    "COUNTER_CUSTOMER"
                ),
                purchase.storeId,
                purchase.staffId,
                principal.userId
            )
        }

    fun startPurchasePayment(
        org: String,
        request: PaymentStartRequestDto,
        principal: AuthenticatedPrincipal
    ): PaymentIntentDto {
        val purchase = resolveCounterPurchase(
            org = org,
            challengeId = request.challengeId,
            counterPurchaseId = request.counterPurchaseId,
            principal = principal
        )
        val customerUserId = purchase.customerUserId
            ?: throw BadRequestException("Customer is required for Counter membership payment")
        customerService.requireMembershipAgreement(
            org,
            customerUserId,
            purchase.planId,
            request.idempotencyKey,
            request.explicitOfferId
        )
        val intent = payments.startCounterMembershipPayment(
            org,
            request.copy(
                returnContext = PaymentReturnContextDto(
                    productId = request.returnContext?.productId,
                    storeId = purchase.storeId,
                    staffId = purchase.staffId,
                    source = "STAFF_ASSISTED"
                )
            ),
            purchase.storeId,
            purchase.staffId,
            customerUserId,
            purchase.planId,
            principal.userId
        )

        if (intent.providerCode.equals("POYNT", ignoreCase = true)) {
            val commerceTransactionId = intent.commerceTransactionId
                ?: throw ConflictException("Counter payment is missing its Commerce transaction")
            counterCommercePayments.prepareMembershipProviderOrder(org, commerceTransactionId, principal.userId)
        }

        return intent
    }
    private fun validateStaffAssistedCustomer(
        org: String,
        storeId: String,
        staffId: String,
        customerUserId: String,
        principal: AuthenticatedPrincipal
    ) {
        authorize(org, storeId, staffId, principal)
        id(customerUserId, "customer user id")

        val customer = sql().customers(org, principal.userId)
            .firstOrNull { it.userId == customerUserId }
            ?: throw ForbiddenException(
                "Staff-Assisted purchase requires an existing customer in this organization"
            )

        // Staff-Assisted authorization is an explicit Counter purchase mode.
        // A customer may have a phone number and still choose this mode.
        // Staff/store and customer-organization eligibility are checked above.
    }

    fun prepareStaffAssistedPurchase(
        org: String,
        request: CounterPurchaseRequest,
        principal: AuthenticatedPrincipal
    ): String {

        val customerUserId = request.customerUserId
            ?: throw BadRequestException(
                "Staff-Assisted purchase requires an existing customer"
            )

        validateStaffAssistedCustomer(
            org,
            request.storeId,
            request.staffId,
            customerUserId,
            principal
        )

        id(request.planId, "membership plan id")

        // Validate the requested plan and purchase eligibility.
        purchaseQuote(
            org,
            request.storeId,
            request.staffId,
            request.planId,
            customerUserId,
            principal
        )

        // Use the dedicated mode-aware entry point. The generic identity
        // preparation is also used by Counter OTP purchases.
        return translate {
            sql().prepareStaffAssistedPurchase(
                org,
                request.storeId,
                request.staffId,
                customerUserId,
                request.planId,
                principal.userId
            )
        }
    }

    private fun resolveCounterPurchase(
    org: String,
    challengeId: String?,
    counterPurchaseId: String?,
    principal: AuthenticatedPrincipal
): CounterPurchaseRequest {

    if (!challengeId.isNullOrBlank() &&
        counterPurchaseId.isNullOrBlank()
    ) {
        return verifiedAgreementPurchase(
            org,
            challengeId,
            principal
        )
    }

    if (!counterPurchaseId.isNullOrBlank() &&
        challengeId.isNullOrBlank()
    ) {
        id(counterPurchaseId, "counter purchase id")
        val resolved = translate {
            sql().resolveStaffAssistedPurchase(org, counterPurchaseId, principal.userId)
        } ?: throw ForbiddenException("Staff-Assisted purchase is unavailable or unauthorized")

        if (resolved.purchaseMode != "STAFF_ASSISTED" ||
            resolved.storeId.isBlank() ||
            resolved.staffId.isBlank() ||
            resolved.customerUserId.isBlank() ||
            resolved.planId.isBlank()
        ) {
            throw ForbiddenException("Staff-Assisted purchase context is invalid")
        }

        // The database resolver verifies the persisted purchase mode, binding,
        // state, organization and actor. Recheck current store authorization.
        validateStaffAssistedCustomer(
            org, resolved.storeId, resolved.staffId,
            resolved.customerUserId, principal
        )
        return CounterPurchaseRequest(
            storeId = resolved.storeId,
            staffId = resolved.staffId,
            planId = resolved.planId,
            customerUserId = resolved.customerUserId
        )
    }

    throw BadRequestException(
        "Provide exactly one purchase verification reference"
    )
}

    fun startTerminalPayment(
        org: String,
        request: CounterCommercePaymentRequest,
        principal: AuthenticatedPrincipal
    ): CommerceTerminalPaymentInstruction =
        counterCommercePayments.startLocalTerminalPayment(
            org,
            request.commerceTransactionId,
            principal.userId
        )

    fun recordTerminalPaymentResult(
        org: String,
        request: CounterCommerceTerminalPaymentResultRequest,
        principal: AuthenticatedPrincipal
    ): Boolean = counterCommercePayments.recordLocalTerminalPaymentResult(
        org,
        request.commerceTransactionId,
        principal.userId,
        CommerceTerminalPaymentResultRequest(
            providerTransactionId = request.providerTransactionId,
            providerStatus = request.providerStatus,
            amountMinor = request.amountMinor,
            currencyCode = request.currencyCode,
            failureCode = request.failureCode,
            failureMessage = request.failureMessage
        )
    )

    fun startRemoteTerminalPayment(
            org: String,
            request: CounterCommercePaymentRequest,
            principal: AuthenticatedPrincipal
        ): CommerceRemoteTerminalPaymentDispatchDto {
            val (storeId, staffId) = principal.posContext?.let { posContext ->
                if (posContext.organizationId != org) {
                    throw ForbiddenException("Counter terminal does not belong to this organization")
                }

                posContext.storeId to posContext.staffId
            } ?: run {
                val storeId = request.storeId?.trim()?.takeIf { it.isNotEmpty() }
                    ?: throw BadRequestException("Store id is required")

                val staffId = request.staffId?.trim()?.takeIf { it.isNotEmpty() }
                    ?: throw BadRequestException("Staff id is required")

                storeId to staffId
            }

            authorize(org, storeId, staffId, principal)

            return counterCommercePayments.startRemoteTerminalPayment(
                org,
                request.commerceTransactionId,
                storeId,
                staffId,
                principal.userId
            )
        }

    fun startCashPayment(
        org: String,
        request: PaymentStartRequestDto,
        principal: AuthenticatedPrincipal
    ): PaymentIntentDto {
        val purchase = resolveCounterPurchase(
            org = org,
            challengeId = request.challengeId,
            counterPurchaseId = request.counterPurchaseId,
            principal = principal
        )
        val customerUserId = purchase.customerUserId
            ?: throw BadRequestException("Customer is required for Counter membership payment")
        customerService.requireMembershipAgreement(
            org, customerUserId, purchase.planId,
            request.idempotencyKey, request.explicitOfferId
        )

        return payments.startCounterCashMembershipPayment(
            org,
            request,
            purchase.storeId,
            purchase.staffId,
            customerUserId,
            purchase.planId,
            principal.userId
        )
    }

    fun confirmCashPayment(
        org: String,
        paymentIntentId: String,
        principal: AuthenticatedPrincipal
    ): PaymentConfirmationDto {
        val result = payments.confirmCounterCashAndFinalize(org, paymentIntentId, principal.userId)
        result.first.commerceTransactionId?.let { counterCommercePayments.recordCompletion(it, principal.userId) }
        return PaymentConfirmationDto(result.first, result.second)
    }

    private fun validatePurchaseContext(
        org: String,
        context: BusinessOtpContextRow,
        principal: AuthenticatedPrincipal
    ): CounterPurchaseRequest {
        if (context.organizationId != org) {
            throw ForbiddenException("Business verification does not belong to this organization")
        }

        val request = Json.decodeFromString<CounterPurchaseRequest>(context.payload)
        if (context.storeId != request.storeId ||
            context.planId != request.planId ||
            context.staffId != request.staffId ||
            context.userId != request.customerUserId) {
            throw BadRequestException("Business verification context is invalid")
        }

        validatePurchase(org, request, principal)

        if (request.customerUserId != null) {
            val canonicalPhone = sql().customers(org, principal.userId)
                .firstOrNull { it.userId == request.customerUserId }
                ?.primaryPhone
                ?: throw BadRequestException("Customer is not active in this organization")
            if (context.normalizedPhone != canonicalPhone) {
                throw BadRequestException("Business verification context is invalid")
            }
        }

        return request
    }

    fun redeem(org: String, request: CounterRedeemRequest, principal: AuthenticatedPrincipal): List<CounterRedemptionResult> {
        authorize(org, request.storeId, request.staffId, principal)
        id(request.subscriptionId, "subscription id")
        if (request.benefitIds.isEmpty() || request.benefitIds.size > 100 ||
            request.benefitIds.distinct().size != request.benefitIds.size) {
            throw BadRequestException("Select distinct benefits")
        }
        request.benefitIds.forEach { id(it, "benefit id") }
        return translate {
            sql().redeem(org, request.storeId, request.staffId, request.subscriptionId,
                request.benefitIds.toTypedArray(), principal.userId)
        }
    }

    fun requestRedemptionOtp(org: String, input: CounterBusinessOtpRequest,
                             principal: AuthenticatedPrincipal): OtpRequestResult {
        val request = input.redemption ?: throw BadRequestException("Redemption details are required")
        if (input.purchase != null) throw BadRequestException("Only one Counter action may be verified")
        validateRedemption(org, request, principal)
        val subscription = sql().subscriptions(org, principal.userId)
            .firstOrNull { it.id == request.subscriptionId }
            ?: throw BadRequestException("Subscription is not active in this organization")

        val customerPhone = sql().customers(org, principal.userId)
            .firstOrNull { it.userId == subscription.userId }
            ?.primaryPhone
            ?: throw BadRequestException("Customer is not active in this organization")

        return businessOtp.request(
            customerPhone,
            input.regionCode,
            OtpPurpose.COUNTER_REDEMPTION_VERIFY,
            org,
            request.storeId,
            null,
            request.subscriptionId,
            subscription.userId,
            request.staffId,
            Json.encodeToString(request.benefitIds.sorted()),
            Json.encodeToString(request)
        )
    }

    /** A quote authorizes no OTP, redemption, Commerce, or provider write. */
    fun quoteRedemption(
        org: String,
        request: CounterRedemptionQuoteRequest,
        principal: AuthenticatedPrincipal
    ): CounterRedemptionQuoteDto {
        authorize(org, request.storeId, request.staffId, principal)
        validateRedemption(
            org,
            CounterRedeemRequest(
                request.storeId, request.staffId, request.subscriptionId,
                request.benefitIds, request.offerIds, request.productSelections
            ),
            principal
        )
        return counterCommercePayments.quoteRedemption(org, request, principal.userId)
    }

    fun completeRedemptionOtp(org: String, input: CounterBusinessOtpCompleteRequest,
                              principal: AuthenticatedPrincipal): RedemptionTransactionDto {
        val context = businessOtp.verifyAndResolve(
            input.challengeId,
            input.otp,
            OtpPurpose.COUNTER_REDEMPTION_VERIFY
        )
        if (context.organizationId != org) {
            throw ForbiddenException("Business verification does not belong to this organization")
        }

        val request = Json.decodeFromString<CounterRedeemRequest>(context.payload)
        val boundBenefitIds =
            Json.decodeFromString<List<String>>(context.benefitIds ?: "[]").sorted()

        if (context.storeId != request.storeId ||
            context.subscriptionId != request.subscriptionId ||
            context.staffId != request.staffId ||
            boundBenefitIds != request.benefitIds.sorted()) {
            throw BadRequestException("Business verification context is invalid")
        }

        val subscription = sql().subscriptions(org, principal.userId)
            .firstOrNull { it.id == request.subscriptionId }
            ?: throw BadRequestException("Subscription is not active in this organization")

        if (context.userId != subscription.userId) {
            throw BadRequestException("Business verification context is invalid")
        }

        val canonicalPhone = sql().customers(org, principal.userId)
            .firstOrNull { it.userId == subscription.userId }
            ?.primaryPhone
            ?: throw BadRequestException("Customer is not active in this organization")

        if (context.normalizedPhone != canonicalPhone) {
            throw BadRequestException("Business verification context is invalid")
        }

        val transaction = redemptions.createCounterTransaction(
            org,
            CreateRedemptionTransactionRequest(
                storeId = request.storeId,
                staffId = request.staffId,
                subscriptionId = request.subscriptionId,
                benefitIds = request.benefitIds,
                offerIds = request.offerIds,
                redemptionMethod = "OTP",
                productSelections = request.productSelections
            ),
            principal.userId
        )
        val validation = redemptions.validateTransaction(
            org, transaction.transactionId, request.storeId, request.staffId, principal.userId
        )
        validation.firstOrNull { !it.eligible }?.let {
            throw BadRequestException(it.rejectionReason ?: "A selected item is no longer available")
        }
        if (!sql().bindRedemptionOtp(org, transaction.transactionId, input.challengeId, principal.userId)) {
            throw BadRequestException("Business verification could not be bound to this redemption")
        }
        return transaction
    }

    private fun validatePurchase(org: String, request: CounterPurchaseRequest, principal: AuthenticatedPrincipal) {
        authorize(org, request.storeId, request.staffId, principal)
        id(request.planId, "plan id")
        request.customerUserId?.let { id(it, "customer user id") }
        if (request.customerUserId == null && (request.firstName.isNullOrBlank() || request.lastName.isNullOrBlank() || request.primaryPhone.isNullOrBlank()))
            throw BadRequestException("New customer name and phone are required")
    }

    private fun validateRedemption(org: String, request: CounterRedeemRequest, principal: AuthenticatedPrincipal) {
        authorize(org, request.storeId, request.staffId, principal)
        id(request.subscriptionId, "subscription id")
        val itemCount = request.benefitIds.size + request.offerIds.size
        if (itemCount == 0 || itemCount > 100 ||
            request.benefitIds.distinct().size != request.benefitIds.size ||
            request.offerIds.distinct().size != request.offerIds.size) {
            throw BadRequestException("Select distinct benefits or offers")
        }
        request.benefitIds.forEach { id(it, "benefit id") }
        request.offerIds.forEach { id(it, "offer id") }
    }

    fun redeemQr(org: String, request: CounterQrRedeemRequest, principal: AuthenticatedPrincipal): List<CounterRedemptionResult> {
        authorize(org, request.storeId, request.staffId, principal)
        if (request.token.isBlank() || request.token.length > 200) throw BadRequestException("Invalid QR token")
        if (sql().qrCodeType(org, request.token) == "QR_OFFER_REDEMPTION") {
            throw BadRequestException("Offer QR redemption is not supported by the server yet")
        }
        val qr = sql().qrCodes(org, request.token).singleOrNull()
            ?: throw NotFoundException("Benefit redemption QR was not found on the server")
        throw BadRequestException("Benefit QR selection is not stored on the server; use phone or staff-assisted redemption")
    }

    private fun <T> translate(block: () -> T): T {
        try { return block() } catch (error: Exception) {
            val postgres = generateSequence<Throwable>(error) { it.cause }
                .filterIsInstance<PSQLException>().firstOrNull()
            val databaseMessage: String? = postgres?.serverErrorMessage?.message?.toString()
            when (postgres?.sqlState) {
                "42501" -> throw ForbiddenException("Counter operation is not permitted")
                "22023" -> throw BadRequestException(
                    databaseMessage?.takeIf { it in setOf(
                        "Membership plan is unavailable for this organization",
                        "Membership plan has an invalid subscription period",
                        "Customer is not active in this organization",
                        "Customer account is not active",
                        "Membership Offer is unavailable",
                        "Membership Offer is not eligible for this purchase",
                        "Membership Offer QR is invalid",
                        "Membership Offer QR is unavailable"
                    ) } ?: "Invalid membership or customer details")
                "23505" -> throw ConflictException(
                    databaseMessage?.takeIf {
                        it == "Customer already has an active subscription for this membership" ||
                            it.startsWith("Benefit ") || it.startsWith("Subscription ")
                    } ?: "The Counter transaction conflicts with existing data")
                else -> throw error
            }
        }
    }
}

