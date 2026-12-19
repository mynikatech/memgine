import type { Benefit, ID } from "@/src/core";

import { entityStatusApi } from "./entity-status-api";

import { httpClient } from "./http-client";

import { apiFailure, apiSuccess, type ApiResult } from "./result";

import type { OrgAdminCustomer } from "./org-admin-customer-api";
import type {
  TransactionHistoryItem,
  TransactionReceipt,
} from "./customer-data-api";

import type {
  OrgAdminRedemption,
  OrgAdminSubscription,
} from "./org-admin-transaction-api";

export type CounterContext = {
  organizationId: ID;

  storeId: ID;

  staffId: ID;
};

export type CounterOrderStatus =
  | "PLACED"
  | "PREPARING"
  | "READY"
  | "FULFILLED"
  | "CANCEL_REQUESTED"
  | "CANCELLED";
export type CounterOrderFilter = CounterOrderStatus | "ACTIVE" | "ALL";
export type CounterOrderStore = { id: ID; name: string; staffId: ID };
export type CounterOrderItem = {
  id: ID;
  name: string;
  imageUrl?: string | null;
  quantity: number;
  unitPriceMinor?: number | null;
  subtotalMinor?: number | null;
  discountMinor?: number | null;
};
export type CounterOrder = {
  id: ID;
  reference: string;
  status: CounterOrderStatus;
  storeId: ID;
  storeName: string;
  timezone: string;
  placedAt: string;
  pickupAt?: string | null;
  currencyCode?: string | null;
  totalMinor?: number | null;
  paymentState: string;
  paymentMethod?: string | null;
  customerName?: string | null;
  customerPhoneLast4?: string | null;
  membershipNumberLast4?: string | null;
  subtotalMinor?: number | null;
  discountMinor?: number | null;
  taxMinor?: number | null;
  items: CounterOrderItem[];
  timeline: { id: ID; type: string; at: string }[];
  lifecycle?: CounterOrderLifecycle;
  collectionExtension?: {
    requestId?: string | null;
    previousAt?: string | null;
    proposedAt?: string | null;
    type: string;
    reason?: string | null;
    timezone?: string | null;
    at: string;
    history?: {
      id: string;
      type: string;
      at: string;
      previousAt?: string | null;
      proposedAt?: string | null;
      reason?: string | null;
    }[];
  } | null;
};
export type CounterOrderLifecycle = {
  version: number;
  payment:
    | "NO_PAYMENT_REQUIRED"
    | "VERIFIED_ONLINE"
    | "VERIFIED_AT_COUNTER"
    | "PAYMENT_REQUIRED"
    | "PAYMENT_UNRESOLVED"
    | "FINANCIAL_EXCEPTION"
    | "REFUND_CONFLICT"
    | "CASH_CONFIRMATION_REQUIRED"
    | "CASH_RECOVERY_READY";
  outstandingMinor?: number | null;
  collectedAt?: string | null;
  canStartPreparing: boolean;
  canMarkReady: boolean;
  canCompleteCollection: boolean;
  journey?:
    | "IMMEDIATE_PAY_AT_COUNTER"
    | "ADVANCE_PAY_AT_COUNTER"
    | "ADVANCE_PAY_NOW";
  canAuthorizeCollection?: boolean;
  canStartCash?: boolean;
  canConfirmCash?: boolean;
  canStartTerminal?: boolean;
  terminalRecoveryAttemptId?: string | null;
  supportCaseNumber?: string | null;
  collectionBlocker?: "CANCELLATION_REQUESTED" | "SUPPORT_UNRESOLVED" | null;
  canLinkSupport?: boolean;
  canRequestCancellation?: boolean;
  canReportNoShow?: boolean;
  verificationMethod?:
    | "QR"
    | "PHONE_OTP"
    | "STAFF_ASSISTED"
    | "PICKUP_CODE"
    | null;
};
export type CounterOrderTransition =
  | "start-preparing"
  | "mark-ready"
  | "start-cash"
  | "confirm-cash";
export type CounterOrderSupportAction = "link-support";
export type CounterSupportCandidate = {
  id: ID;
  ticketNumber: string;
  subject: string;
  category: string;
  status: string;
  createdAt: string;
};
export type CounterNoShowResult = {
  code: "NO_SHOW_RECORDED" | "ALREADY_RECORDED";
  supportRequestId: ID;
  ticketNumber: string;
};
export type CounterOrderPage = {
  orders: CounterOrder[];
  total: number;
  statusCounts: Partial<Record<CounterOrderStatus, number>>;
};
export type CounterOrderFilters = {
  status: CounterOrderFilter;
  search: string;
  pickupDate?: string;
  offset: number;
  expectedOrderId?: ID;
};
export type CounterPickupVerification =
  | {
      code: "VERIFIED" | "ALREADY_VERIFIED";
      orderId?: ID;
      transactionId?: ID;
      transactionNumber?: string;
      status?: string;
      expiresAt?: string | null;
    }
  | {
      code:
        | "INVALID"
        | "WRONG_STORE"
        | "EXPIRED"
        | "REVOKED"
        | "USED"
        | "ORDER_UNAVAILABLE"
        | "RATE_LIMITED";
    };
export type CounterPickupReferenceLookup =
  | { code: "LOCATED"; orderId: ID }
  | { code: "NOT_FOUND" };

export type CounterSubscription = OrgAdminSubscription & {
  userId: ID;

  subscriptionPlanId: ID;

  membershipProductId: ID;
};

export type CounterPurchase = {
  storeId: ID;

  staffId: ID;

  planId: ID;

  customerUserId?: ID;

  firstName?: string;

  lastName?: string;

  primaryEmail?: string;

  primaryPhone?: string;
};

export type CounterPurchaseResult = {
  subscriptionId: ID;

  organizationUserId: ID;

  userId: ID;

  subscriptionNumber: string;

  subscriptionPlanId: ID;

  subscriptionDate: string;

  startDate: string;

  endDate: string;

  subscriptionStatusId: ID;

  totalAmount: number;

  currencyCode: string;
};

export type PaymentIntent = {
  paymentIntentId: ID;

  providerCode: string;

  status: string;

  amount: number;

  currencyCode: string;

  membershipPlanId?: ID | null;
  fulfillmentCustomerLabel?: string | null;
  fulfillmentCheckout?: {
    organizationId: ID;
    subscriptionId: ID;
    fulfillmentId?: ID | null;
    verifiedCapture?: boolean;
  } | null;

  providerReferenceId?: string | null;

  finalizedSubscriptionId?: ID | null;

  checkoutUrl?: string | null;

  monerisHostedTokenizationProfileId?: string | null;

  monerisHostedTokenizationUrl?: string | null;

  commerceTransactionId?: ID | null;
};

export type PaymentConfirmation = {
  payment: PaymentIntent;

  subscription?: CounterPurchaseResult | null;
};

export type CounterRedemptionPriceDiscrepancy = {
  lineId: ID;

  productMappingId?: ID | null;

  externalProductId?: string | null;

  externalVariantId?: string | null;

  productName: string;

  storedPriceMinor: number;

  storedCurrencyCode: string;

  poyntPriceMinor: number;

  poyntCurrencyCode: string;
};

/** Sanitized, server-authoritative terminal recovery state. */
export type CounterRedemptionPaymentAttemptSummary = {
  paymentAttemptId: ID;
  providerReferenceId: string;
  providerStatus: string;
  providerTransactionId?: string | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  lastCallbackAt?: string | null;
  retryAllowed: boolean;
  unresolvedPayment: boolean;
};

export type CounterRedemptionCheckout = {
  fulfillmentOrderId?: string | null;
  redemptionTransactionId: ID;

  transactionNumber: string;

  redemptionStatus: string;

  redemptionCompletedAt?: string | null;

  commerceTransactionId: ID;

  providerCode: string;

  commerceStatus: string;

  subtotalMinor?: number | null;

  adjustmentTotalMinor?: number | null;

  taxTotalMinor?: number | null;

  totalMinor?: number | null;

  currencyCode?: string | null;

  providerOrderId?: string | null;

  providerTransactionId?: string | null;

  failureCode?: string | null;

  failureMessage?: string | null;

  pricingReconciliationRequired?: boolean;

  pricingReconciliationHash?: string | null;

  pricingAcknowledged?: boolean;

  pricingDiscrepancies?: CounterRedemptionPriceDiscrepancy[];

  /** Derived from the persisted cash attempt; never supplied by the client. */
  paymentMethod?: "CASH" | null;

  cashPaymentStatus?: "NOT_STARTED" | "PENDING" | "SUCCEEDED" | null;

  latestPaymentAttempt?: CounterRedemptionPaymentAttemptSummary | null;

  paymentRequired: boolean;
};

export type CounterRedemptionReviewAllocation = {
  redemptionItemId: ID;

  itemType: string;

  benefitId?: ID | null;

  offerId?: ID | null;

  adjustmentId: ID;

  adjustmentType: string;

  appliedAmountMinor: number;
};

export type CounterRedemptionReviewLine = {
  redemptionItemId: ID;

  productMappingId: ID;

  canonicalProductId: ID;

  productName: string;

  quantity: number;

  unitPriceMinor: number;

  lineSubtotalMinor: number;

  currencyCode: string;

  allocations: CounterRedemptionReviewAllocation[];
};

export type CounterRedemptionCheckoutReview = {
  redemptionTransactionId: ID;

  transactionNumber: string;

  redemptionVersionNo: number;

  expiresAt?: string | null;

  providerCode: string;

  currencyCode: string;

  lines: CounterRedemptionReviewLine[];

  subtotalMinor: number;

  adjustmentTotalMinor: number;

  taxTotalMinor?: number | null;

  payableTotalMinor: number;

  pricingStatus: "ESTIMATED_PROVIDER_ORDER_PENDING" | string;

  reviewHash: string;
};

export type CounterRedemptionQuoteLine = {
  itemType: "BENEFIT" | "OFFER" | string;

  itemId: ID;

  benefitId?: ID | null;

  offerId?: ID | null;

  productId: ID;

  productName: string;

  quantity: number;

  unitPriceMinor: number;

  subtotalMinor: number;

  discountMinor: number;

  allocations: CounterRedemptionReviewAllocation[];
};

export type CounterRedemptionQuote = {
  currencyCode: string;

  lines: CounterRedemptionQuoteLine[];

  subtotalMinor: number;

  adjustmentTotalMinor: number;

  taxTotalMinor: number;

  totalMinor: number;

  pricingStatus: string;

  quoteHash: string;
};

export type CounterRedemptionPaymentDispatch = {
  commerceTransactionId: ID;

  referenceId: string;

  status: string;
};

/** Server-authoritative Counter recovery entry; no payment credentials are exposed. */

export type CounterPendingTransaction = {
  redemptionTransactionId: ID;

  transactionNumber: string;

  commerceTransactionId: ID;

  organizationId: ID;

  storeId: ID;

  customerUserId?: ID | null;

  customerDisplayName?: string | null;

  redemptionStatus: string;

  commerceStatus: string;

  providerCode: string;

  amountMinor?: number | null;

  currencyCode?: string | null;

  createdAt: string;

  lastAttemptAt?: string | null;

  lastAttemptStatus?: string | null;

  retryAllowed: boolean;

  unresolvedPayment: boolean;

  financialExceptionId?: ID | null;
};

export type MembershipPurchaseQuote = {
  planId: ID;

  membershipProductId?: ID;

  subtotalAmount: number;

  appliedOfferId?: ID | null;

  adjustmentType?: string | null;

  discountAmount?: number;

  netSubtotalAmount?: number;

  taxRate: number;

  taxAmount: number;

  totalAmount: number;

  currencyCode: string;

  taxCode?: string | null;

  taxName?: string | null;
};

export type CounterMembershipOfferQr = {
  offerId: ID;

  displayName: string;
};

export type CounterRedemption = {
  redemptionId: ID;

  benefitId: ID;

  redemptionNumber: string;
};

export type CounterRedemptionTransaction = {
  transactionId: ID;

  transactionNumber: string;

  status: string;

  expiresAt?: string | null;

  completedAt?: string | null;
};

export type CounterRedemptionTransactionValidation = {
  itemId: ID;

  itemType: "BENEFIT" | "OFFER" | string;

  benefitId?: ID | null;

  offerId?: ID | null;

  displayName?: string | null;

  description?: string | null;

  eligible: boolean;

  rejectionReason?: string | null;
};

export type CounterRedemptionSelectionItem = {
  id: ID;

  itemType: "BENEFIT" | "OFFER" | string;

  displayName: string;

  description?: string | null;

  status: string;

  displayReason?: string | null;

  badgeText?: string | null;

  discountPercentage?: number | null;

  promotionImageUrl?: string | null;

  disclaimerText?: string | null;
};

export type CounterRedemptionSelection = {
  benefits: CounterRedemptionSelectionItem[];

  offers: CounterRedemptionSelectionItem[];
};

export type CounterEligibility = {
  benefitId: ID;

  reason?: string | null;
};

export type CounterQr = {
  token: string;

  qrCodeTypeId: string;

  subscriptionId: ID;

  customerUserId: ID;

  customerName: string;
};

export type CounterOtpChallenge = {
  challengeId: string;

  destination?: string;

  expiresAt: string;

  resendAt: string;

  devCode?: string | null;
};

export type CounterPurchaseOtpChallenge = CounterOtpChallenge & {
  counterPurchaseId: ID;
};

export class CounterApi {
  private path(ctx: CounterContext, suffix: string) {
    return `/api/v1/organizations/${encodeURIComponent(ctx.organizationId)}/counter/${suffix}`;
  }

  orderStores(organizationId: ID): Promise<ApiResult<CounterOrderStore[]>> {
    return httpClient.get(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/counter/orders/stores`,
    );
  }

  orders(
    ctx: CounterContext,
    filters: CounterOrderFilters,
  ): Promise<ApiResult<CounterOrderPage>> {
    const params = new URLSearchParams({
      status: filters.status,
      offset: String(filters.offset),
      limit: "25",
    });
    if (filters.search.trim()) params.set("search", filters.search.trim());
    if (filters.pickupDate) params.set("pickupDate", filters.pickupDate);
    if (filters.expectedOrderId) params.set("expectedOrderId", filters.expectedOrderId);
    return httpClient.get(`${this.query(ctx, "orders")}&${params}`);
  }

  order(ctx: CounterContext, orderId: ID): Promise<ApiResult<CounterOrder>> {
    return httpClient.get(
      this.query(ctx, `orders/${encodeURIComponent(orderId)}`),
    );
  }

  changeCollectionExtension(
    ctx: CounterContext,
    orderId: ID,
    request: {
      version: number;
      action: "APPROVE" | "REJECT" | "EXTEND";
      requestId?: string;
      localTime?: string;
      reason?: string;
    },
  ): Promise<ApiResult<{ code: string }>> {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/collection-extension`,
      ),
      request,
    );
  }

  transitionOrder(
    ctx: CounterContext,
    orderId: ID,
    action: CounterOrderTransition,
    version: number,
  ): Promise<
    ApiResult<{ code: "ORDER_UPDATED" | "CASH_STARTED" | "PAYMENT_RECORDED" }>
  > {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/${action}`,
      ),
      { version },
    );
  }

  completeOrderCollection(
    ctx: CounterContext,
    orderId: ID,
    version: number,
  ): Promise<ApiResult<{ code: "COLLECTION_COMPLETED" }>> {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/complete-collection`,
      ),
      { version },
    );
  }

  authorizeOrderPickup(
    ctx: CounterContext,
    orderId: ID,
    version: number,
    method: "qr" | "assisted",
    credential: string,
  ): Promise<ApiResult<{ code: "COLLECTION_AUTHORIZED" }>> {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/authorize-pickup-${method}`,
      ),
      { version, credential },
    );
  }

  requestOrderPickupOtp(
    ctx: CounterContext,
    orderId: ID,
  ): Promise<ApiResult<{ challengeId: string; devCode?: string | null }>> {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/request-pickup-otp`,
      ),
      {},
    );
  }

  authorizeOrderPickupOtp(
    ctx: CounterContext,
    orderId: ID,
    version: number,
    challengeId: string,
    otp: string,
  ): Promise<ApiResult<{ code: "COLLECTION_AUTHORIZED" }>> {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/authorize-pickup-otp`,
      ),
      { version, challengeId, otp },
    );
  }

  decideOrderCancellation(
    ctx: CounterContext,
    orderId: ID,
    action: "approve-cancellation" | "reject-cancellation" | "cancel-order",
    version: number,
    reason: string,
  ): Promise<
    ApiResult<{
      code:
        | "ORDER_CANCELLED"
        | "ORDER_CANCELLED_REFUND_REVIEW"
        | "CANCELLATION_REJECTED";
    }>
  > {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/${action}`,
      ),
      { version, reason },
    );
  }

  orderSupportCandidates(
    ctx: CounterContext,
    orderId: ID,
    search: string,
  ): Promise<ApiResult<CounterSupportCandidate[]>> {
    const query = this.query(
      ctx,
      `orders/${encodeURIComponent(orderId)}/support-cases`,
    );
    return httpClient.get(
      `${query}&search=${encodeURIComponent(search.trim())}`,
    );
  }

  reportOrderNoShow(
    ctx: CounterContext,
    orderId: ID,
    version: number,
    reason: string,
  ): Promise<ApiResult<CounterNoShowResult>> {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/report-no-show`,
      ),
      { version, reason },
    );
  }

  updateOrderSupport(
    ctx: CounterContext,
    orderId: ID,
    action: CounterOrderSupportAction,
    version: number,
    caseNumber: string,
  ): Promise<ApiResult<{ code: "ORDER_UPDATED" }>> {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/${action}`,
      ),
      { version, credential: caseNumber },
    );
  }

  startOrderTerminal(
    ctx: CounterContext,
    orderId: ID,
    version: number,
  ): Promise<ApiResult<unknown>> {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/start-terminal`,
      ),
      { version },
    );
  }

  simulateAdvanceOrderPayment(
    ctx: CounterContext,
    orderId: ID,
    version: number,
    outcome: "SUCCESS" | "DECLINE" | "CANCEL",
  ): Promise<ApiResult<unknown>> {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/dev-simulate`,
      ),
      { version, outcome },
    );
  }

  recoverOrderTerminal(
    ctx: CounterContext,
    orderId: ID,
    version: number,
    paymentAttemptId: string,
  ): Promise<ApiResult<unknown>> {
    return httpClient.post(
      this.query(
        ctx,
        `orders/${encodeURIComponent(orderId)}/actions/recover-terminal`,
      ),
      { version, paymentAttemptId, confirmedNoSuccessfulPayment: true },
    );
  }

  authorizePickupCode(
    ctx: CounterContext,
    code: string,
    expectedOrderId?: string,
  ): Promise<ApiResult<CounterPickupVerification>> {
    return httpClient.post(this.query(ctx, "orders/pickup/code"), {
      code,
      expectedOrderId,
    });
  }

  verifyPickupQr(
    ctx: CounterContext,
    credential: string,
  ): Promise<ApiResult<CounterPickupVerification>> {
    return httpClient.post(this.query(ctx, "orders/pickup/verify"), {
      credential,
    });
  }

  lookupPickupOrderReference(
    ctx: CounterContext,
    reference: string,
  ): Promise<ApiResult<CounterPickupReferenceLookup>> {
    return httpClient.post(this.query(ctx, "orders/pickup/reference"), {
      reference,
    });
  }

  transactions(
    ctx: CounterContext,
    options: {
      customerUserId?: ID;
      status?: string;
      transactionType?: string;
      paymentMethod?: string;
      search?: string;
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<ApiResult<TransactionHistoryItem[]>> {
    const parameters = new URLSearchParams();
    if (options.customerUserId)
      parameters.set("customerUserId", options.customerUserId);
    if (options.status) parameters.set("status", options.status);
    if (options.transactionType)
      parameters.set("transactionType", options.transactionType);
    if (options.paymentMethod)
      parameters.set("paymentMethod", options.paymentMethod);
    if (options.search) parameters.set("search", options.search);
    parameters.set("limit", String(options.limit ?? 25));
    parameters.set("offset", String(options.offset ?? 0));
    return httpClient.get(
      `${this.query(ctx, "transactions")}&${parameters.toString()}`,
    );
  }

  receipt(
    ctx: CounterContext,
    receiptId: ID,
  ): Promise<ApiResult<TransactionReceipt>> {
    return httpClient.get(
      this.query(ctx, `receipts/${encodeURIComponent(receiptId)}`),
    );
  }

  private query(ctx: CounterContext, suffix: string) {
    return `${this.path(ctx, suffix)}?storeId=${encodeURIComponent(ctx.storeId)}&staffId=${encodeURIComponent(ctx.staffId)}`;
  }
  verifyCorporateCode(
    ctx: CounterContext,
    reference: string,
    staffAssisted: boolean,
    productId: ID,
    code: string,
  ): Promise<ApiResult<{ verified: boolean }>> {
    return httpClient.post(
      this.path(ctx, "purchases/corporate-access/verify"),
      {
        ...(staffAssisted
          ? { counterPurchaseId: reference }
          : { challengeId: reference }),
        productId,
        code,
      },
    );
  }

  simulateRedemptionPoyntPayment(
    ctx: CounterContext,
    transactionId: ID,
    outcome: "SUCCESS" | "DECLINE" | "CANCEL",
  ): Promise<ApiResult<CounterRedemptionCheckout>> {
    return httpClient.post(
      this.path(
        ctx,
        `redemption-transactions/${encodeURIComponent(
          transactionId,
        )}/payment/dev-simulate`,
      ),
      {
        storeId: ctx.storeId,
        staffId: ctx.staffId,
        outcome,
      },
    );
  }

  async customers(ctx: CounterContext): Promise<ApiResult<OrgAdminCustomer[]>> {
    try {
      const result = await httpClient.get<OrgAdminCustomer[]>(
        this.query(ctx, "customers"),
      );

      if (!result.success) return result;

      return apiSuccess(
        await Promise.all(
          result.data.map(async (row) => ({
            ...row,

            userStatusId: await entityStatusApi.resolveStatusId(
              row.userStatusId,
            ),

            organizationUserStatusId: await entityStatusApi.resolveStatusId(
              row.organizationUserStatusId,
            ),
          })),
        ),
      );
    } catch (error) {
      return apiFailure(
        "COUNTER_CUSTOMERS_FAILED",

        error instanceof Error ? error.message : "Unable to load customers",
      );
    }
  }

  redemptionProductChoices(
    ctx: CounterContext,

    subscriptionId: ID,

    itemType: "BENEFIT" | "OFFER",

    itemId: ID,
  ): Promise<
    ApiResult<
      {
        productId: ID;

        productName: string;

        productCode?: string | null;
      }[]
    >
  > {
    const query =
      `storeId=${encodeURIComponent(ctx.storeId)}` +
      `&staffId=${encodeURIComponent(ctx.staffId)}` +
      `&subscriptionId=${encodeURIComponent(subscriptionId)}` +
      `&itemType=${itemType}` +
      `&itemId=${encodeURIComponent(itemId)}`;

    return httpClient.get(
      `${this.path(ctx, "redemption-product-choices")}?${query}`,
    );
  }

  pendingTransactions(
    ctx: CounterContext,

    limit = 50,

    offset = 0,
  ): Promise<ApiResult<CounterPendingTransaction[]>> {
    return httpClient.get(
      `${this.query(ctx, "pending-transactions")}&limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}`,
    );
  }

  customerPendingTransactions(
    ctx: CounterContext,

    customerUserId: ID,
  ): Promise<ApiResult<CounterPendingTransaction[]>> {
    return httpClient.get(
      this.query(
        ctx,

        `customers/${encodeURIComponent(customerUserId)}/pending-transactions`,
      ),
    );
  }

  async subscriptions(
    ctx: CounterContext,
  ): Promise<ApiResult<CounterSubscription[]>> {
    try {
      const result = await httpClient.get<CounterSubscription[]>(
        this.query(ctx, "subscriptions"),
      );

      if (!result.success) return result;

      return apiSuccess(
        await Promise.all(
          result.data.map(async (row) => ({
            ...row,

            subscriptionStatusId: await entityStatusApi.resolveStatusId(
              row.subscriptionStatusId,
            ),
          })),
        ),
      );
    } catch (error) {
      return apiFailure(
        "COUNTER_SUBSCRIPTIONS_FAILED",

        error instanceof Error ? error.message : "Unable to load subscriptions",
      );
    }
  }

  subscriptionBenefits(
    ctx: CounterContext,

    subscriptionId: ID,
  ): Promise<ApiResult<Benefit[]>> {
    return httpClient.get<Benefit[]>(
      `${this.path(
        ctx,

        `subscriptions/${encodeURIComponent(subscriptionId)}/benefits`,
      )}?storeId=${encodeURIComponent(ctx.storeId)}&staffId=${encodeURIComponent(
        ctx.staffId,
      )}`,
    );
  }

  redemptionSelection(
    ctx: CounterContext,

    subscriptionId: ID,

    customerUserId: ID,
  ): Promise<ApiResult<CounterRedemptionSelection>> {
    return httpClient.get(
      `${this.path(ctx, `subscriptions/${encodeURIComponent(subscriptionId)}/redemption-selection`)}?storeId=${encodeURIComponent(ctx.storeId)}&staffId=${encodeURIComponent(ctx.staffId)}&customerUserId=${encodeURIComponent(customerUserId)}`,
    );
  }

  createRedemptionTransaction(
    ctx: CounterContext,

    subscriptionId: ID,

    benefitIds: ID[],

    offerIds: ID[],

    redemptionMethod: string,

    productSelections: Record<string, ID> = {},
  ): Promise<ApiResult<CounterRedemptionTransaction>> {
    return httpClient.post(this.path(ctx, "redemption-transactions"), {
      storeId: ctx.storeId,

      staffId: ctx.staffId,

      subscriptionId,

      benefitIds,

      offerIds,

      redemptionMethod,

      productSelections,
    });
  }

  async redemptions(
    ctx: CounterContext,
  ): Promise<ApiResult<OrgAdminRedemption[]>> {
    try {
      const result = await httpClient.get<OrgAdminRedemption[]>(
        this.query(ctx, "redemptions"),
      );

      if (!result.success) return result;

      return apiSuccess(
        await Promise.all(
          result.data.map(async (row) => ({
            ...row,

            redemptionStatusId: await entityStatusApi.resolveStatusId(
              row.redemptionStatusId,
            ),
          })),
        ),
      );
    } catch (error) {
      return apiFailure(
        "COUNTER_REDEMPTIONS_FAILED",

        error instanceof Error ? error.message : "Unable to load redemptions",
      );
    }
  }

  qrSamples(ctx: CounterContext): Promise<ApiResult<CounterQr[]>> {
    return httpClient.get(this.query(ctx, "qr-samples"));
  }

  staffName(ctx: CounterContext): Promise<ApiResult<string | null>> {
    return httpClient.get(this.query(ctx, "staff-name"));
  }

  eligibility(
    ctx: CounterContext,

    subscriptionId: ID,

    benefitIds: ID[],
  ): Promise<ApiResult<CounterEligibility[]>> {
    return httpClient.post(this.path(ctx, "eligibility"), {
      storeId: ctx.storeId,

      staffId: ctx.staffId,

      subscriptionId,

      benefitIds,
    });
  }

  // Kept only for compatibility; the backend deliberately rejects direct Counter purchases.

  purchase(
    ctx: CounterContext,

    request: Omit<CounterPurchase, "storeId" | "staffId">,
  ): Promise<ApiResult<CounterPurchaseResult>> {
    return httpClient.post(this.path(ctx, "purchases"), {
      ...request,

      storeId: ctx.storeId,

      staffId: ctx.staffId,
    });
  }

  purchaseQuote(
    ctx: CounterContext,

    planId: ID,

    customerUserId?: ID,

    explicitOfferId?: ID,
  ): Promise<ApiResult<MembershipPurchaseQuote>> {
    return httpClient.get(
      `${this.query(ctx, "purchases/quote")}&planId=${encodeURIComponent(planId)}${customerUserId ? `&customerUserId=${encodeURIComponent(customerUserId)}` : ""}${explicitOfferId ? `&explicitOfferId=${encodeURIComponent(explicitOfferId)}` : ""}`,
    );
  }

  resolveMembershipPurchaseOfferQr(
    ctx: CounterContext,

    token: string,
  ): Promise<ApiResult<CounterMembershipOfferQr>> {
    return httpClient.post(this.query(ctx, "purchases/offers/qr/resolve"), {
      token,
    });
  }

  requestPurchaseOtp(
    ctx: CounterContext,

    phone: string,

    purchase: Omit<CounterPurchase, "storeId" | "staffId">,

    regionCode?: string,

    counterPurchaseId?: ID,
  ): Promise<ApiResult<CounterPurchaseOtpChallenge>> {
    return httpClient.post(this.path(ctx, "purchases/otp/request"), {
      phone,

      regionCode,

      counterPurchaseId,

      purchase: {
        ...purchase,

        storeId: ctx.storeId,

        staffId: ctx.staffId,
      },
    });
  }

  verifyPurchaseOtp(
    ctx: CounterContext,

    challengeId: string,

    otp: string,
  ): Promise<ApiResult<boolean>> {
    return httpClient.post(this.path(ctx, "purchases/otp/complete"), {
      challengeId,

      otp,
    });
  }

  finalizePurchaseOtp(
    ctx: CounterContext,

    challengeId: string,
  ): Promise<ApiResult<CounterPurchaseResult>> {
    return httpClient.post(this.path(ctx, "purchases/otp/finalize"), {
      challengeId,
    });
  }

  prepareStaffAssistedPurchase(
    ctx: CounterContext,
    purchase: { planId: ID; customerUserId: ID },
  ): Promise<ApiResult<string>> {
    return httpClient.post(this.path(ctx, "purchases/staff-assisted/prepare"), {
      storeId: ctx.storeId,
      staffId: ctx.staffId,
      ...purchase,
    });
  }

  startPurchasePayment(
    ctx: CounterContext,
    reference: string,
    idempotencyKey: string,
    productId?: ID,
    explicitOfferId?: ID,
    staffAssisted = false,
  ): Promise<ApiResult<PaymentIntent>> {
    return httpClient.post(this.path(ctx, "purchases/payment/start"), {
      ...(staffAssisted
        ? { counterPurchaseId: reference }
        : { challengeId: reference }),
      idempotencyKey,
      explicitOfferId,
      returnContext: productId ? { productId } : undefined,
    });
  }

  startRemoteTerminalPayment(
    ctx: CounterContext,

    commerceTransactionId: ID,
  ): Promise<
    ApiResult<{
      commerceTransactionId: ID;

      referenceId: string;

      status: string;
    }>
  > {
    return httpClient.post(
      this.path(ctx, "purchases/payment/remote-terminal/start"),

      {
        commerceTransactionId,

        storeId: ctx.storeId,

        staffId: ctx.staffId,
      },
    );
  }

  payment(
    organizationId: ID,

    paymentIntentId: ID,
  ): Promise<ApiResult<PaymentConfirmation>> {
    return httpClient.get(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/payments/${encodeURIComponent(paymentIntentId)}`,
    );
  }

  startCashPayment(
    ctx: CounterContext,
    reference: string,
    idempotencyKey: string,
    explicitOfferId?: ID,
    staffAssisted = false,
  ): Promise<ApiResult<PaymentIntent>> {
    return httpClient.post(this.path(ctx, "purchases/payment/cash/start"), {
      ...(staffAssisted
        ? { counterPurchaseId: reference }
        : { challengeId: reference }),
      idempotencyKey,
      explicitOfferId,
    });
  }

  confirmCashPayment(
    ctx: CounterContext,

    paymentIntentId: ID,
  ): Promise<ApiResult<PaymentConfirmation>> {
    return httpClient.post(this.path(ctx, "purchases/payment/cash/confirm"), {
      paymentIntentId,
    });
  }

  confirmTestPayment(
    organizationId: ID,

    paymentIntentId: ID,
  ): Promise<ApiResult<PaymentConfirmation>> {
    return httpClient.post(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/payments/${encodeURIComponent(paymentIntentId)}/test-result`,

      { status: "SUCCEEDED" },
    );
  }

  confirmMonerisPayment(
    organizationId: ID,

    paymentIntentId: ID,

    temporaryToken: string,
  ): Promise<ApiResult<PaymentConfirmation>> {
    return httpClient.post(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/payments/${encodeURIComponent(paymentIntentId)}/moneris/confirm`,

      { temporaryToken },
    );
  }

  // Kept only for compatibility; the backend deliberately rejects direct manual redemptions.

  redeem(
    ctx: CounterContext,

    subscriptionId: ID,

    benefitIds: ID[],
  ): Promise<ApiResult<CounterRedemption[]>> {
    return httpClient.post(this.path(ctx, "redemptions"), {
      storeId: ctx.storeId,

      staffId: ctx.staffId,

      subscriptionId,

      benefitIds,
    });
  }

  requestRedemptionOtp(
    ctx: CounterContext,

    phone: string,

    subscriptionId: ID,

    benefitIds: ID[],

    offerIds: ID[],

    productSelections: Record<string, ID>,

    regionCode?: string,
  ): Promise<ApiResult<CounterOtpChallenge>> {
    return httpClient.post(this.path(ctx, "redemptions/otp/request"), {
      phone,

      regionCode,

      redemption: {
        storeId: ctx.storeId,

        staffId: ctx.staffId,

        subscriptionId,

        benefitIds,

        offerIds,

        productSelections,
      },
    });
  }

  redemptionQuote(
    ctx: CounterContext,

    subscriptionId: ID,

    benefitIds: ID[],

    offerIds: ID[],

    productSelections: Record<string, ID>,
  ): Promise<ApiResult<CounterRedemptionQuote>> {
    return httpClient.post(this.path(ctx, "redemptions/quote"), {
      storeId: ctx.storeId,

      staffId: ctx.staffId,

      subscriptionId,

      benefitIds,

      offerIds,

      productSelections,
    });
  }

  completeRedemptionOtp(
    ctx: CounterContext,

    challengeId: string,

    otp: string,
  ): Promise<ApiResult<CounterRedemptionTransaction>> {
    return httpClient.post(this.path(ctx, "redemptions/otp/complete"), {
      challengeId,

      otp,
    });
  }

  redeemQr(
    ctx: CounterContext,

    token: string,
  ): Promise<ApiResult<CounterRedemption[]>> {
    return httpClient.post(this.path(ctx, "qr-redemptions"), {
      storeId: ctx.storeId,

      staffId: ctx.staffId,

      token,
    });
  }

  resolveRedemptionTransactionQr(
    ctx: CounterContext,

    qrReference: string,
  ): Promise<ApiResult<CounterRedemptionTransaction>> {
    return httpClient.post(
      this.query(ctx, `redemption-qr/${encodeURIComponent(qrReference)}`),

      {},
    );
  }

  validateRedemptionTransaction(
    ctx: CounterContext,

    transactionId: ID,
  ): Promise<ApiResult<CounterRedemptionTransactionValidation[]>> {
    return httpClient.get(
      this.query(
        ctx,

        `redemption-transactions/${encodeURIComponent(transactionId)}/validation`,
      ),
    );
  }

  executeRedemptionTransaction(
    ctx: CounterContext,

    transactionId: ID,
  ): Promise<ApiResult<CounterRedemptionTransaction>> {
    return httpClient.post(
      this.path(
        ctx,

        `redemption-transactions/${encodeURIComponent(transactionId)}/execute`,
      ),

      { storeId: ctx.storeId, staffId: ctx.staffId },
    );
  }

  prepareRedemptionCheckout(
    ctx: CounterContext,

    transactionId: ID,

    reviewHash?: string,
  ): Promise<ApiResult<CounterRedemptionCheckout>> {
    return httpClient.post(
      this.path(
        ctx,

        `redemption-transactions/${encodeURIComponent(transactionId)}/checkout`,
      ),

      {
        storeId: ctx.storeId,

        staffId: ctx.staffId,

        reviewHash,
      },
    );
  }

  redemptionCheckoutReview(
    ctx: CounterContext,

    transactionId: ID,
  ): Promise<ApiResult<CounterRedemptionCheckoutReview>> {
    return httpClient.get(
      `${this.path(ctx, `redemption-transactions/${encodeURIComponent(transactionId)}/checkout/review`)}?storeId=${encodeURIComponent(ctx.storeId)}&staffId=${encodeURIComponent(ctx.staffId)}`,
    );
  }

  redemptionCheckout(
    ctx: CounterContext,

    transactionId: ID,
  ): Promise<ApiResult<CounterRedemptionCheckout>> {
    return httpClient.get(
      `${this.path(
        ctx,

        `redemption-transactions/${encodeURIComponent(transactionId)}/checkout`,
      )}?storeId=${encodeURIComponent(ctx.storeId)}&staffId=${encodeURIComponent(
        ctx.staffId,
      )}`,
    );
  }

  acknowledgeRedemptionPricing(
    ctx: CounterContext,

    transactionId: ID,

    pricingReconciliationHash: string,
  ): Promise<ApiResult<CounterRedemptionCheckout>> {
    return httpClient.post(
      this.path(
        ctx,

        `redemption-transactions/${encodeURIComponent(transactionId)}/checkout/pricing/acknowledge`,
      ),

      {
        storeId: ctx.storeId,

        staffId: ctx.staffId,

        pricingReconciliationHash,
      },
    );
  }

  startRedemptionRemoteTerminalPayment(
    ctx: CounterContext,

    transactionId: ID,
  ): Promise<ApiResult<CounterRedemptionPaymentDispatch>> {
    return httpClient.post(
      this.path(
        ctx,

        `redemption-transactions/${encodeURIComponent(
          transactionId,
        )}/payment/remote-terminal/start`,
      ),

      {
        storeId: ctx.storeId,

        staffId: ctx.staffId,
      },
    );
  }

  startRedemptionCashPayment(
    ctx: CounterContext,

    transactionId: ID,
  ): Promise<ApiResult<CounterRedemptionCheckout>> {
    return httpClient.post(
      this.path(
        ctx,

        `redemption-transactions/${encodeURIComponent(transactionId)}/payment/cash/start`,
      ),

      {
        storeId: ctx.storeId,

        staffId: ctx.staffId,
      },
    );
  }

  confirmRedemptionCashPayment(
    ctx: CounterContext,

    transactionId: ID,
  ): Promise<ApiResult<CounterRedemptionCheckout>> {
    return httpClient.post(
      this.path(
        ctx,

        `redemption-transactions/${encodeURIComponent(transactionId)}/payment/cash/confirm`,
      ),

      {
        storeId: ctx.storeId,

        staffId: ctx.staffId,
      },
    );
  }

  closeRedemptionUnpaid(
    ctx: CounterContext,
    transactionId: ID,
  ): Promise<ApiResult<boolean>> {
    return httpClient.post(
      this.path(
        ctx,
        `redemption-transactions/${encodeURIComponent(transactionId)}/payment/close-unpaid`,
      ),
      {
        storeId: ctx.storeId,
        staffId: ctx.staffId,
        confirmed: true,
      },
    );
  }

  confirmRedemptionTestPayment(
    ctx: CounterContext,

    transactionId: ID,

    status: "SUCCEEDED" | "FAILED" | "CANCELLED" = "SUCCEEDED",
  ): Promise<ApiResult<CounterRedemptionCheckout>> {
    return httpClient.post(
      this.path(
        ctx,

        `redemption-transactions/${encodeURIComponent(
          transactionId,
        )}/payment/test-result`,
      ),

      {
        storeId: ctx.storeId,

        staffId: ctx.staffId,

        status,
      },
    );
  }
}
