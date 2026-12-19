import { useLocalSearchParams, useRouter } from "expo-router";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  RedemptionProductPicker,
  type RedemptionItemChoice,
  type RedemptionProductSelectionState,
} from "@/src/ui/domain/RedemptionProductPicker";

import type {
  CountryReference,
  Customer,
  MembershipOption,
  MembershipProduct,
  Status,
  Staff,
  StaffStoreAssignment,
  Store,
  OfferRedemptionResult,
} from "@/src/core";

import { RedemptionMethod, RedemptionResult, services } from "@/src/core";

import { APP_ROUTES } from "@/src/constants/navigation";
import { counterCheckout } from "@/src/core/services/counter-checkout";
import { trackActivity } from "@/src/core/services/activity-audit";
import { useCounterSession } from "@/src/core/services/counter-session-context";
import {
  eligibleCounterStores,
  selectCounterStaff,
} from "@/src/core/services/counter-context-selection";
import { useAuth, useBusiness, useTranslation } from "@/src/providers";
import { COLORS, RADIUS, SPACING } from "@/src/theme/colors";
import { getSubscriptionPeriodLabel } from "@/src/core/domain/membership-helpers";
import { formatTransactionMoney } from "@/src/core/domain/savings-display";
import { storage } from "@/src/utils/storage";
import { httpClient } from "@/src/data/api/http-client";
import {
  CustomerForm,
  type CustomerFormSubmitResult,
} from "@/src/ui/admin/CustomerForm";
import type {
  CounterRedemptionCheckout,
  CounterRedemptionCheckoutReview,
  CounterRedemptionPaymentAttemptSummary,
  CounterRedemptionQuote,
  CounterRedemptionTransaction,
  CounterRedemptionTransactionValidation,
} from "@/src/data/api/counter-api";
import type { CounterRedemptionSelection } from "@/src/data/api/counter-api";
import { CounterApi, type CounterOrder } from "@/src/data/api/counter-api";
import {
  counterFinancialComplete,
  counterFinancialReviewAvailable,
} from "@/src/ui/domain/counter-financial-state";
import { CounterOrderVerification } from "@/src/ui/domain/CounterOrdersDashboard";
import { CounterOrderSearch } from "@/src/ui/domain/CounterOrderSearch";

const existingOrderApi = new CounterApi();

type Mode = "qr" | "phone" | "assisted" | "new";

const MAX_PHONE_DIGITS = 10;

const OTP_LENGTH = 6;

const normalizePhone = (value: string): string =>
  value.replace(/\D/g, "").slice(-MAX_PHONE_DIGITS);

const normalizeOtp = (value: string): string =>
  value.replace(/\D/g, "").slice(0, OTP_LENGTH);

function RedemptionSavingsRow({
  amountMinor,
  currency,
}: {
  amountMinor?: number | null;
  currency?: string | null;
}) {
  const estimate =
    amountMinor != null && amountMinor >= 0
      ? formatTransactionMoney(amountMinor, currency)
      : undefined;

  return (
    <View
      testID="counter-redemption-estimated-savings"
      style={[
        styles.ctxRow,
        {
          gap: SPACING.sm,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: COLORS.border,
          marginTop: SPACING.xs,
          paddingTop: SPACING.sm,
        },
      ]}
    >
      <Text style={[styles.ctxLabel, { flex: 1 }]}>
        Estimated Savings on This Redemption
      </Text>
      <Text style={[styles.ctxValue, { flexShrink: 1, textAlign: "right" }]}>
        {estimate ?? "Savings estimate unavailable"}
      </Text>
    </View>
  );
}

type CounterResult = RedemptionResult | OfferRedemptionResult;

type DynamicRedemptionStage = "scan" | "review" | "success";
type PendingCounterRedemptionPayment = {
  organizationId: string;
  storeId: string;
  staffId: string;
  redemptionTransactionId: string;
  commerceTransactionId: string;
  pollingWindowStartedAt: number;
};

const COUNTER_REDEMPTION_PAYMENT_STORAGE_PREFIX =
  "counter-redemption-terminal-payment";
const COUNTER_REDEMPTION_PAYMENT_POLL_INTERVAL_MS = 2_000;
const COUNTER_REDEMPTION_PAYMENT_AUTO_POLL_WINDOW_MS = 120_000;

const ENABLE_DEV_POYNT_SIMULATOR =
  process.env.EXPO_PUBLIC_ENABLE_POYNT_SIMULATOR === "true";

type DevPoyntOutcome = "SUCCESS" | "DECLINE" | "CANCEL";

const ACTIVE_TERMINAL_ATTEMPT_STATUSES = new Set([
  "DISPATCHING",
  "DISPATCHED",
  "RECEIVED",
  "STARTED",
]);
const FAILED_TERMINAL_ATTEMPT_STATUSES = new Set(["FAILED", "CANCELLED"]);

const isActiveTerminalAttempt = (checkout: CounterRedemptionCheckout) =>
  checkout.latestPaymentAttempt?.providerStatus != null &&
  ACTIVE_TERMINAL_ATTEMPT_STATUSES.has(
    checkout.latestPaymentAttempt.providerStatus,
  );

const isFailedTerminalAttempt = (checkout: CounterRedemptionCheckout) =>
  checkout.latestPaymentAttempt?.providerStatus != null &&
  FAILED_TERMINAL_ATTEMPT_STATUSES.has(
    checkout.latestPaymentAttempt.providerStatus,
  );

// Polling is a bounded UI session, never evidence of financial failure.
const hasActiveOrUnknownPayment = (checkout: CounterRedemptionCheckout) =>
  checkout.commerceStatus === "PROVIDER_IN_PROGRESS" ||
  isActiveTerminalAttempt(checkout) ||
  checkout.latestPaymentAttempt?.unresolvedPayment === true ||
  (!!checkout.latestPaymentAttempt &&
    !isFailedTerminalAttempt(checkout) &&
    checkout.latestPaymentAttempt.providerStatus !== "SUCCEEDED");

// Missing terminal-attempt history is not positive proof of non-payment.
// An ORDER_CREATED checkout can be shown as actionable, but a recovered
// no-attempt checkout additionally requires explicit staff verification below.
// Final payment safety is enforced by the server on the mutating start call.
const canStartAnotherPayment = (checkout: CounterRedemptionCheckout) => {
  if (
    checkout.redemptionStatus !== "PENDING" ||
    checkout.commerceStatus !== "ORDER_CREATED" ||
    checkout.cashPaymentStatus === "PENDING" ||
    hasActiveOrUnknownPayment(checkout) ||
    checkout.latestPaymentAttempt?.providerStatus === "SUCCEEDED"
  )
    return false;
  if (checkout.latestPaymentAttempt) {
    return (
      isFailedTerminalAttempt(checkout) &&
      checkout.latestPaymentAttempt.retryAllowed === true
    );
  }
  return true;
};

const isPaidAwaitingCollection = (checkout: CounterRedemptionCheckout) =>
  Boolean(
    checkout.fulfillmentOrderId &&
    checkout.commerceStatus === "PROVIDER_SUCCEEDED",
  );

const paymentAttemptStatusLabel = (status?: string | null) => {
  switch (status) {
    case "DISPATCHING":
      return "Request being sent";
    case "DISPATCHED":
      return "Request sent to terminal";
    case "RECEIVED":
      return "Terminal request received";
    case "STARTED":
      return "Terminal is processing payment";
    case "SUCCEEDED":
      return "Payment confirmed";
    case "FAILED":
      return "Payment declined";
    case "CANCELLED":
      return "Payment cancelled";
    default:
      return status ? status.replaceAll("_", " ") : "Outcome unknown";
  }
};

const paymentAttemptOutcomeLabel = (
  attempt?: CounterRedemptionPaymentAttemptSummary | null,
) => {
  if (!attempt) return "Payment outcome unresolved";
  // SQL includes actively dispatched payments in unresolvedPayment.
  // Active is a monitoring state, not an instruction to stop polling.
  if (ACTIVE_TERMINAL_ATTEMPT_STATUSES.has(attempt.providerStatus ?? ""))
    return "Payment processing";
  if (attempt.unresolvedPayment) return "Payment outcome unresolved";
  switch (attempt.providerStatus) {
    case "SUCCEEDED":
      return "Payment successful";
    case "FAILED":
      return "Payment declined";
    case "CANCELLED":
      return "Payment cancelled";
    case "DISPATCHING":
    case "DISPATCHED":
    case "RECEIVED":
    case "STARTED":
      return "Payment processing";
    default:
      return "Payment outcome unresolved";
  }
};

type RedemptionCheckoutStage =
  | "idle"
  | "preparing"
  | "ready"
  | "waiting"
  | "failed"
  | "complete";

const RESULT_STYLE: Record<CounterResult["kind"], { fg: string; bg: string }> =
  {
    SUCCESS: {
      fg: "#15803D",
      bg: "#DCFCE7",
    },
    PARTIAL: {
      fg: "#B45309",
      bg: "#FEF3C7",
    },
    FAILED: {
      fg: "#B91C1C",
      bg: "#FEE2E2",
    },
    INVALID: {
      fg: "#B91C1C",
      bg: "#FEE2E2",
    },
    ALREADY_USED: {
      fg: "#B45309",
      bg: "#FEF3C7",
    },
    INELIGIBLE: {
      fg: "#B91C1C",
      bg: "#FEE2E2",
    },
    USAGE_LIMIT_REACHED: {
      fg: "#B45309",
      bg: "#FEF3C7",
    },
    OUTSIDE_VALIDITY: {
      fg: "#B91C1C",
      bg: "#FEE2E2",
    },
  };

/** Presentation only. Financial and verification evidence always comes from the server. */
function CounterOrderFinancialReview({ order }: { order: CounterOrder }) {
  const money = (amount?: number | null) =>
    formatTransactionMoney(amount, order.currencyCode) ?? "Unavailable";
  const [showDetails, setShowDetails] = useState(false);
  const lifecycle = order.lifecycle;
  const complete = counterFinancialComplete(order);
  const reviewAvailable = counterFinancialReviewAvailable(order);
  const due = lifecycle?.outstandingMinor;
  const amountToShow = due ?? order.totalMinor;
  // The order discount is already reflected in the total. Never subtract it again.
  const discount = order.discountMinor;
  const paymentLabel = (() => {
    switch (lifecycle?.payment) {
      case "VERIFIED_ONLINE":
        return "Paid online";
      case "VERIFIED_AT_COUNTER":
        return "Paid at counter";
      case "NO_PAYMENT_REQUIRED":
        return "No payment required";
      case "PAYMENT_REQUIRED":
        return "Payment due";
      case "PAYMENT_UNRESOLVED":
        return "Payment unconfirmed";
      case "CASH_CONFIRMATION_REQUIRED":
        return "Confirm cash";
      case "CASH_RECOVERY_READY":
        return "Cash recovery available";
      case "FINANCIAL_EXCEPTION":
        return "Payment needs review";
      case "REFUND_CONFLICT":
        return "Refund needs review";
      default:
        return "Payment not confirmed";
    }
  })();

  return (
    <View style={styles.receiptPanel} testID="counter-order-financial-review">
      <View style={styles.compactHeader}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={styles.compactEyebrow}>ORDER · {order.reference}</Text>
          <Text style={styles.receiptCustomer} numberOfLines={2}>
            {order.customerName ?? "Customer name unavailable"}
          </Text>
          <Text style={styles.compactMeta} numberOfLines={2}>
            {order.storeName} ·{" "}
            {lifecycle?.verificationMethod
              ? `${lifecycle.verificationMethod.replaceAll("_", " ")} verified`
              : "Verification pending"}
          </Text>
        </View>
        <View style={styles.compactStatus}>
          <Text style={styles.compactStatusText}>{paymentLabel}</Text>
        </View>
      </View>

      <View style={styles.compactItems}>
        {order.items.map((line) => (
          <View key={line.id} style={styles.compactItem}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.compactItemName}>
                {line.name} × {line.quantity}
              </Text>
            </View>
            <Text style={styles.compactItemAmount}>
              {money(line.subtotalMinor)}
            </Text>
          </View>
        ))}
      </View>

      <View style={styles.receiptBreakdown}>
        <Text style={styles.compactMeta}>
          Subtotal {money(order.subtotalMinor)}
        </Text>
        <Text style={styles.compactMeta}>
          Discount {discount != null && discount > 0 ? "−" : ""}
          {money(discount)}
        </Text>
        <Text style={styles.compactMeta}>Tax {money(order.taxMinor)}</Text>
      </View>

      {discount != null && discount > 0 ? (
        <View style={styles.receiptSavings} testID="counter-order-savings-row">
          <Text style={styles.receiptSavingsText}>Savings from discounts</Text>
          <Text style={styles.receiptSavingsAmount}>{money(discount)}</Text>
        </View>
      ) : null}

      <View style={styles.receiptAmountRow}>
        <Text style={styles.receiptAmountLabel}>
          {due != null && due > 0
            ? "AMOUNT TO COLLECT"
            : due === 0
              ? "AMOUNT DUE"
              : "ORDER TOTAL"}
        </Text>
        <Text
          style={styles.receiptAmount}
          adjustsFontSizeToFit
          numberOfLines={1}
        >
          {money(amountToShow)}
        </Text>
      </View>
      {due != null && due !== order.totalMinor ? (
        <Text style={styles.compactMeta}>
          Order total: {money(order.totalMinor)}
        </Text>
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: showDetails }}
        onPress={() => setShowDetails((current) => !current)}
        style={styles.compactDetailsButton}
      >
        <Text style={styles.compactDetailsText}>
          {showDetails ? "Hide order details ▲" : "View order details ▼"}
        </Text>
      </Pressable>
      {showDetails ? (
        <View style={styles.compactDetails}>
          <Text style={styles.compactMeta}>
            Order status: {order.status.replaceAll("_", " ")}
          </Text>
          <Text style={styles.compactMeta}>Payment: {paymentLabel}</Text>
          {order.items.map((line) => (
            <View key={line.id} style={{ gap: 2 }}>
              <Text style={styles.compactMeta}>
                {line.name} — {line.quantity} × {money(line.unitPriceMinor)}
              </Text>
              {line.discountMinor != null && line.discountMinor > 0 ? (
                <Text style={styles.compactDiscount}>
                  Item discount: −{money(line.discountMinor)}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}

      {complete ? (
        <View style={styles.orderReviewSuccess}>
          <Text style={styles.orderReviewSuccessTitle}>
            ✓ Verified · Payment satisfied
          </Text>
          <Text style={styles.orderReviewSuccessDetail}>
            Continue in Orders for preparation and handover. No benefit has been
            consumed here.
          </Text>
        </View>
      ) : !reviewAvailable ? (
        <View style={styles.orderReviewWarning}>
          <Text style={styles.orderReviewWarningText}>
            Order pricing is incomplete. Refresh before payment.
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export default function StaffCounter() {
  // Keep Counter input fields visible above the mobile keyboard.
  const counterScrollRef = useRef<ScrollView>(null);

  const revealCounterFocusedInput = useCallback(() => {
    if (Platform.OS === "web") {
      const reveal = () => {
        const active = document.activeElement;
        if (
          active instanceof HTMLElement &&
          active.matches("input, textarea, [contenteditable='true']")
        ) {
          active.scrollIntoView({
            block: "nearest",
            inline: "nearest",
            behavior: "smooth",
          });
        }
      };

      requestAnimationFrame(reveal);
      return;
    }

    requestAnimationFrame(() => {
      const focusedInput = TextInput.State.currentlyFocusedInput();
      if (!focusedInput) return;

      counterScrollRef.current?.scrollResponderScrollNativeHandleToKeyboard(
        focusedInput,
        24,
        true,
      );
    });
  }, []);

  useEffect(() => {
    if (Platform.OS === "web") {
      const viewport = window.visualViewport;

      const onViewportResize = () => {
        requestAnimationFrame(revealCounterFocusedInput);
      };

      viewport?.addEventListener("resize", onViewportResize);

      return () => {
        viewport?.removeEventListener("resize", onViewportResize);
      };
    }

    const listener = Keyboard.addListener(
      "keyboardDidShow",
      revealCounterFocusedInput,
    );

    return () => listener.remove();
  }, [revealCounterFocusedInput]);

  const { organization } = useBusiness();
  const { session, hasCapability } = useAuth();

  const router = useRouter();

  const params = useLocalSearchParams<{
    organizationId?: string;
    staffId?: string;
    storeId?: string;
    source?: string;
    resumeTransactionId?: string | string[];
  }>();
  const requestedResumeTransactionId = Array.isArray(params.resumeTransactionId)
    ? params.resumeTransactionId[0]
    : params.resumeTransactionId;

  const { t, formatMoney } = useTranslation();

  const {
    context: counterSessionContext,
    setContext: setCounterSessionContext,
  } = useCounterSession();

  const orgId = params.organizationId ?? organization.id;

  const [counterOrganization, setCounterOrganization] = useState<
    typeof organization | null
  >(null);
  const [productSelection, setProductSelection] =
    useState<RedemptionProductSelectionState>({
      selections: {},
      ready: false,
    });

  const [activeStaffMembers, setActiveStaffMembers] = useState<Staff[]>([]);
  const [staffNamesById, setStaffNamesById] = useState<Record<string, string>>(
    {},
  );
  const [counterStores, setCounterStores] = useState<Store[]>([]);
  const [counterAssignments, setCounterAssignments] = useState<
    StaffStoreAssignment[]
  >([]);
  const [activeStoreStatusId, setActiveStoreStatusId] = useState("");
  const [activeAssignmentStatusId, setActiveAssignmentStatusId] = useState("");
  const [loadedOrgId, setLoadedOrgId] = useState("");

  const [selectedStaffId, setSelectedStaffId] = useState("");
  const [selectedStoreId, setSelectedStoreId] = useState("");
  const [authenticatedStaffId, setAuthenticatedStaffId] = useState("");

  const [staffPickerVisible, setStaffPickerVisible] = useState(false);
  const [storePickerVisible, setStorePickerVisible] = useState(false);

  const [counterStaff, setCounterStaff] = useState<Staff | null>(null);

  const [counterStaffName, setCounterStaffName] = useState("");

  const staffId = loadedOrgId === orgId ? (counterStaff?.id ?? "") : "";
  const staffRole =
    counterStaff?.designation?.trim() || counterStaff?.role || null;

  const [store, setStore] = useState<Store | null>(null);

  // Present operational times in the selected Store's configured timezone,
  // regardless of the device/browser timezone. Keep elapsed polling intervals
  // based on Date.now(); this is presentation only.
  const formatCounterTimestamp = (at: Date = new Date()): string => {
    const timeZone = store?.timezone?.trim() || "UTC";
    const clock = new Intl.DateTimeFormat(undefined, {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    }).format(at);
    const zonePart = (style: "short" | "long") =>
      new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: style })
        .formatToParts(at)
        .find((part) => part.type === "timeZoneName")?.value;
    let zoneName = zonePart("short") || "UTC";
    // Certain JS engines emit GMT-5 where North American staff expect EST.
    // Derive the abbreviation from the timezone's actual DST-aware long name,
    // not from a fixed offset or a hard-coded Store/country.
    if (/^(?:GMT|UTC)[+-]\d/.test(zoneName)) {
      const longName = zonePart("long") || "";
      const match =
        /^(Eastern|Central|Mountain|Pacific|Atlantic|Newfoundland) (Standard|Daylight) Time$/.exec(
          longName,
        );
      if (match) {
        const initials = {
          Eastern: "E",
          Central: "C",
          Mountain: "M",
          Pacific: "P",
          Atlantic: "A",
          Newfoundland: "N",
        } as const;
        zoneName = `${initials[match[1] as keyof typeof initials]}${match[2] === "Daylight" ? "D" : "S"}T`;
      }
    }
    return `${clock} ${zoneName}`;
  };

  const storeId = loadedOrgId === orgId ? (store?.id ?? "") : "";
  const principalStaffIsCurrent =
    loadedOrgId === orgId &&
    activeStaffMembers.some((item) => item.id === authenticatedStaffId);
  const selectedStaff =
    loadedOrgId === orgId
      ? selectCounterStaff(
          activeStaffMembers,
          authenticatedStaffId,
          session?.posContext?.staffId ?? authenticatedStaffId,
        )
      : null;
  const eligibleStores =
    selectedStaff && activeStoreStatusId && activeAssignmentStatusId
      ? eligibleCounterStores(
          selectedStaff,
          counterStores,
          counterAssignments,
          activeStoreStatusId,
          activeAssignmentStatusId,
        )
      : null;
  const storeChoices = eligibleStores?.primary
    ? [eligibleStores.primary]
    : (eligibleStores?.assigned ?? []);

  const [action, setAction] = useState<"redeem" | "sell">("redeem");

  const [mode, setMode] = useState<Mode>("qr");

  const [availableForSale, setAvailableForSale] = useState<MembershipProduct[]>(
    [],
  );

  /*
   * New Customer
   *
   * Counter reuses the same CustomerForm as Org Admin. The form
   * collects the complete customer details first. The customer is not persisted
   * here; the single purchase-bound OTP is requested after a membership is selected.
   */
  const [countries, setCountries] = useState<CountryReference[]>([]);

  const [userStatuses, setUserStatuses] = useState<Status[]>([]);

  // True when the entered phone already belongs to an existing canonical User.
  const [newCustomerWasExisting, setNewCustomerWasExisting] = useState(false);

  /*
   * Redemption result
   */
  const [result, setResult] = useState<CounterResult | null>(null);

  const [error, setError] = useState("");

  const [busy, setBusy] = useState(false);

  const [simulatingPoyntOutcome, setSimulatingPoyntOutcome] =
    useState<DevPoyntOutcome | null>(null);

  const [pickupSimulatorExpanded, setPickupSimulatorExpanded] = useState(false);
  /*
   * QR
   */
  const [tokenText, setTokenText] = useState("");

  // 309F: Verified pre-order on the existing Counter screen.
  const [pickupOrder, setPickupOrder] = useState<CounterOrder | null>(null);
  const pickupSearchGeneration = useRef(0);
  const pickupSearchOpening = useRef(false);
  const phoneCustomerLookupInFlight = useRef(false);
  const [orderVerification, setOrderVerification] = useState<
    "phone" | "assisted"
  >();

  const [pickupCashConfirm, setPickupCashConfirm] = useState(false);

  const [pickupRecoveryConfirm, setPickupRecoveryConfirm] = useState(false);

  const [pickupError, setPickupError] = useState("");
  const [pickupStatusNotice, setPickupStatusNotice] = useState("");
  const [checkingPickupStatus, setCheckingPickupStatus] = useState(false);
  const [alreadyVerifiedNotice, setAlreadyVerifiedNotice] = useState(false);

  const pickupPaymentInFlight = useRef(false);
  const [scannerActive, setScannerActive] = useState(false);
  const [qrDiagnosticsVisible, setQrDiagnosticsVisible] = useState(false);
  const [qrDiagnostics, setQrDiagnostics] = useState({
    stage: "Idle",
    cameraReady: false,
    detectedCount: 0,
    lastDetectedAt: "—",
    payloadLength: 0,
  });

  const qrDiagnosticsRef = useRef(0);

  const recordQrDiagnostic = (stage: string) => {
    const timestamp = new Date().toISOString();
    console.log("[MEMGINE_QR]", { timestamp, stage });

    setQrDiagnostics((previous) => ({
      ...previous,
      stage,
    }));
  };
  const [dynamicRedemptionStage, setDynamicRedemptionStage] =
    useState<DynamicRedemptionStage>("scan");
  const [resolvedTransaction, setResolvedTransaction] =
    useState<CounterRedemptionTransaction | null>(null);
  const [transactionValidation, setTransactionValidation] = useState<
    CounterRedemptionTransactionValidation[]
  >([]);
  const [executedTransaction, setExecutedTransaction] =
    useState<CounterRedemptionTransaction | null>(null);
  const qrScanInFlight = useRef(false);
  const qrExecutionInFlight = useRef(false);

  const [redemptionCheckout, setRedemptionCheckout] =
    useState<CounterRedemptionCheckout | null>(null);
  const [redemptionReview, setRedemptionReview] =
    useState<CounterRedemptionCheckoutReview | null>(null);
  const [redemptionCheckoutStage, setRedemptionCheckoutStage] =
    useState<RedemptionCheckoutStage>("idle");
  const [cashConfirmationVisible, setCashConfirmationVisible] = useState(false);
  const [closeUnpaidConfirmationVisible, setCloseUnpaidConfirmationVisible] =
    useState(false);
  const [cashFallbackVisible, setCashFallbackVisible] = useState(false);
  const [cashFallbackCheckedTerminal, setCashFallbackCheckedTerminal] =
    useState(false);
  const [cashFallbackAction, setCashFallbackAction] = useState<
    "CASH" | "CANCEL"
  >("CASH");
  const [cashFallbackRequestResult, setCashFallbackRequestResult] = useState<
    string | null
  >(null);
  const [terminalPaymentDetailsExpanded, setTerminalPaymentDetailsExpanded] =
    useState(false);
  const redemptionCheckoutValidationRef = useRef<
    CounterRedemptionTransactionValidation[]
  >([]);
  const redemptionCheckoutInFlight = useRef(false);
  const redemptionRemoteStartInFlight = useRef(false);
  const [
    pendingRedemptionTerminalPayment,
    setPendingRedemptionTerminalPayment,
  ] = useState<PendingCounterRedemptionPayment | null>(null);
  const [redemptionPaymentTimedOut, setRedemptionPaymentTimedOut] =
    useState(false);
  // UI-only clock; financial timeout decisions still come from the existing
  // polling workflow and the backend. Never reset this on a manual status read.
  const [paymentClockNow, setPaymentClockNow] = useState(() => Date.now());
  const redemptionPaymentPolling = useRef(false);
  const checkoutReadInFlightRef =
    useRef<Promise<CounterRedemptionCheckout> | null>(null);
  const [manualPaymentStatus, setManualPaymentStatus] = useState<string | null>(
    null,
  );
  // Set when an existing transaction is reopened; survives async preflight
  // and prevents an absent latest-attempt summary from implying no payment.
  const restoredRedemptionIdRef = useRef<string | null>(
    requestedResumeTransactionId ?? null,
  );
  const mayStartPayment = (checkout: CounterRedemptionCheckout) =>
    canStartAnotherPayment(checkout);
  const needsMissingAttemptVerification = (
    checkout: CounterRedemptionCheckout,
  ) =>
    restoredRedemptionIdRef.current === checkout.redemptionTransactionId &&
    checkout.commerceStatus === "ORDER_CREATED" &&
    !checkout.latestPaymentAttempt;
  const [missingAttemptConfirmation, setMissingAttemptConfirmation] = useState<
    "POYNT" | "CASH" | null
  >(null);
  // Approval is scoped to this foreground checkout. It is never persisted.
  const verifiedMissingAttemptIdRef = useRef<string | null>(null);
  // Invalidate foreground status work when staff moves on without changing the
  // durable recovery record for the original transaction.
  const redemptionForegroundGeneration = useRef(0);
  const [restoringRedemptionPayment, setRestoringRedemptionPayment] =
    useState(true);

  const [cameraPermission, requestCameraPermission] = useCameraPermissions();

  const [membershipOfferQrText, setMembershipOfferQrText] = useState("");
  const [membershipOfferScannerActive, setMembershipOfferScannerActive] =
    useState(false);
  const [resolvedMembershipPurchaseOffer, setResolvedMembershipPurchaseOffer] =
    useState<{ offerId: string; displayName: string } | null>(null);
  const membershipOfferQrScanInFlight = useRef(false);

  /*
   * Existing customer phone lookup; action-bound OTP happens later
   */
  const [phone, setPhone] = useState("");

  const [otpRequestId, setOtpRequestId] = useState("");

  const [devCode, setDevCode] = useState("");

  const [otpCode, setOtpCode] = useState("");

  const [otpSent, setOtpSent] = useState(false);
  // A provider-priced, non-mutating quote precedes the action-bound OTP.
  const [preOtpReview, setPreOtpReview] =
    useState<CounterRedemptionQuote | null>(null);

  const [otpVerifying, setOtpVerifying] = useState(false);

  const otpVerificationInFlight = useRef(false);

  /*
   * Staff assisted lookup
   */
  const [searchTerm, setSearchTerm] = useState("");

  const [searchResults, setSearchResults] = useState<Customer[]>([]);

  const [searched, setSearched] = useState(false);

  /*
   * Identified customer
   */
  const [customer, setCustomer] = useState<Customer | null>(null);

  const [memberships, setMemberships] = useState<MembershipOption[]>([]);

  const [selectedSubId, setSelectedSubId] = useState("");

  const [selectedBenefitIds, setSelectedBenefitIds] = useState<Set<string>>(
    new Set(),
  );
  const [selectedOfferIds, setSelectedOfferIds] = useState<Set<string>>(
    new Set(),
  );
  const [redemptionSelection, setRedemptionSelection] =
    useState<CounterRedemptionSelection | null>(null);

  // Any selection/context change invalidates the financial quote and an
  // unstarted OTP. No durable redemption or payment state is touched here.
  useEffect(() => {
    setPreOtpReview(null);
    setOtpSent(false);
    setOtpRequestId("");
    setOtpCode("");
    setDevCode("");
  }, [
    selectedSubId,
    selectedBenefitIds,
    selectedOfferIds,
    productSelection.selections,
    storeId,
    staffId,
  ]);

  /*
   * ------------------------------------------------------------
   * Resolve customer behind subscription
   * ------------------------------------------------------------
   */

  const resetIdentity = useCallback(() => {
    pickupSearchGeneration.current++;
    if (pickupSearchOpening.current) { pickupSearchOpening.current = false; setBusy(false); }
    counterCheckout.clear();

    setPickupOrder(null);
    setOrderVerification(undefined);
    setPickupError("");
    setPickupStatusNotice("");
    setAlreadyVerifiedNotice(false);
    setPickupCashConfirm(false);
    setPickupRecoveryConfirm(false);
    setPickupSimulatorExpanded(false);

    setTokenText("");
    setScannerActive(false);
    setDynamicRedemptionStage("scan");
    setResolvedTransaction(null);
    setTransactionValidation([]);
    setExecutedTransaction(null);
    setRedemptionCheckout(null);
    setManualPaymentStatus(null);
    setRedemptionReview(null);
    setRedemptionCheckoutStage("idle");
    setCashConfirmationVisible(false);
    setCashFallbackVisible(false);
    setMissingAttemptConfirmation(null);
    verifiedMissingAttemptIdRef.current = null;
    redemptionCheckoutValidationRef.current = [];
    redemptionCheckoutInFlight.current = false;
    redemptionRemoteStartInFlight.current = false;
    qrScanInFlight.current = false;
    qrExecutionInFlight.current = false;
    setMembershipOfferQrText("");
    setMembershipOfferScannerActive(false);
    setResolvedMembershipPurchaseOffer(null);
    membershipOfferQrScanInFlight.current = false;
    setPhone("");

    setOtpRequestId("");

    setDevCode("");

    setOtpCode("");

    setOtpSent(false);
    setPreOtpReview(null);
    setOtpVerifying(false);
    otpVerificationInFlight.current = false;

    setSearchTerm("");

    setSearchResults([]);

    setSearched(false);

    setNewCustomerWasExisting(false);

    setCustomer(null);

    setMemberships([]);

    setSelectedSubId("");

    setSelectedBenefitIds(new Set());
    setSelectedOfferIds(new Set());
    setRedemptionSelection(null);

    setResult(null);

    setError("");
  }, []);

  /*
   * ------------------------------------------------------------
   * Load store + QR samples
   * ------------------------------------------------------------
   */

  useEffect(() => {
    let active = true;

    setLoadedOrgId("");
    setCounterOrganization(null);
    setActiveStaffMembers([]);
    setStaffNamesById({});
    const routeSession =
      params.staffId && params.storeId
        ? {
            organizationId: orgId,
            staffId: params.staffId,
            storeId: params.storeId,
          }
        : null;
    const existingSession =
      routeSession ??
      (counterSessionContext?.organizationId === orgId
        ? counterSessionContext
        : null);
    if (counterSessionContext && !existingSession) {
      setCounterSessionContext(null);
    }
    setCounterStores([]);
    setCounterAssignments([]);
    setSelectedStaffId(existingSession?.staffId ?? "");
    setSelectedStoreId(existingSession?.storeId ?? "");
    setStaffPickerVisible(false);
    setStorePickerVisible(false);
    setCounterStaff(null);
    setCounterStaffName("");
    setStore(null);
    setAvailableForSale([]);
    resetIdentity();

    (async () => {
      try {
        const [
          resolvedOrganization,
          stores,
          staffMembers,
          assignments,
          staffSnapshot,
          countryReferences,
          statuses,
          catalog,
          storeStatuses,
          assignmentStatuses,
        ] = await Promise.all([
          services.organization.getOrganization(orgId),
          services.organization.listStores(orgId),
          services.organization.listStaff(orgId),
          services.organization.listStaffStoreAssignments(orgId),
          services.organization.getOrganizationUserSnapshot(orgId),
          services.referenceData.listCountries(),
          services.status.listUserStatuses(),
          services.membershipProduct.listProducts(orgId),
          services.status.listStoreStatuses(),
          services.status.listStaffStoreAssignmentStatuses(),
        ]);

        if (!resolvedOrganization || resolvedOrganization.isDeleted) {
          throw new Error(`Organization not found: ${orgId}`);
        }

        const activeStaff = staffMembers.filter(
          (item) => !item.isDeleted && item.isActive,
        );

        if (!active) return;

        const usersById = new Map(
          staffSnapshot.users.map((user) => [user.id, user]),
        );
        const organizationUsersById = new Map(
          staffSnapshot.organizationUsers.map((organizationUser) => [
            organizationUser.id,
            organizationUser,
          ]),
        );
        const names = Object.fromEntries(
          activeStaff.map((staff) => {
            const organizationUser = organizationUsersById.get(
              staff.organizationUserId,
            );
            const user = organizationUser
              ? usersById.get(organizationUser.userId)
              : undefined;
            const name = user
              ? user.displayName?.trim() ||
                [user.firstName, user.middleName, user.lastName]
                  .filter(Boolean)
                  .join(" ")
                  .trim()
              : "";
            return [
              staff.id,
              name || staff.designation?.trim() || staff.staffCode,
            ];
          }),
        );
        const ownStaffId =
          session?.posContext?.staffId ??
          activeStaff.find(
            (staff) =>
              organizationUsersById.get(staff.organizationUserId)?.userId ===
              session?.userId,
          )?.id ??
          "";

        setCounterOrganization(resolvedOrganization);
        setActiveStaffMembers(activeStaff);
        setAuthenticatedStaffId(ownStaffId);
        setStaffNamesById(names);
        setCounterStores(stores);
        setCounterAssignments(assignments);
        setActiveStoreStatusId(
          storeStatuses.find((item) => item.statusCode === "ACTIVE")?.id ?? "",
        );
        setActiveAssignmentStatusId(
          assignmentStatuses.find((item) => item.statusCode === "ACTIVE")?.id ??
            "",
        );
        setCountries(countryReferences);
        setUserStatuses(statuses);
        setAvailableForSale(catalog.filter((product) => !product.isDeleted));
        setLoadedOrgId(orgId);
        if (activeStaff.length === 0)
          setError("No active staff available for this organization.");
      } catch (failure) {
        if (active)
          setError(
            failure instanceof Error
              ? failure.message
              : "Unable to load Counter.",
          );
      }
    })();

    return () => {
      active = false;
    };
  }, [orgId, resetIdentity]);

  useEffect(() => {
    if (loadedOrgId !== orgId) return;
    let active = true;
    setCounterStaff(null);
    setCounterStaffName("");
    setStore(null);
    setError(
      activeStaffMembers.length === 0
        ? "No active staff available for this organization."
        : !selectedStaff && !session?.posContext
          ? "Counter access requires your active Counter Operator profile and store assignment."
          : "",
    );

    if (!selectedStaff) return;
    const resolvedStore =
      (session?.posContext
        ? counterStores.find((item) => item.id === session.posContext?.storeId)
        : null) ??
      (selectedStoreId
        ? storeChoices.find((item) => item.id === selectedStoreId)
        : undefined) ??
      eligibleStores?.primary ??
      (storeChoices.length === 1 ? storeChoices[0] : null);
    if (!resolvedStore) {
      if (storeChoices.length === 0)
        setError("The selected staff member has no active assigned store.");
      return;
    }
    const context = {
      organizationId: orgId,
      staffId: selectedStaff.id,
      storeId: resolvedStore.id,
    };
    (async () => {
      try {
        const personName = await services.counter.staffName(context);
        if (!active) return;
        setCounterStaff(selectedStaff);
        setCounterStaffName(
          personName?.trim() ||
            staffNamesById[selectedStaff.id] ||
            selectedStaff.designation ||
            selectedStaff.staffCode,
        );
        setStore(resolvedStore);
        setCounterSessionContext(context);
      } catch (failure) {
        if (active)
          setError(
            failure instanceof Error
              ? failure.message
              : "Unable to resolve Counter staff and store.",
          );
      }
    })();
    return () => {
      active = false;
    };
  }, [
    orgId,
    loadedOrgId,
    authenticatedStaffId,
    selectedStaffId,
    selectedStoreId,
    activeStaffMembers,
    counterStores,
    counterAssignments,
    activeStoreStatusId,
    activeAssignmentStatusId,
    staffNamesById,
    setCounterSessionContext,
    session,
  ]);

  const counterContext = () => {
    if (!orgId || !staffId || !storeId) {
      throw new Error(
        "Select an active staff member and store before using Counter.",
      );
    }
    return { organizationId: orgId, storeId, staffId };
  };

  const counterRedemptionPaymentStorageKey =
    orgId && storeId && staffId
      ? `${COUNTER_REDEMPTION_PAYMENT_STORAGE_PREFIX}:${orgId}:${storeId}:${staffId}`
      : "";

  const clearPendingRedemptionTerminalPayment = useCallback(() => {
    redemptionRemoteStartInFlight.current = false;
    setPendingRedemptionTerminalPayment(null);
    setRedemptionPaymentTimedOut(false);
    if (counterRedemptionPaymentStorageKey) {
      void storage.removeItem(counterRedemptionPaymentStorageKey);
    }
  }, [counterRedemptionPaymentStorageKey]);
  const beginPendingRedemptionTerminalPayment = useCallback(
    async (
      checkout: CounterRedemptionCheckout,
      pollingWindowStartedAt = Date.now(),
    ) => {
      if (!orgId || !storeId || !staffId || !counterRedemptionPaymentStorageKey)
        return;
      const pending: PendingCounterRedemptionPayment = {
        organizationId: orgId,
        storeId,
        staffId,
        redemptionTransactionId: checkout.redemptionTransactionId,
        commerceTransactionId: checkout.commerceTransactionId,
        pollingWindowStartedAt,
      };
      await storage.setItem(counterRedemptionPaymentStorageKey, pending);
      setPendingRedemptionTerminalPayment(pending);
      setRedemptionPaymentTimedOut(
        Date.now() - pollingWindowStartedAt >=
          COUNTER_REDEMPTION_PAYMENT_AUTO_POLL_WINDOW_MS,
      );
      setRedemptionCheckoutStage("waiting");
    },
    [counterRedemptionPaymentStorageKey, orgId, staffId, storeId],
  );
  useEffect(() => {
    if (!counterRedemptionPaymentStorageKey || !orgId || !storeId || !staffId) {
      setRestoringRedemptionPayment(false);
      return;
    }
    let active = true;
    void storage
      .getItem<PendingCounterRedemptionPayment | null>(
        counterRedemptionPaymentStorageKey,
        null,
      )
      .then(async (saved) => {
        if (!active || !saved) return;
        // An explicit Pending Transactions resume must win over a different
        // local recovery pointer for this Counter context.
        if (
          requestedResumeTransactionId &&
          saved.redemptionTransactionId !== requestedResumeTransactionId
        ) {
          return;
        }
        const matchesContext =
          saved.organizationId === orgId &&
          saved.storeId === storeId &&
          saved.staffId === staffId &&
          !!saved.redemptionTransactionId &&
          !!saved.commerceTransactionId;
        if (!matchesContext) return;
        try {
          const latest = await services.counter.redemptionCheckout(
            { organizationId: orgId, storeId, staffId },
            saved.redemptionTransactionId,
          );
          if (
            !active ||
            latest.commerceTransactionId !== saved.commerceTransactionId
          )
            return;
          restoredRedemptionIdRef.current = latest.redemptionTransactionId;
          setRedemptionCheckout(latest);
          if (
            isPaidAwaitingCollection(latest) ||
            latest.redemptionStatus === "SUCCESS" ||
            latest.commerceStatus === "COMPLETED"
          ) {
            if (latest.fulfillmentOrderId) {
              await finishRedemptionCheckout(latest);
            } else {
              clearPendingRedemptionTerminalPayment();
              setRedemptionCheckoutStage("complete");
            }
          } else if (latest.cashPaymentStatus === "PENDING") {
            clearPendingRedemptionTerminalPayment();
            setRedemptionCheckoutStage("waiting");
          } else if (
            isActiveTerminalAttempt(latest) ||
            latest.commerceStatus === "PROVIDER_IN_PROGRESS"
          ) {
            await beginPendingRedemptionTerminalPayment(
              latest,
              Date.now(), // New foreground session; same durable payment attempt.
            );
          } else if (mayStartPayment(latest)) {
            clearPendingRedemptionTerminalPayment();
            setRedemptionCheckoutStage("ready");
          } else {
            // Unknown outcomes and cash confirmations must not expose payment actions.
            clearPendingRedemptionTerminalPayment();
            setRedemptionPaymentTimedOut(true);
            setRedemptionCheckoutStage("waiting");
          }
        } catch {
          // Retain the local pending record for an explicit later status check.
        }
      })
      .finally(() => {
        if (active) setRestoringRedemptionPayment(false);
      });
    return () => {
      active = false;
    };
  }, [
    counterRedemptionPaymentStorageKey,
    orgId,
    requestedResumeTransactionId,
    storeId,
    staffId,
    beginPendingRedemptionTerminalPayment,
    clearPendingRedemptionTerminalPayment,
  ]);
  const selectMembership = (
    subId: string,
    opts: MembershipOption[] = memberships,
  ) => {
    setSelectedSubId(subId);

    const opt = opts.find((item) => item.subscription.id === subId);

    setSelectedBenefitIds(
      new Set(
        (opt?.benefits ?? [])
          .filter((benefit) => benefit.available)
          .map((benefit) => benefit.id),
      ),
    );
    setSelectedOfferIds(new Set());
  };

  const loadRedemptionSelection = async (
    subscriptionId: string,
    customerUserId: string,
  ) => {
    setSelectedBenefitIds(new Set());
    setSelectedOfferIds(new Set());
    setRedemptionSelection(null);
    try {
      setRedemptionSelection(
        await services.counter.redemptionSelection(
          counterContext(),
          subscriptionId,
          customerUserId,
        ),
      );
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to load redemption items.",
      );
    }
  };

  /*
   * ------------------------------------------------------------
   * Load memberships/catalog for a canonical User
   *
   * Counter must use the same persisted User + OrganizationUser +
   * Subscription data as the Customers screen. The legacy Customer
   * lookup is not the source of truth for these records, so do not use
   * services.customer.getCustomer() to resolve memberships here.
   * ------------------------------------------------------------
   */

  const loadMembershipData = useCallback(
    async (customerId: string) => {
      const [subscriptions, catalog, productStatuses] = await Promise.all([
        services.counter.subscriptions({
          organizationId: orgId,
          storeId,
          staffId,
        }),
        services.membershipProduct.listProducts(orgId),
        services.status.listMembershipProductStatuses(),
      ]);
      const activeProductIds = new Set(
        productStatuses
          .filter((status) => status.statusCode?.toUpperCase() === "ACTIVE")
          .map((status) => status.id),
      );
      const owned = new Set<string>();
      const options: MembershipOption[] = [];
      for (const row of subscriptions.filter(
        (item) => item.userId === customerId && item.statusCode === "ACTIVE",
      )) {
        const product = catalog.find(
          (item) => item.id === row.membershipProductId,
        );
        const plan = product?.plans.find(
          (item) => item.id === row.subscriptionPlanId,
        );
        if (!product || !plan)
          throw new Error(
            "Subscription plan is missing from the server catalog.",
          );
        owned.add(product.id);
        const attachedBenefits = await services.counter.subscriptionBenefits(
          {
            organizationId: orgId,
            storeId,
            staffId,
          },
          row.id,
        );
        const eligibility = attachedBenefits.length
          ? await services.counter.eligibility(
              { organizationId: orgId, storeId, staffId },
              row.id,
              attachedBenefits.map((item) => item.id),
            )
          : [];
        const unavailable = new Set(
          eligibility
            .filter((item) => item.reason)
            .map((item) => item.benefitId),
        );
        options.push({
          subscription: {
            id: row.id,
            subscriptionNumber: row.subscriptionNumber,
            organizationUserId: row.organizationUserId,
            subscriptionPlanId: row.subscriptionPlanId,
            subscriptionDate: row.subscriptionDate,
            startDate: row.startDate,
            endDate: row.endDate,
            subscriptionStatusId: row.subscriptionStatusId,
            totalAmount: {
              amountMinor: Math.round(row.totalAmount * 100),
              currency: row.currencyCode,
            },
            isDeleted: false,
          } as MembershipOption["subscription"],
          productName: product.membershipProductName,
          tier: plan.subscriptionPlanName,
          benefits: attachedBenefits.map((item) => ({
            ...item,
            available: !unavailable.has(item.id),
          })),
        });
      }
      return {
        memberships: options,
        availableProducts: catalog.filter(
          (product) =>
            !product.isDeleted &&
            activeProductIds.has(product.productStatusId) &&
            !owned.has(product.id),
        ),
      };
    },
    [orgId, storeId, staffId],
  );

  const identifyCustomer = async (
    customerId: string,
    providedRow?: Awaited<
      ReturnType<typeof services.counter.customers>
    >[number],
  ) => {
    try {
      const row =
        providedRow ??
        (await services.counter.customers(counterContext())).find(
          (item) => item.userId === customerId,
        );
      if (!row) throw new Error("Customer is not active in this organization.");
      const identified: Customer = {
        id: row.userId,
        fullName:
          row.displayName ||
          [row.firstName, row.lastName].filter(Boolean).join(" "),
        email: row.primaryEmail ?? undefined,
        phone: row.primaryPhone,
        createdAt: row.joiningDate,
      };
      const { memberships: opts, availableProducts } = await loadMembershipData(
        row.userId,
      );
      setCustomer(identified);
      setMemberships(opts);
      setAvailableForSale(availableProducts);
      if (opts.length) {
        selectMembership(opts[0].subscription.id, opts);
        if (action === "redeem" && (mode === "assisted" || mode === "phone")) {
          await loadRedemptionSelection(opts[0].subscription.id, row.userId);
        }
      } else {
        setSelectedSubId("");
        setSelectedBenefitIds(new Set());
        setSelectedOfferIds(new Set());
        setRedemptionSelection(null);
      }
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "Unable to load customer.",
      );
    }
  };

  const handleNewCustomerFormSave = async (
    formResult: CustomerFormSubmitResult,
  ) => {
    setError("");

    const input = formResult.user;
    const primaryPhone = input.primaryPhone;
    if (!primaryPhone) {
      setError("Primary Phone Number is required.");
      return;
    }

    const mobile = `${primaryPhone.callingCode}${primaryPhone.number}`;

    try {
      // Do not send a generic OTP here. The one Counter purchase OTP is
      // requested only after the exact membership/plan has been selected.
      const rows = await services.counter.customers(counterContext());
      const existing = rows.find(
        (item) => normalizePhone(item.primaryPhone) === normalizePhone(mobile),
      );

      setNewCustomerWasExisting(Boolean(existing));

      if (existing) {
        counterCheckout.clear();
        await identifyCustomer(existing.userId);
        return;
      }

      counterCheckout.set({
        firstName: input.firstName,
        lastName: input.lastName,
        primaryEmail: input.primaryEmail,
        primaryPhone: mobile,
      });

      const catalog = await services.membershipProduct.listProducts(orgId);
      setCustomer({
        id: "",
        fullName: [input.firstName, input.lastName].join(" "),
        email: input.primaryEmail,
        phone: mobile,
        createdAt: new Date().toISOString(),
      });
      setMemberships([]);
      setAvailableForSale(catalog.filter((item) => !item.isDeleted));
      setError("");
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to prepare customer details.",
      );
    }
  };

  const priceLabel = (product: MembershipProduct) => {
    const plan = product.plans[0];

    if (!plan) {
      return "";
    }

    const interval = getSubscriptionPeriodLabel(plan);

    return `${formatMoney(plan.price.amountMinor)} · ${interval}`;
  };

  /*
   * ------------------------------------------------------------
   * Sell membership
   * ------------------------------------------------------------
   */
  type CounterPurchaseMode = "COUNTER_OTP" | "STAFF_ASSISTED";
  const sellProduct = (productId: string) => {
    if (!customer || !staffId || !storeId) {
      setError("Identify a customer and staff/store context first.");
      return;
    }
    // The mode was selected by the Counter's Phone Lookup / Staff-Assisted /
    // New Customer tabs. Never infer authorization mode from customer.id.
    if (mode !== "phone" && mode !== "assisted" && mode !== "new") {
      setError(
        "Select a customer purchase method before selling a membership.",
      );
      return;
    }
    const purchaseMode: CounterPurchaseMode =
      mode === "assisted" ? "STAFF_ASSISTED" : "COUNTER_OTP";
    if (purchaseMode === "STAFF_ASSISTED" && !customer.id) {
      setError("Staff-Assisted purchase requires an existing customer.");
      return;
    }

    if (customer.id) {
      counterCheckout.clear();
    } else if (!counterCheckout.get()) {
      setError("Enter the new customer details first.");
      return;
    }

    trackActivity("COUNTER_SELL_MEMBERSHIP_CLICKED", {
      organizationId: orgId,
      storeId,
      staffId,
      membershipProductId: productId,
    });

    router.push({
      pathname: APP_ROUTES.join.root,
      params: {
        organizationId: orgId,
        productId,
        customerId: customer.id,
        staffId,
        storeId,

        source: "COUNTER",
        purchaseFlowType: purchaseMode,
        purchaseMode,

        explicitOfferId: resolvedMembershipPurchaseOffer?.offerId,
        explicitOfferName: resolvedMembershipPurchaseOffer?.displayName,
      },
    });
  };
  const normalizeMembershipOfferQrToken = (rawValue: string) => {
    const value = rawValue.trim();

    if (!value) return "";

    try {
      const url = new URL(value);
      const match = url.pathname.match(/^\/qr\/([^/]+)\/?$/);

      if (match?.[1]) {
        return decodeURIComponent(match[1]).trim();
      }
    } catch {
      // Raw opaque token is also allowed.
    }

    return value;
  };
  const membershipOfferQrError = (failure: unknown) => {
    const message =
      failure instanceof Error ? failure.message.toLowerCase() : "";

    if (
      message.includes("not permitted") ||
      message.includes("not authorized")
    ) {
      return "This Counter is not authorized to use this Membership Offer QR.";
    }

    if (message.includes("unavailable")) {
      return "This Membership Offer QR is unavailable.";
    }

    if (message.includes("invalid")) {
      return "This Membership Offer QR is invalid.";
    }

    return "Unable to resolve this Membership Offer QR. Please try again.";
  };

  const resolveMembershipOfferQr = async (rawValue: string) => {
    const token = normalizeMembershipOfferQrToken(rawValue);

    if (!token) {
      setError("Enter or scan a Membership Offer QR.");
      return;
    }

    if (membershipOfferQrScanInFlight.current) return;

    membershipOfferQrScanInFlight.current = true;
    setBusy(true);
    setError("");
    setMembershipOfferScannerActive(false);

    try {
      const resolved = await services.counter.resolveMembershipPurchaseOfferQr(
        counterContext(),
        token,
      );

      setResolvedMembershipPurchaseOffer(resolved);
      setMembershipOfferQrText("");
    } catch (failure) {
      setResolvedMembershipPurchaseOffer(null);
      setError(membershipOfferQrError(failure));
    } finally {
      membershipOfferQrScanInFlight.current = false;
      setBusy(false);
    }
  };

  const startMembershipOfferCameraScan = async () => {
    setError("");

    const permission = cameraPermission?.granted
      ? cameraPermission
      : await requestCameraPermission();

    if (!permission.granted) {
      setError(
        "Camera permission is required to scan a Membership Offer QR. Enable it in device settings and try again.",
      );
      return;
    }

    setMembershipOfferScannerActive(true);
  };

  const clearMembershipOfferQr = () => {
    setMembershipOfferQrText("");
    setMembershipOfferScannerActive(false);
    setResolvedMembershipPurchaseOffer(null);
    membershipOfferQrScanInFlight.current = false;
    setError("");
  };

  const redemptionQrError = (failure: unknown) => {
    const message =
      failure instanceof Error ? failure.message.toLowerCase() : "";
    if (message.includes("expired")) return "This redemption QR has expired.";
    if (
      message.includes("not pending") ||
      message.includes("no longer") ||
      message.includes("already used")
    ) {
      return "This redemption QR is no longer valid.";
    }
    if (message.includes("invalid") || message.includes("unavailable")) {
      return "This redemption QR is invalid.";
    }
    if (
      message.includes("cannot be completed") ||
      message.includes("not executable")
    ) {
      return "This redemption cannot be completed. Recheck the basket or scan again.";
    }
    if (
      message.includes("not permitted") ||
      message.includes("not authorized")
    ) {
      return "This Counter is not authorized to process this redemption.";
    }
    return "Unable to resolve this redemption QR. Please try again.";
  };

  // A fresh valid code can reopen an already-authorized order. Invalid
  // and revoked credentials still do not reveal the order they might belong to.
  const pickupCodeError = (code: string): string => {
    switch (code) {
      case "RATE_LIMITED":
        return "Too many verification attempts. Please try again later.";
      case "ALREADY_VERIFIED":
        return "This order is already verified. Find it by its order reference to continue.";
      default:
        return "Pickup Code is invalid, expired, revoked, or previously used. Ask the customer for a fresh code.";
    }
  };

  const resetDynamicRedemption = () => {
    pickupSearchGeneration.current++;
    pickupSearchOpening.current = false;
    setPickupOrder(null);
    setPickupError("");
    setPickupStatusNotice("");
    setAlreadyVerifiedNotice(false);
    setPickupCashConfirm(false);
    setPickupRecoveryConfirm(false);

    setTokenText("");
    setScannerActive(false);
    setDynamicRedemptionStage("scan");
    setResolvedTransaction(null);
    setTransactionValidation([]);
    setExecutedTransaction(null);
    setRedemptionCheckout(null);
    setManualPaymentStatus(null);
    setRedemptionCheckoutStage("idle");
    setCashConfirmationVisible(false);
    setCashFallbackVisible(false);
    setMissingAttemptConfirmation(null);
    verifiedMissingAttemptIdRef.current = null;
    redemptionCheckoutValidationRef.current = [];
    redemptionCheckoutInFlight.current = false;
    redemptionRemoteStartInFlight.current = false;
    setError("");
    setBusy(false);
    qrScanInFlight.current = false;
    qrExecutionInFlight.current = false;
  };

  // 309F: A verified pre-order remains on the existing Counter screen.
  const refreshPickupOrder = async (orderId: string) => {
    const response = await existingOrderApi.order(counterContext(), orderId);

    if (!response.success) {
      throw new Error(response.error.message);
    }

    setPickupOrder(response.data);
    return response.data;
  };

  // Status refresh is read-only. Always acknowledge a completed refresh, even
  // when the server returns the same status as the previous request.
  const checkPickupStatus = async (orderId: string) => {
    if (checkingPickupStatus || busy) return;
    setCheckingPickupStatus(true);
    setPickupError("");
    setPickupStatusNotice("");
    try {
      const order = await refreshPickupOrder(orderId);
      const payment = order.lifecycle?.payment;
      const orderStatus = order.status.replaceAll("_", " ");
      if (order.status === "FULFILLED") {
        setPickupStatusNotice(
          "Status checked · Order fulfilled and collected.",
        );
      } else if (
        payment === "VERIFIED_AT_COUNTER" ||
        payment === "VERIFIED_ONLINE" ||
        payment === "NO_PAYMENT_REQUIRED"
      ) {
        setPickupStatusNotice(
          `Status checked · Payment verified · Order ${orderStatus}. Continue collection in Orders.`,
        );
      } else if (
        payment === "PAYMENT_UNRESOLVED" ||
        payment === "FINANCIAL_EXCEPTION"
      ) {
        setPickupStatusNotice(
          "Status checked · Payment still requires review. No new payment was started.",
        );
      } else {
        setPickupStatusNotice(
          `Status checked · ${payment?.replaceAll("_", " ") ?? "Payment status unavailable"} · Order ${orderStatus}.`,
        );
      }
    } catch (failure) {
      setPickupError(
        failure instanceof Error
          ? `Status refresh failed: ${failure.message}`
          : "Status refresh failed. Please try again.",
      );
    } finally {
      setCheckingPickupStatus(false);
    }
  };

  useEffect(() => {
    if (
      !pickupOrder?.id ||
      pickupOrder.lifecycle?.payment !== "PAYMENT_UNRESOLVED"
    )
      return;
    const id = pickupOrder.id;
    const context = counterContext();
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline =
      Date.now() + COUNTER_REDEMPTION_PAYMENT_AUTO_POLL_WINDOW_MS;
    const refresh = async () => {
      try {
        const result = await existingOrderApi.order(context, id);
        if (!live) return;
        if (result.success) setPickupOrder(result.data);
      } catch {
        // Keep the last known payment state and allow manual refresh.
      }
      if (live && Date.now() < deadline)
        timer = setTimeout(() => void refresh(), 5000);
    };
    timer = setTimeout(() => void refresh(), 5000);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [pickupOrder?.id, pickupOrder?.lifecycle?.payment]);

  // Phase 311: follow an existing reservation to the SAME Counter financial review.
  // A reservation is not a new redemption and is not proof of customer verification.
  const openReservedOrder = async (reference: string) => {
    if (busy || !reference) return;

    resetDynamicRedemption();
    setOrderVerification(undefined);
    setMode("qr");
    setBusy(true);
    setPickupError("");
    setPickupStatusNotice("");
    setAlreadyVerifiedNotice(false);

    try {
      const found = await existingOrderApi.lookupPickupOrderReference(
        counterContext(),
        reference,
      );

      if (!found.success) {
        throw new Error(found.error.message);
      }

      if (found.data.code !== "LOCATED" || !found.data.orderId) {
        throw new Error("The reserved order is not available at this Store.");
      }

      await refreshPickupOrder(found.data.orderId);
      setAlreadyVerifiedNotice(false);
    } catch (failure) {
      setPickupError(
        failure instanceof Error
          ? failure.message
          : "Unable to open reserved order.",
      );
    } finally {
      setBusy(false);
    }
  };

  const openSearchedPickupOrder = async (selected: CounterOrder) => {
    if (busy || pickupSearchOpening.current || phoneCustomerLookupInFlight.current || scannerActive || qrScanInFlight.current || qrExecutionInFlight.current) return;
    const context = counterContext();
    if (selected.storeId !== context.storeId) return;
    resetDynamicRedemption();
    setOrderVerification(undefined);
    setMode("qr");
    const generation = ++pickupSearchGeneration.current;
    pickupSearchOpening.current = true;
    setBusy(true);
    try {
      // The authorized detail endpoint loads the selected exact order ID.
      // Identification is read-only; verification and payment remain separate.
      const result = await existingOrderApi.order(context, selected.id);
      if (generation !== pickupSearchGeneration.current) return;
      if (!result.success) throw new Error(result.error.message);
      if (result.data.id !== selected.id || result.data.storeId !== context.storeId) {
        throw new Error("The selected order is not available at this Store.");
      }
      setPickupOrder(result.data);
      setAlreadyVerifiedNotice(false);
    } catch (failure) {
      if (generation === pickupSearchGeneration.current) setPickupError(
        failure instanceof Error ? failure.message : "Could not open the selected order.",
      );
    } finally {
      if (generation === pickupSearchGeneration.current) {
        pickupSearchOpening.current = false;
        setBusy(false);
      }
    }
  };

  const runPickupPayment = async (
    operation:
      | "start-cash"
      | "confirm-cash"
      | "start-terminal"
      | "recover-terminal",
  ) => {
    const order = pickupOrder;
    const lifecycle = order?.lifecycle;

    if (!order || !lifecycle || pickupPaymentInFlight.current) {
      return;
    }

    if (
      !counterFinancialReviewAvailable(order) ||
      !lifecycle.verificationMethod
    ) {
      setPickupError(
        "Order pricing or customer verification is unavailable. Refresh the order before taking payment.",
      );
      return;
    }

    if (
      operation === "confirm-cash" &&
      (!pickupCashConfirm || !lifecycle.canConfirmCash)
    ) {
      return;
    }

    if (
      operation === "recover-terminal" &&
      (!pickupRecoveryConfirm || !lifecycle.terminalRecoveryAttemptId)
    ) {
      return;
    }

    if (operation === "start-cash" && !lifecycle.canStartCash) {
      return;
    }

    if (operation === "start-terminal" && !lifecycle.canStartTerminal) {
      return;
    }

    pickupPaymentInFlight.current = true;
    setBusy(true);
    setPickupError("");

    try {
      const context = counterContext();

      const response =
        operation === "start-terminal"
          ? await existingOrderApi.startOrderTerminal(
              context,
              order.id,
              lifecycle.version,
            )
          : operation === "recover-terminal"
            ? await existingOrderApi.recoverOrderTerminal(
                context,
                order.id,
                lifecycle.version,
                lifecycle.terminalRecoveryAttemptId!,
              )
            : await existingOrderApi.transitionOrder(
                context,
                order.id,
                operation,
                lifecycle.version,
              );

      if (!response.success) {
        setPickupError(response.error.message);
      } else {
        setPickupCashConfirm(false);
        setPickupRecoveryConfirm(false);

        setPickupError(
          operation === "start-terminal"
            ? "Terminal requested. Check the physical terminal and refresh payment status. Do not repeat an uncertain charge."
            : operation === "recover-terminal"
              ? "Terminal check recorded. Refresh payment status before taking cash."
              : "Payment action recorded. Refresh the order if the status has not updated.",
        );
      }

      await refreshPickupOrder(order.id);
    } catch {
      setPickupError(
        "Payment outcome is unknown. Check the existing payment/terminal and refresh; do not retry blindly.",
      );
    } finally {
      pickupPaymentInFlight.current = false;
      setBusy(false);
    }
  };

  const simulateAdvancePickupPayment = async (outcome: DevPoyntOutcome) => {
    const order = pickupOrder;
    const lifecycle = order?.lifecycle;
    if (
      !ENABLE_DEV_POYNT_SIMULATOR ||
      !order ||
      !lifecycle ||
      busy ||
      pickupPaymentInFlight.current ||
      lifecycle.journey !== "ADVANCE_PAY_AT_COUNTER" ||
      !lifecycle.canStartTerminal ||
      !counterFinancialReviewAvailable(order)
    )
      return;

    pickupPaymentInFlight.current = true;
    setBusy(true);
    setSimulatingPoyntOutcome(outcome);
    setPickupError("");
    try {
      const result = await existingOrderApi.simulateAdvanceOrderPayment(
        counterContext(),
        order.id,
        lifecycle.version,
        outcome,
      );
      if (!result.success) setPickupError(result.error.message);
      await refreshPickupOrder(order.id);
    } catch {
      setPickupError(
        "DEV simulation outcome is uncertain. Refresh the existing order before any retry.",
      );
      await refreshPickupOrder(order.id).catch(() => undefined);
    } finally {
      setSimulatingPoyntOutcome(null);
      pickupPaymentInFlight.current = false;
      setBusy(false);
    }
  };

  const resolveRedemptionQr = async (rawReference: string) => {
    const qrReference = rawReference.trim();
    if (!qrReference) {
      setError("Enter or scan a redemption QR.");
      return;
    }
    if (qrScanInFlight.current) return;

    qrScanInFlight.current = true;
    setBusy(true);
    setResult(null);
    setError("");
    setAlreadyVerifiedNotice(false);
    setRedemptionReview(null);
    setScannerActive(false);
    recordQrDiagnostic("Resolving scanned Counter QR");
    try {
      const context = counterContext();
      // The existing Counter scanner accepts both secure Pickup QRs and redemption QRs.
      // Pickup QR verification and payment belong here, not in Orders.
      // One six-digit code input for immediate redemption and both advance-order payment journeys.
      if (/^[0-9]{6}$/.test(qrReference)) {
        const result = await existingOrderApi.authorizePickupCode(
          context,
          qrReference,
        );

        if (!result.success) {
          throw new Error(result.error.message);
        }

        const pickupVerified = result.data.code === "VERIFIED";
        const pickupResumed =
          result.data.code === "ALREADY_VERIFIED" &&
          "orderId" in result.data &&
          !!result.data.orderId;
        if (!pickupVerified && !pickupResumed) {
          if (result.data.code === "ALREADY_VERIFIED") {
            // A reused code does not safely identify an order without an
            // authorized orderId. Offer reference lookup; never re-authorize.
            setAlreadyVerifiedNotice(true);
            setTokenText("");
            Keyboard.dismiss();
          } else {
            setError(pickupCodeError(result.data.code));
          }
          qrScanInFlight.current = false;
          return;
        }

        if ("transactionId" in result.data && result.data.transactionId) {
          // IMMEDIATE: reuse the existing redemption review/payment.
          // Never create a new transaction or order here.
          if (
            !result.data.transactionNumber ||
            result.data.status !== "PENDING"
          ) {
            throw new Error("Redemption transaction is no longer available.");
          }

          const transaction: CounterRedemptionTransaction = {
            transactionId: result.data.transactionId,
            transactionNumber: result.data.transactionNumber,
            status: result.data.status,
            expiresAt: result.data.expiresAt,
          };

          const validation =
            await services.counter.validateRedemptionTransaction(
              context,
              transaction.transactionId,
            );

          setResolvedTransaction(transaction);
          setTransactionValidation(validation);
          setDynamicRedemptionStage("review");

          if (
            validation.length > 0 &&
            validation.every((item) => item.eligible)
          ) {
            await loadRedemptionReview(transaction, validation);
          }
        } else if ("orderId" in result.data && result.data.orderId) {
          // ADVANCE: initial verification or resume of an existing authorization.
          // The server preserves the original verification evidence. Always
          // reload current payment state; no payment or collection begins here.
          await refreshPickupOrder(result.data.orderId);
          setPickupError("");
        } else {
          throw new Error("No matching order or redemption was returned.");
        }

        setTokenText("");
        qrScanInFlight.current = false;
        return;
      }

      // Existing secure Pickup QR.
      if (qrReference.startsWith("MEMGINE_PICKUP:")) {
        const lookup = await existingOrderApi.verifyPickupQr(
          context,
          qrReference,
        );
        if (!lookup.success) throw new Error(lookup.error.message);
        if (lookup.data.code !== "VERIFIED" || !lookup.data.orderId) {
          throw new Error(
            "This pickup QR is invalid, expired, used, or not for this Store.",
          );
        }
        const orderId = lookup.data.orderId;
        const order = await existingOrderApi.order(context, orderId);
        if (!order.success) throw new Error(order.error.message);
        if (
          order.data.lifecycle?.canAuthorizeCollection &&
          !order.data.lifecycle.verificationMethod
        ) {
          const authorization = await existingOrderApi.authorizeOrderPickup(
            context,
            orderId,
            order.data.lifecycle.version,
            "qr",
            qrReference,
          );
          if (!authorization.success)
            throw new Error(authorization.error.message);
        } else if (!order.data.lifecycle?.verificationMethod) {
          throw new Error(
            "This order cannot be verified for collection. Review its latest status.",
          );
        }
        await refreshPickupOrder(orderId);

        setTokenText("");
        qrScanInFlight.current = false;
        return;
      }
      const transaction = await services.counter.resolveRedemptionTransactionQr(
        context,
        qrReference,
      );
      recordQrDiagnostic("QR reference resolved successfully");
      const validation = await services.counter.validateRedemptionTransaction(
        context,
        transaction.transactionId,
      );
      recordQrDiagnostic(
        validation.every((item) => item.eligible)
          ? "QR validation passed"
          : "QR resolved — eligibility validation failed",
      );
      setTokenText("");
      setResolvedTransaction(transaction);
      setTransactionValidation(validation);
      setDynamicRedemptionStage("review");
      // QR already authorizes a pending transaction. Show the full read-only
      // financial summary immediately; do not prepare an order or take payment.
      if (validation.length > 0 && validation.every((item) => item.eligible)) {
        recordQrDiagnostic("Loading financial review");
        await loadRedemptionReview(transaction, validation);
        recordQrDiagnostic("Financial review loaded");
      } else {
        recordQrDiagnostic("Financial review blocked by eligibility");
      }
    } catch (failure) {
      recordQrDiagnostic(
        `QR flow failed: ${failure instanceof Error ? failure.name : "Unknown error"}`,
      );
      setError(redemptionQrError(failure));
      qrScanInFlight.current = false;
    } finally {
      setBusy(false);
    }
  };

  const startCameraScan = async () => {
    Keyboard.dismiss();
    setError("");

    const permission = cameraPermission?.granted
      ? cameraPermission
      : await requestCameraPermission();
    if (!permission.granted) {
      setError(
        "Camera permission is required to scan a redemption QR. Enable it in device settings and try again.",
      );
      return;
    }
    setScannerActive(true);
  };

  const finishRedemptionCheckout = async (
    checkout: CounterRedemptionCheckout,
  ) => {
    setRedemptionCheckout(checkout);
    if (checkout.fulfillmentOrderId) {
      try {
        const order = await refreshPickupOrder(checkout.fulfillmentOrderId);
        if (!counterFinancialComplete(order)) {
          setRedemptionCheckoutStage("waiting");
          setError(
            "Verification or payment is not yet confirmed. Review the order and refresh its payment status.",
          );
          return;
        }
      } catch {
        setRedemptionCheckoutStage("waiting");
        setError(
          "Unable to verify the order payment. Refresh the existing order before continuing.",
        );
        return;
      }
    }
    clearPendingRedemptionTerminalPayment();
    setRedemptionCheckoutStage("complete");

    // Payment at Counter creates/verifies an order.
    // Orders owns actual handover and redemption.
    // Do not route staff to Orders or mark a reservation
    // as redeemed at payment success.

    const completed: CounterRedemptionTransaction = {
      transactionId: checkout.redemptionTransactionId,
      transactionNumber: checkout.transactionNumber,
      status: checkout.redemptionStatus,
      completedAt: checkout.redemptionCompletedAt,
    };

    setExecutedTransaction(completed);

    if (mode === "qr") {
      setDynamicRedemptionStage("success");
    }

    const validation = redemptionCheckoutValidationRef.current;

    setResult({
      kind: "SUCCESS",
      message: checkout.fulfillmentOrderId
        ? "Verified — Payment Complete / No Payment Required. Continue in Orders for handover."
        : `Redemption ${checkout.transactionNumber} completed.`,
      customer: customer ?? undefined,
      outcomes: checkout.fulfillmentOrderId
        ? []
        : validation.map((item) => ({
            benefitId: item.itemId,
            title: item.displayName ?? item.itemId,
            status: "REDEEMED",
            redemptionId: checkout.redemptionTransactionId,
          })),
    });

    if (customer) {
      const refreshed = await loadMembershipData(customer.id);
      setMemberships(refreshed.memberships);
      setAvailableForSale(refreshed.availableProducts);

      if (selectedSubId) {
        await loadRedemptionSelection(selectedSubId, customer.id);
      }
    }
  };

  const resumePendingTransaction = async (redemptionTransactionId: string) => {
    // Cancel any foreground work for a transaction the staff member previously
    // set aside before reopening this server-backed checkout state.
    redemptionForegroundGeneration.current += 1;
    restoredRedemptionIdRef.current = redemptionTransactionId;
    verifiedMissingAttemptIdRef.current = null;
    setMissingAttemptConfirmation(null);
    setBusy(true);
    setError("");
    try {
      // This GET is intentionally read-only and never dispatches a terminal payment.
      const latest = await services.counter.redemptionCheckout(
        counterContext(),
        redemptionTransactionId,
      );
      setRedemptionCheckout(latest);
      if (
        isPaidAwaitingCollection(latest) ||
        latest.redemptionStatus === "SUCCESS" ||
        latest.commerceStatus === "COMPLETED"
      ) {
        await finishRedemptionCheckout(latest);
        return;
      }
      if (latest.cashPaymentStatus === "PENDING") {
        clearPendingRedemptionTerminalPayment();
        setRedemptionCheckoutStage("waiting");
        return;
      }
      if (
        isActiveTerminalAttempt(latest) ||
        latest.commerceStatus === "PROVIDER_IN_PROGRESS"
      ) {
        await beginPendingRedemptionTerminalPayment(latest);
        return;
      }
      clearPendingRedemptionTerminalPayment();
      if (mayStartPayment(latest)) {
        setRedemptionCheckoutStage("ready");
      } else {
        setRedemptionPaymentTimedOut(true);
        setRedemptionCheckoutStage("waiting");
      }
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to resume this transaction.",
      );
    } finally {
      setBusy(false);
    }
  };

  const completedResumeRequest = useRef<string | null>(null);

  // One staff confirmation whenever the dispatched terminal payment is unresolved.
  // Only the server may authorize the existing redemption for cash or cancel it.
  const recoverAfterTerminalTimeout = async () => {
    if (!redemptionCheckout || busy || !cashFallbackCheckedTerminal) return;
    setBusy(true);
    setCashFallbackRequestResult(null);
    setError("");
    try {
      const latest = await services.counter.redemptionCheckout(
        counterContext(),
        redemptionCheckout.redemptionTransactionId,
      );
      setRedemptionCheckout(latest);
      const paymentAttemptId = latest.latestPaymentAttempt?.paymentAttemptId;
      if (!paymentAttemptId) {
        setCashFallbackRequestResult(
          "We could not find the earlier payment. Please check with your supervisor.",
        );
        return;
      }
      const response = await httpClient.post<
        {
          storeId: string;
          staffId: string;
          paymentAttemptId: string;
          confirmedNoSuccessfulPayment: boolean;
          action: "CASH" | "CANCEL";
        },
        { status: "CASH_READY" | "CANCELLED" }
      >(
        `/api/v1/organizations/${encodeURIComponent(orgId)}/counter/redemption-transactions/${encodeURIComponent(latest.redemptionTransactionId)}/payment/timeout-recovery`,
        {
          storeId,
          staffId,
          paymentAttemptId,
          confirmedNoSuccessfulPayment: true,
          action: cashFallbackAction,
        },
      );
      if (!response.success) {
        setCashFallbackRequestResult(
          response.error.code === "HTTP_404"
            ? "Cash and cancellation are temporarily unavailable. Please contact your supervisor or help the next customer."
            : "We couldn't complete this action. Please check the payment status and try again.",
        );
        return;
      }
      if (response.data.status === "CANCELLED") {
        setCashFallbackVisible(false);
        clearPendingRedemptionTerminalPayment();
        setRedemptionCheckout(null);
        setManualPaymentStatus(null);
        setRedemptionCheckoutStage("idle");
        setResult(null);
        returnToRedemptionSelection();
        return;
      }
      // The server has now recorded the staff verification and authorized Cash.
      // Starting Cash does not mark it received. The existing Cash confirmation
      // remains the only action that completes the transaction.
      const cash = await services.counter.startRedemptionCashPayment(
        counterContext(),
        latest.redemptionTransactionId,
      );
      setRedemptionCheckout(cash);
      setCashFallbackVisible(false);
      setCashConfirmationVisible(true);
    } catch (failure) {
      setCashFallbackRequestResult(
        failure instanceof Error
          ? failure.message
          : "Please check payment status and try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  const continueWithNextCustomer = () => {
    setCashFallbackVisible(false);
    verifiedMissingAttemptIdRef.current = null;
    setMissingAttemptConfirmation(null);
    // This deliberately does not clear the persisted pending-payment record.
    // It only detaches the current screen from foreground polling; the original
    // redemption remains available in Pending Transactions for status recovery.
    redemptionForegroundGeneration.current += 1;
    redemptionPaymentPolling.current = false;
    setPendingRedemptionTerminalPayment(null);
    setRedemptionPaymentTimedOut(false);
    setAction("redeem");
    setMode("qr");
    resetIdentity();
  };

  const applyRedemptionCheckoutState = async (
    latest: CounterRedemptionCheckout,
  ) => {
    setRedemptionCheckout(latest);

    if (
      isPaidAwaitingCollection(latest) ||
      latest.redemptionStatus === "SUCCESS" ||
      latest.commerceStatus === "COMPLETED"
    ) {
      await finishRedemptionCheckout(latest);
      return;
    }

    if (latest.cashPaymentStatus === "PENDING") {
      clearPendingRedemptionTerminalPayment();
      setRedemptionCheckoutStage("waiting");
      return;
    }

    // An active attempt often has unresolvedPayment=true in the SQL summary.
    // Monitor it; never interpret that flag alone as a polling stop condition.
    if (
      isActiveTerminalAttempt(latest) ||
      latest.commerceStatus === "PROVIDER_IN_PROGRESS"
    ) {
      await beginPendingRedemptionTerminalPayment(latest);
      return;
    }

    if (latest.latestPaymentAttempt?.unresolvedPayment) {
      clearPendingRedemptionTerminalPayment();
      setRedemptionPaymentTimedOut(true);
      setRedemptionCheckoutStage("waiting");
      return;
    }

    if (isFailedTerminalAttempt(latest)) {
      clearPendingRedemptionTerminalPayment();
      setRedemptionCheckoutStage(mayStartPayment(latest) ? "ready" : "waiting");
      if (!mayStartPayment(latest)) setRedemptionPaymentTimedOut(true);
      return;
    }

    if (latest.latestPaymentAttempt) {
      clearPendingRedemptionTerminalPayment();
      setRedemptionPaymentTimedOut(true);
      setRedemptionCheckoutStage("waiting");
      return;
    }

    if (latest.commerceStatus === "ORDER_CREATED" && latest.paymentRequired) {
      if (!mayStartPayment(latest)) {
        clearPendingRedemptionTerminalPayment();
        setRedemptionPaymentTimedOut(true);
        setRedemptionCheckoutStage("waiting");
        return;
      }
      if (latest.providerCode === "TEST") {
        setRedemptionCheckoutStage("ready");
        return;
      }

      if (latest.providerCode === "POYNT") {
        if (
          latest.pricingReconciliationRequired &&
          !latest.pricingAcknowledged
        ) {
          setRedemptionCheckoutStage("ready");
          setError("");
          return;
        }
        // Preparing or acknowledging prices must not dispatch payment.
        // Staff must explicitly confirm, triggering a fresh preflight.
        setRedemptionCheckoutStage("ready");
        return;
      }
      throw new Error(
        `Unsupported Counter payment provider: ${latest.providerCode}`,
      );
    }

    if (latest.commerceStatus === "ORDER_CREATED" && !latest.paymentRequired) {
      const refreshed = await services.counter.redemptionCheckout(
        counterContext(),
        latest.redemptionTransactionId,
      );

      if (
        isPaidAwaitingCollection(refreshed) ||
        refreshed.redemptionStatus === "SUCCESS" ||
        refreshed.commerceStatus === "COMPLETED"
      ) {
        await finishRedemptionCheckout(refreshed);
        return;
      }
    }

    setRedemptionCheckoutStage("failed");
    setError(
      latest.failureMessage ||
        `Redemption checkout stopped in state ${latest.commerceStatus}.`,
    );
  };

  const beginRedemptionCheckout = async (
    transaction: CounterRedemptionTransaction,
    validation: CounterRedemptionTransactionValidation[],
    reviewHash: string,
  ) => {
    if (redemptionCheckoutInFlight.current) return;

    const rejected = validation.find((item) => !item.eligible);
    if (rejected) {
      throw new Error(
        rejected.rejectionReason ?? "A selected item is no longer available.",
      );
    }

    redemptionCheckoutValidationRef.current = validation;
    redemptionCheckoutInFlight.current = true;
    setBusy(true);
    setResult(null);
    setError("");
    setRedemptionCheckout(null);
    setManualPaymentStatus(null);
    setRedemptionCheckoutStage("preparing");

    try {
      const checkout = await services.counter.prepareRedemptionCheckout(
        counterContext(),
        transaction.transactionId,
        reviewHash,
      );
      // A provider order can establish final tax/order totals. It is displayed
      // before TEST completion or terminal dispatch; neither action starts
      // merely because the staff requested the review confirmation.
      await applyRedemptionCheckoutState(checkout);
    } catch (failure) {
      setRedemptionCheckoutStage("failed");
      throw failure;
    } finally {
      redemptionCheckoutInFlight.current = false;
      setBusy(false);
    }
  };

  const loadRedemptionReview = async (
    transaction: CounterRedemptionTransaction,
    validation: CounterRedemptionTransactionValidation[],
  ) => {
    if (redemptionCheckoutInFlight.current) return;
    const rejected = validation.find((item) => !item.eligible);
    if (rejected) {
      throw new Error(
        rejected.rejectionReason ?? "A selected item is no longer available.",
      );
    }
    redemptionCheckoutInFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const review = await services.counter.redemptionCheckoutReview(
        counterContext(),
        transaction.transactionId,
      );
      setResolvedTransaction(transaction);
      setTransactionValidation(validation);
      setRedemptionReview(review);
      // A successfully loaded financial review must always be visible before
      // any checkout preparation, including after a previous checkout failed.
      setRedemptionCheckoutStage("idle");
    } finally {
      redemptionCheckoutInFlight.current = false;
      setBusy(false);
    }
  };

  const confirmRedemptionReview = async () => {
    if (!resolvedTransaction || !redemptionReview || busy) return;
    try {
      await beginRedemptionCheckout(
        resolvedTransaction,
        transactionValidation,
        redemptionReview.reviewHash,
      );
      setRedemptionReview(null);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to confirm redemption checkout.",
      );
    }
  };

  const returnToRedemptionSelection = () => {
    // The existing pending transaction remains untouched and expires under its
    // existing backend rules. A changed selection creates a new transaction,
    // then receives a fresh review hash before it can be confirmed.
    setRedemptionReview(null);
    setResolvedTransaction(null);
    setTransactionValidation([]);
    if (mode === "qr") {
      setDynamicRedemptionStage("scan");
    } else {
      setOtpRequestId("");
      setOtpSent(false);
      setOtpCode("");
      setDevCode("");
    }
    setError("");
  };

  const setAsideReadyRedemptionCheckout = () => {
    if (
      !redemptionCheckout ||
      redemptionCheckoutStage !== "ready" ||
      !mayStartPayment(redemptionCheckout)
    ) {
      setError(
        "This payment is no longer safe to set aside. Use its existing payment-status recovery path.",
      );
      return;
    }

    // Local-only: the persisted redemption remains available for authorized
    // recovery, while no payment is cancelled or otherwise changed.
    setCashConfirmationVisible(false);
    setRedemptionCheckout(null);
    setManualPaymentStatus(null);
    setRedemptionCheckoutStage("idle");
    setResult(null);
    returnToRedemptionSelection();
  };

  const startReviewedRedemptionPayment = async () => {
    if (!redemptionCheckout || busy || redemptionRemoteStartInFlight.current)
      return;
    if (
      needsMissingAttemptVerification(redemptionCheckout) &&
      verifiedMissingAttemptIdRef.current !==
        redemptionCheckout.redemptionTransactionId
    ) {
      setMissingAttemptConfirmation("POYNT");
      return;
    }
    redemptionRemoteStartInFlight.current = true;
    setBusy(true);
    setError("");
    const redemptionId = redemptionCheckout.redemptionTransactionId;
    let dispatchSucceeded = false;
    let dispatchStarted = false;
    try {
      // Mandatory fresh preflight. Backend still performs authoritative atomic
      // locking/checks on the payment-start operation.
      const preflight = await services.counter.redemptionCheckout(
        counterContext(),
        redemptionId,
      );
      setRedemptionCheckout(preflight);
      if (!mayStartPayment(preflight)) {
        await applyRedemptionCheckoutState(preflight);
        setError(
          "Payment cannot be started: the current transaction is not eligible. Check the existing attempt or request reconciliation.",
        );
        return;
      }
      try {
        dispatchStarted = true;
        // Even if the dispatch response is lost, treat this redemption as
        // previously attempted until the server proves a safe outcome.
        restoredRedemptionIdRef.current = redemptionId;
        verifiedMissingAttemptIdRef.current = null;
        await services.counter.startRedemptionRemoteTerminalPayment(
          counterContext(),
          redemptionId,
        );
        dispatchSucceeded = true;
      } catch (dispatchFailure) {
        // Dispatch may have reached Poynt. Re-read the original attempt and
        // never interpret a transport timeout as permission to charge again.
        try {
          const latest = await services.counter.redemptionCheckout(
            counterContext(),
            redemptionId,
          );
          if (
            isPaidAwaitingCollection(latest) ||
            latest.redemptionStatus === "SUCCESS" ||
            latest.commerceStatus === "COMPLETED" ||
            isFailedTerminalAttempt(latest)
          ) {
            await applyRedemptionCheckoutState(latest);
            return;
          }
          await applyRedemptionCheckoutState(latest);
          if (hasActiveOrUnknownPayment(latest)) {
            if (
              isActiveTerminalAttempt(latest) ||
              latest.commerceStatus === "PROVIDER_IN_PROGRESS"
            ) {
              await beginPendingRedemptionTerminalPayment(latest);
            }
            setError(
              "Terminal dispatch could not be confirmed. Checking the original payment attempt; do not send another payment.",
            );
            return;
          }
          if (!latest.latestPaymentAttempt) {
            // A transport error after dispatch may precede a persisted attempt.
            // Do not infer safety from the absent row or enter Ready state.
            restoredRedemptionIdRef.current = redemptionId;
            verifiedMissingAttemptIdRef.current = null;
            setRedemptionCheckout(latest);
            setRedemptionCheckoutStage("waiting");
            setRedemptionPaymentTimedOut(true);
            setError(
              "Dispatch outcome is uncertain. Verify with Poynt before trying again.",
            );
            return;
          }
        } catch {
          setRedemptionCheckout(preflight);
          setRedemptionCheckoutStage("waiting");
          setRedemptionPaymentTimedOut(true);
        }
        throw dispatchFailure;
      }
      const latest = await services.counter.redemptionCheckout(
        counterContext(),
        redemptionId,
      );
      if (
        isPaidAwaitingCollection(latest) ||
        latest.redemptionStatus === "SUCCESS" ||
        latest.commerceStatus === "COMPLETED" ||
        isFailedTerminalAttempt(latest) ||
        latest.latestPaymentAttempt?.unresolvedPayment
      ) {
        await applyRedemptionCheckoutState(latest);
      } else {
        setRedemptionCheckout(latest);
        await beginPendingRedemptionTerminalPayment(latest);
      }
    } catch (failure) {
      if (dispatchSucceeded) {
        // Dispatch was accepted; polling reads the same durable attempt even
        // if the immediate checkout GET failed. Never send another charge.
        await beginPendingRedemptionTerminalPayment(redemptionCheckout);
        setError(
          "Payment was sent, but the latest status is temporarily unavailable. Checking the existing attempt.",
        );
        return;
      }
      setError(
        dispatchStarted
          ? `Payment dispatch or status check could not be confirmed. Do not initiate another payment until the existing attempt is verified. ${failure instanceof Error ? failure.message : ""}`.trim()
          : `Payment was not sent because its safety check failed. ${failure instanceof Error ? failure.message : ""}`.trim(),
      );
      if (dispatchStarted) {
        // Preserve the original redemption for recovery even if a status read
        // fails; never put it back into an actionable Ready state.
        await beginPendingRedemptionTerminalPayment(redemptionCheckout);
      }
    } finally {
      redemptionRemoteStartInFlight.current = false;
      setBusy(false);
    }
  };

  const simulateReviewedRedemptionPayment = async (
    outcome: DevPoyntOutcome,
  ) => {
    if (
      !ENABLE_DEV_POYNT_SIMULATOR ||
      !redemptionCheckout ||
      busy ||
      redemptionRemoteStartInFlight.current
    ) {
      return;
    }

    redemptionRemoteStartInFlight.current = true;
    setBusy(true);
    setSimulatingPoyntOutcome(outcome);
    setError("");
    setManualPaymentStatus(null);

    try {
      const redemptionId = redemptionCheckout.redemptionTransactionId;

      // Check that the redemption is still eligible.
      const preflight = await services.counter.redemptionCheckout(
        counterContext(),
        redemptionId,
      );

      setRedemptionCheckout(preflight);

      if (
        !mayStartPayment(preflight) ||
        preflight.providerCode !== "POYNT" ||
        (preflight.pricingReconciliationRequired &&
          !preflight.pricingAcknowledged)
      ) {
        await applyRedemptionCheckoutState(preflight);
        setError("The redemption is no longer eligible for a new payment.");
        return;
      }

      // Backend creates a durable attempt, waits approximately
      // 5 seconds, then processes the simulated callback.
      const latest = await services.counter.simulateRedemptionPoyntPayment(
        counterContext(),
        redemptionId,
        outcome,
      );

      clearPendingRedemptionTerminalPayment();

      // Reuse the existing checkout-state handler.
      await applyRedemptionCheckoutState(latest);
    } catch (failure) {
      // The request might have completed even if its response
      // was lost. Re-read the checkout; never blindly retry.
      try {
        const latest = await services.counter.redemptionCheckout(
          counterContext(),
          redemptionCheckout.redemptionTransactionId,
        );

        await applyRedemptionCheckoutState(latest);
      } catch {
        // Keep the existing checkout state available for recovery.
      }

      setError(
        failure instanceof Error
          ? failure.message
          : "DEV simulated Poynt payment failed",
      );
    } finally {
      setSimulatingPoyntOutcome(null);
      redemptionRemoteStartInFlight.current = false;
      setBusy(false);
    }
  };

  const confirmReviewedRedemptionCashPayment = async () => {
    if (!redemptionCheckout || busy) return;
    if (
      needsMissingAttemptVerification(redemptionCheckout) &&
      verifiedMissingAttemptIdRef.current !==
        redemptionCheckout.redemptionTransactionId
    ) {
      setCashConfirmationVisible(false);
      setMissingAttemptConfirmation("CASH");
      return;
    }
    setBusy(true);
    setError("");
    try {
      // Starting and confirming are distinct durable server operations. The
      // confirmation dialog itself has no financial side effect until this
      // explicit staff action; neither operation contacts Poynt.
      const preflight = await services.counter.redemptionCheckout(
        counterContext(),
        redemptionCheckout.redemptionTransactionId,
      );
      setRedemptionCheckout(preflight);
      if (preflight.cashPaymentStatus === "PENDING") {
        // The confirmation modal requires an explicit staff attestation that
        // cash was received. Resume this cash attempt, do not create another.
        // Database protects against a late card capture, even after a reload.
      } else {
        if (!mayStartPayment(preflight)) {
          await applyRedemptionCheckoutState(preflight);
          setCashConfirmationVisible(false);
          setError(
            "A previous terminal payment is not confirmed safe for cash collection.",
          );
          return;
        }
        const cashAttempt = await services.counter.startRedemptionCashPayment(
          counterContext(),
          redemptionCheckout.redemptionTransactionId,
        );
        setRedemptionCheckout(cashAttempt);
      }
      const completed = await services.counter.confirmRedemptionCashPayment(
        counterContext(),
        redemptionCheckout.redemptionTransactionId,
      );
      setCashConfirmationVisible(false);
      await applyRedemptionCheckoutState(completed);
    } catch (failure) {
      setCashConfirmationVisible(false);
      setError(
        failure instanceof Error
          ? failure.message
          : "Cash confirmation could not be verified. Check the existing transaction before taking another payment.",
      );
      try {
        const latest = await services.counter.redemptionCheckout(
          counterContext(),
          redemptionCheckout.redemptionTransactionId,
        );
        await applyRedemptionCheckoutState(latest);
      } catch {
        // Preserve the already displayed checkout for explicit recovery.
      }
    } finally {
      setBusy(false);
    }
  };

  const closeRedemptionUnpaid = async () => {
    if (!redemptionCheckout || busy) return;
    setBusy(true);
    setError("");
    try {
      await services.counter.closeRedemptionUnpaid(
        counterContext(),
        redemptionCheckout.redemptionTransactionId,
      );
      setCloseUnpaidConfirmationVisible(false);
      clearPendingRedemptionTerminalPayment();
      setRedemptionCheckout(null);
      setManualPaymentStatus(null);
      setRedemptionCheckoutStage("idle");
      setResult(null);
      returnToRedemptionSelection();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to close this unpaid redemption.",
      );
    } finally {
      setBusy(false);
    }
  };

  const completeTestRedemptionPayment = async () => {
    if (!redemptionCheckout) return;

    setBusy(true);
    setError("");

    try {
      const completed = await services.counter.confirmRedemptionTestPayment(
        counterContext(),
        redemptionCheckout.redemptionTransactionId,
        "SUCCEEDED",
      );

      await applyRedemptionCheckoutState(completed);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to complete TEST redemption payment.",
      );
    } finally {
      setBusy(false);
    }
  };

  const acknowledgeRedemptionPricing = async () => {
    if (!redemptionCheckout?.pricingReconciliationHash) return;
    setBusy(true);
    setError("");
    try {
      const acknowledged = await services.counter.acknowledgeRedemptionPricing(
        counterContext(),
        redemptionCheckout.redemptionTransactionId,
        redemptionCheckout.pricingReconciliationHash,
      );
      // Staff must explicitly confirm payment after price acknowledgement;
      // payment-start performs its own fresh preflight.
      await applyRedemptionCheckoutState(acknowledged);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to acknowledge updated POS prices.",
      );
    } finally {
      setBusy(false);
    }
  };

  // Show time elapsed during the current two-minute monitoring window.
  // The interval only refreshes the label: it never polls or starts a payment.
  useEffect(() => {
    if (
      redemptionCheckoutStage !== "waiting" ||
      !pendingRedemptionTerminalPayment ||
      redemptionPaymentTimedOut ||
      redemptionCheckout?.cashPaymentStatus === "PENDING"
    )
      return;

    setPaymentClockNow(Date.now());
    const timer = setInterval(() => setPaymentClockNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [
    redemptionCheckoutStage,
    pendingRedemptionTerminalPayment?.pollingWindowStartedAt,
    redemptionPaymentTimedOut,
    redemptionCheckout?.cashPaymentStatus,
  ]);

  const paymentElapsedSeconds = pendingRedemptionTerminalPayment
    ? Math.min(
        COUNTER_REDEMPTION_PAYMENT_AUTO_POLL_WINDOW_MS / 1_000,
        Math.max(
          0,
          Math.floor(
            (paymentClockNow -
              pendingRedemptionTerminalPayment.pollingWindowStartedAt) /
              1_000,
          ),
        ),
      )
    : 0;
  const paymentElapsedLabel = `${String(Math.floor(paymentElapsedSeconds / 60)).padStart(2, "0")}:${String(paymentElapsedSeconds % 60).padStart(2, "0")}`;

  // Manual checks and automatic polling share the same checkout read.
  // A manual click during an automatic read reuses its response, rather than
  // creating a second GET or changing the foreground polling deadline.
  const checkRedemptionPaymentStatus = async (resumePolling = false) => {
    if (!redemptionCheckout || busy) return;
    const foregroundGeneration = redemptionForegroundGeneration.current;
    const redemptionId = redemptionCheckout.redemptionTransactionId;
    setBusy(true);
    setManualPaymentStatus(null);
    setError("");
    let ownedRead: Promise<CounterRedemptionCheckout> | null = null;
    try {
      let read = checkoutReadInFlightRef.current;
      if (!read) {
        redemptionPaymentPolling.current = true;
        ownedRead = services.counter.redemptionCheckout(
          counterContext(),
          redemptionId,
        );
        checkoutReadInFlightRef.current = ownedRead;
        read = ownedRead;
      }
      const latest = await read;
      if (
        foregroundGeneration !== redemptionForegroundGeneration.current ||
        latest.redemptionTransactionId !== redemptionId
      )
        return;
      const checkedAt = formatCounterTimestamp();
      if (
        isPaidAwaitingCollection(latest) ||
        latest.redemptionStatus === "SUCCESS" ||
        latest.commerceStatus === "COMPLETED"
      ) {
        setManualPaymentStatus(
          `Last checked ${checkedAt}: Payment and redemption completed.`,
        );
        await finishRedemptionCheckout(latest);
      } else if (
        isActiveTerminalAttempt(latest) ||
        latest.commerceStatus === "PROVIDER_IN_PROGRESS"
      ) {
        setRedemptionCheckout(latest);
        const label = paymentAttemptStatusLabel(
          latest.latestPaymentAttempt?.providerStatus,
        );
        setManualPaymentStatus(
          `Last checked ${checkedAt}: ${label}. No final payment outcome has been received. ` +
            `No additional payment was initiated. ${redemptionPaymentTimedOut ? "" : "Automatic monitoring continues."}`,
        );
        // Only an explicit post-timeout resume starts a fresh monitoring window.
        if (
          resumePolling &&
          (redemptionPaymentTimedOut || !pendingRedemptionTerminalPayment)
        ) {
          await beginPendingRedemptionTerminalPayment(latest, Date.now());
        }
      } else if (latest.latestPaymentAttempt?.unresolvedPayment) {
        setRedemptionCheckout(latest);
        clearPendingRedemptionTerminalPayment();
        setRedemptionPaymentTimedOut(true);
        setRedemptionCheckoutStage("waiting");
        setManualPaymentStatus(
          `Last checked ${checkedAt}: Payment outcome remains unresolved. Investigate before taking another payment.`,
        );
      } else if (mayStartPayment(latest)) {
        clearPendingRedemptionTerminalPayment();
        setRedemptionCheckout(latest);
        setRedemptionCheckoutStage("ready");
        setManualPaymentStatus(
          `Last checked ${checkedAt}: No active payment is recorded. Verify payment safety before initiating a new payment.`,
        );
      } else {
        setRedemptionCheckout(latest);
        clearPendingRedemptionTerminalPayment();
        setRedemptionPaymentTimedOut(true);
        setRedemptionCheckoutStage("waiting");
        setManualPaymentStatus(
          `Last checked ${checkedAt}: Payment is not confirmed. Review the existing attempt before any new charge.`,
        );
      }
    } catch (failure) {
      if (foregroundGeneration !== redemptionForegroundGeneration.current)
        return;
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to check payment status.",
      );
      if (!pendingRedemptionTerminalPayment || redemptionPaymentTimedOut)
        setRedemptionPaymentTimedOut(true);
    } finally {
      // Only the caller that started the request can release its lock.
      // The automatic poller owns and releases a reused automatic read.
      if (ownedRead && checkoutReadInFlightRef.current === ownedRead) {
        checkoutReadInFlightRef.current = null;
        redemptionPaymentPolling.current = false;
      }
      if (foregroundGeneration === redemptionForegroundGeneration.current)
        setBusy(false);
    }
  };
  useEffect(() => {
    if (
      redemptionCheckoutStage !== "waiting" ||
      !pendingRedemptionTerminalPayment ||
      redemptionPaymentTimedOut
    )
      return;

    let active = true;
    const foregroundGeneration = redemptionForegroundGeneration.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isCurrentForegroundPoll = () =>
      active && foregroundGeneration === redemptionForegroundGeneration.current;
    const timeout = () => {
      if (!isCurrentForegroundPoll()) return;
      setRedemptionPaymentTimedOut(true);
      setError(
        "Automatic payment-status checks stopped after two minutes. The payment outcome has not been changed.",
      );
    };
    const poll = async () => {
      if (!isCurrentForegroundPoll()) return;
      if (
        Date.now() - pendingRedemptionTerminalPayment.pollingWindowStartedAt >=
        COUNTER_REDEMPTION_PAYMENT_AUTO_POLL_WINDOW_MS
      ) {
        timeout();
        return;
      }
      if (redemptionPaymentPolling.current) {
        timer = setTimeout(() => void poll(), 100);
        return;
      }
      redemptionPaymentPolling.current = true;
      let readPromise: Promise<CounterRedemptionCheckout> | null = null;
      try {
        readPromise = services.counter.redemptionCheckout(
          {
            organizationId: pendingRedemptionTerminalPayment.organizationId,
            storeId: pendingRedemptionTerminalPayment.storeId,
            staffId: pendingRedemptionTerminalPayment.staffId,
          },
          pendingRedemptionTerminalPayment.redemptionTransactionId,
        );
        checkoutReadInFlightRef.current = readPromise;
        const latest = await readPromise;
        if (!isCurrentForegroundPoll()) return;
        // Keep the displayed attempt state in lockstep with the same
        // server-authoritative read that drives recovery decisions.
        setRedemptionCheckout(latest);
        if (
          isPaidAwaitingCollection(latest) ||
          latest.redemptionStatus === "SUCCESS" ||
          latest.commerceStatus === "COMPLETED"
        ) {
          await finishRedemptionCheckout(latest);
          return;
        }
        if (
          latest.latestPaymentAttempt?.unresolvedPayment &&
          !isActiveTerminalAttempt(latest) &&
          latest.commerceStatus !== "PROVIDER_IN_PROGRESS"
        ) {
          setRedemptionPaymentTimedOut(true);
          setError(
            "We haven't received the card payment result. Please check the terminal before trying again.",
          );
          return;
        }
        if (isFailedTerminalAttempt(latest)) {
          clearPendingRedemptionTerminalPayment();
          setRedemptionCheckoutStage(
            mayStartPayment(latest) ? "ready" : "waiting",
          );
          if (!mayStartPayment(latest)) setRedemptionPaymentTimedOut(true);
          setError(
            latest.latestPaymentAttempt?.failureMessage ||
              latest.failureMessage ||
              "The previous terminal payment did not complete.",
          );
          return;
        }
        if (
          !isActiveTerminalAttempt(latest) &&
          latest.commerceStatus !== "PROVIDER_IN_PROGRESS"
        ) {
          clearPendingRedemptionTerminalPayment();
          setRedemptionPaymentTimedOut(true);
          setError(
            "The previous payment outcome is not confirmed. Check status before collecting another payment.",
          );
          return;
        }
        if (
          Date.now() -
            pendingRedemptionTerminalPayment.pollingWindowStartedAt >=
          COUNTER_REDEMPTION_PAYMENT_AUTO_POLL_WINDOW_MS
        ) {
          timeout();
          return;
        }
        timer = setTimeout(
          () => void poll(),
          COUNTER_REDEMPTION_PAYMENT_POLL_INTERVAL_MS,
        );
      } catch {
        if (!isCurrentForegroundPoll()) return;
        if (
          Date.now() -
            pendingRedemptionTerminalPayment.pollingWindowStartedAt >=
          COUNTER_REDEMPTION_PAYMENT_AUTO_POLL_WINDOW_MS
        )
          timeout();
        else
          timer = setTimeout(
            () => void poll(),
            COUNTER_REDEMPTION_PAYMENT_POLL_INTERVAL_MS,
          );
      } finally {
        if (foregroundGeneration === redemptionForegroundGeneration.current) {
          if (checkoutReadInFlightRef.current === readPromise) {
            checkoutReadInFlightRef.current = null;
            redemptionPaymentPolling.current = false;
          }
        }
      }
    };
    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [
    clearPendingRedemptionTerminalPayment,
    pendingRedemptionTerminalPayment,
    redemptionCheckoutStage,
    redemptionPaymentTimedOut,
  ]);
  const latestPaymentAttempt = redemptionCheckout?.latestPaymentAttempt;
  const paymentOutcomeUnresolved =
    latestPaymentAttempt?.unresolvedPayment === true &&
    !!redemptionCheckout &&
    !isActiveTerminalAttempt(redemptionCheckout) &&
    redemptionCheckout.commerceStatus !== "PROVIDER_IN_PROGRESS";
  const terminalRecoveryAvailable =
    !!redemptionCheckout &&
    isFailedTerminalAttempt(redemptionCheckout) &&
    !paymentOutcomeUnresolved;
  const retryCardAvailable =
    terminalRecoveryAvailable && latestPaymentAttempt?.retryAllowed === true;
  useEffect(() => {
    setTerminalPaymentDetailsExpanded(false);
  }, [latestPaymentAttempt?.paymentAttemptId]);
  const executeDynamicRedemption = async () => {
    if (
      !resolvedTransaction ||
      transactionValidation.length === 0 ||
      transactionValidation.some((item) => !item.eligible) ||
      qrExecutionInFlight.current
    ) {
      return;
    }

    qrExecutionInFlight.current = true;
    setError("");

    try {
      recordQrDiagnostic("Retrying financial review");
      await loadRedemptionReview(resolvedTransaction, transactionValidation);
      recordQrDiagnostic("Financial review loaded");
    } catch (failure) {
      recordQrDiagnostic("Financial review unavailable");
      setError(redemptionQrError(failure));
    } finally {
      qrExecutionInFlight.current = false;
    }
  };

  const findCustomerByPhone = async () => {
    if (busy || phoneCustomerLookupInFlight.current || pickupSearchOpening.current) return;
    setError("");

    const normalizedPhone = normalizePhone(phone);
    if (normalizedPhone.length !== MAX_PHONE_DIGITS) {
      setError("Enter a 10-digit phone number.");
      return;
    }

    phoneCustomerLookupInFlight.current = true;
    setBusy(true);
    try {
      const rows = await services.counter.customers(counterContext());
      const row = rows.find(
        (item) => normalizePhone(item.primaryPhone) === normalizedPhone,
      );
      if (!row) {
        throw new Error("No active customer was found for this phone number.");
      }

      // Identification itself is only lookup. The action-bound OTP is requested
      // after the membership (sale) or exact benefits (redemption) are selected.
      await identifyCustomer(row.userId, row);
      setOtpRequestId("");
      setOtpSent(false);
      setOtpCode("");
      setDevCode("");
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "Unable to find customer.",
      );
    } finally {
      phoneCustomerLookupInFlight.current = false;
      setBusy(false);
    }
  };

  const verifyRedemptionOtp = async () => {
    if (otpVerificationInFlight.current) return;
    setError("");

    if (!otpRequestId) {
      setError("Verification session expired. Request a new code.");
      return;
    }
    if (normalizeOtp(otpCode).length !== OTP_LENGTH) {
      setError("Enter the complete 6-digit verification code.");
      return;
    }

    otpVerificationInFlight.current = true;
    setOtpVerifying(true);
    setBusy(true);
    try {
      const completed = await services.counter.completeRedemptionOtp(
        counterContext(),
        otpRequestId,
        normalizeOtp(otpCode),
      );

      const validation = await services.counter.validateRedemptionTransaction(
        counterContext(),
        completed.transactionId,
      );

      // Retain the exact OTP-authorized transaction for POS retries.
      // A provider/order failure must not require another OTP.
      setResolvedTransaction(completed);
      setTransactionValidation(validation);

      setOtpRequestId("");
      setOtpSent(false);
      setPreOtpReview(null);
      setOtpCode("");
      setDevCode("");
      const review = await services.counter.redemptionCheckoutReview(
        counterContext(),
        completed.transactionId,
      );
      // OTP is action-bound to the reviewed selection. The authoritative
      // checkout review supplies the fresh hash for the same persisted
      // transaction; it is not another staff confirmation screen.
      await beginRedemptionCheckout(completed, validation, review.reviewHash);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to verify redemption code.",
      );
    } finally {
      otpVerificationInFlight.current = false;
      setOtpVerifying(false);
      setBusy(false);
    }
  };

  const runSearch = async () => {
    setError("");
    setCustomer(null);
    setMemberships([]);
    const term = searchTerm.trim().toLowerCase();
    if (!term) {
      setError("Enter a phone number or name to search.");
      return;
    }
    try {
      const rows = await services.counter.customers(counterContext());
      const phoneTerm = normalizePhone(searchTerm);
      setSearchResults(
        rows
          .filter(
            (item) =>
              [
                item.firstName,
                item.lastName,
                item.displayName,
                item.primaryEmail,
              ].some((value) => value?.toLowerCase().includes(term)) ||
              (phoneTerm.length > 0 &&
                normalizePhone(item.primaryPhone).includes(phoneTerm)),
          )
          .map((item) => ({
            id: item.userId,
            fullName:
              item.displayName ||
              [item.firstName, item.lastName].filter(Boolean).join(" "),
            phone: item.primaryPhone,
            email: item.primaryEmail ?? undefined,
            createdAt: item.joiningDate,
          })),
      );
      setSearched(true);
    } catch (failure) {
      setSearchResults([]);
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to search customers.",
      );
    }
  };

  const reviewBeforeRedemptionOtp = async () => {
    if (busy || !customer || !selectedSubId || !productSelection.ready) return;
    setBusy(true);
    setError("");
    try {
      if (selectedRedemptionProducts.length === 0) {
        throw new Error("Select at least one Benefit or Offer.");
      }
      const benefitIds = Array.from(selectedBenefitIds);
      const offerIds = Array.from(selectedOfferIds);
      const keys = [
        ...benefitIds.map((id) => `BENEFIT:${id}`),
        ...offerIds.map((id) => `OFFER:${id}`),
      ];
      if (keys.some((key) => !productSelection.selections[key])) {
        throw new Error("Select a product for every Benefit or Offer.");
      }
      const review = await services.counter.redemptionQuote(
        counterContext(),
        selectedSubId,
        benefitIds,
        offerIds,
        Object.fromEntries(
          keys.map((key) => [key, productSelection.selections[key]]),
        ),
      );
      setPreOtpReview(review);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to review redemption.",
      );
    } finally {
      setBusy(false);
    }
  };

  const sendRedemptionOtp = async () => {
    setBusy(true);
    setResult(null);
    setError("");

    try {
      if (!preOtpReview) {
        throw new Error(
          "Load the financial redemption review before sending an OTP.",
        );
      }
      const benefitIds = Array.from(selectedBenefitIds);
      const offerIds = Array.from(selectedOfferIds);

      if (
        !customer ||
        !selectedSubId ||
        benefitIds.length + offerIds.length === 0
      ) {
        throw new Error("Select a customer, membership and at least one item.");
      }

      if (!customer.phone) {
        throw new Error(
          "This customer does not have a phone number. Use Staff-Assisted redemption.",
        );
      }
      const keys = [
        ...benefitIds.map((id) => `BENEFIT:${id}`),
        ...offerIds.map((id) => `OFFER:${id}`),
      ];

      if (
        !productSelection.ready ||
        keys.some((key) => !productSelection.selections[key])
      ) {
        throw new Error(
          "Select a product for each Benefit and Offer before requesting an OTP.",
        );
      }

      const productSelections = Object.fromEntries(
        keys.map((key) => [key, productSelection.selections[key]]),
      );

      const challenge = await services.counter.requestRedemptionOtp(
        counterContext(),
        customer.phone,
        selectedSubId,
        benefitIds,
        offerIds,
        productSelections,
      );

      setOtpRequestId(challenge.challengeId);
      setDevCode(String(challenge.devCode ?? ""));
      setOtpCode("");
      setOtpSent(true);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to send redemption verification code.",
      );
    } finally {
      setBusy(false);
    }
  };

  const runManual = async () => {
    setBusy(true);
    setResult(null);
    setError("");

    try {
      if (
        resolvedTransaction &&
        transactionValidation.length > 0 &&
        transactionValidation.every((item) => item.eligible)
      ) {
        await loadRedemptionReview(resolvedTransaction, transactionValidation);
        return;
      }

      const benefitIds = Array.from(selectedBenefitIds);
      const offerIds = Array.from(selectedOfferIds);

      if (
        !customer ||
        !selectedSubId ||
        benefitIds.length + offerIds.length === 0
      ) {
        throw new Error("Select a customer, membership and at least one item.");
      }

      trackActivity("COUNTER_REDEEM_CLICKED", {
        organizationId: orgId,
        storeId,
        staffId,
        subscriptionId: selectedSubId,
      });

      const keys = [
        ...benefitIds.map((id) => `BENEFIT:${id}`),
        ...offerIds.map((id) => `OFFER:${id}`),
      ];

      if (
        !productSelection.ready ||
        keys.some((key) => !productSelection.selections[key])
      ) {
        throw new Error(
          "Select a product for every Benefit and Offer before continuing.",
        );
      }

      const productSelections = Object.fromEntries(
        keys.map((key) => [key, productSelection.selections[key]]),
      );

      const transaction = await services.counter.createRedemptionTransaction(
        counterContext(),
        selectedSubId,
        benefitIds,
        offerIds,
        "STAFF_ASSISTED",
        productSelections,
      );
      const validation = await services.counter.validateRedemptionTransaction(
        counterContext(),
        transaction.transactionId,
      );
      const rejected = validation.find((item) => !item.eligible);
      if (rejected) {
        throw new Error(
          rejected.rejectionReason ?? "A selected item is no longer available.",
        );
      }

      // Retain the exact transaction so provider/order failure retries the same
      // PENDING basket instead of creating a duplicate redemption transaction.
      setResolvedTransaction(transaction);
      setTransactionValidation(validation);

      await loadRedemptionReview(transaction, validation);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Unable to prepare redemption checkout.",
      );
    } finally {
      setBusy(false);
    }
  };

  const toggleBenefit = (id: string) =>
    setSelectedBenefitIds((previous) => {
      const next = new Set(previous);

      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }

      return next;
    });

  const toggleOffer = (id: string) =>
    setSelectedOfferIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const selectedOption = memberships.find(
    (option) => option.subscription.id === selectedSubId,
  );

  const selectedCount = useMemo(
    () =>
      (selectedOption?.benefits ?? []).filter(
        (benefit) => benefit.available && selectedBenefitIds.has(benefit.id),
      ).length,
    [selectedOption, selectedBenefitIds],
  );

  const consolidatedRedemption =
    action === "redeem" && (mode === "assisted" || mode === "phone");
  const redemptionWorkflowActive =
    action === "redeem" &&
    (redemptionReview !== null ||
      preOtpReview !== null ||
      otpSent ||
      redemptionCheckout !== null ||
      redemptionCheckoutStage !== "idle");
  const redemptionBenefitItems = redemptionSelection?.benefits ?? [];
  const redemptionOfferItems = redemptionSelection?.offers ?? [];
  const redemptionBenefitCount = redemptionBenefitItems.filter(
    (item) => item.status === "AVAILABLE" && selectedBenefitIds.has(item.id),
  ).length;
  const redemptionOfferCount = redemptionOfferItems.filter(
    (item) => item.status === "AVAILABLE" && selectedOfferIds.has(item.id),
  ).length;
  const consolidatedSelectedCount =
    redemptionBenefitCount + redemptionOfferCount;

  const selectedRedemptionProducts: RedemptionItemChoice[] = [
    ...redemptionBenefitItems
      .filter(
        (item) =>
          item.status === "AVAILABLE" && selectedBenefitIds.has(item.id),
      )
      .map((item) => ({
        itemType: "BENEFIT" as const,
        itemId: item.id,
        label: item.displayName,
      })),
    ...redemptionOfferItems
      .filter(
        (item) => item.status === "AVAILABLE" && selectedOfferIds.has(item.id),
      )
      .map((item) => ({
        itemType: "OFFER" as const,
        itemId: item.id,
        label: item.displayName,
      })),
  ];
  const consolidatedSummary = [
    redemptionBenefitCount
      ? `${redemptionBenefitCount} Benefit${redemptionBenefitCount === 1 ? "" : "s"}`
      : "",
    redemptionOfferCount
      ? `${redemptionOfferCount} Offer${redemptionOfferCount === 1 ? "" : "s"}`
      : "",
  ]
    .filter(Boolean)
    .join(" + ");

  /*
   * ------------------------------------------------------------
   * Benefit selection
   * ------------------------------------------------------------
   */

  const renderBenefitSelection = (method: RedemptionMethod) => {
    if (!customer) {
      return null;
    }
    if (redemptionWorkflowActive) {
      return null;
    }

    return (
      <View
        style={{
          gap: SPACING.xs,
        }}
      >
        <Text style={styles.identified}>Customer: {customer.fullName}</Text>

        {memberships.length === 0 ? (
          <Text style={styles.muted}>
            No active memberships at this business.
          </Text>
        ) : (
          <>
            {memberships.length > 1 ? (
              <View style={styles.rowWrap}>
                {memberships.map((option) => {
                  const on = option.subscription.id === selectedSubId;

                  return (
                    <Pressable
                      key={option.subscription.id}
                      testID={`counter-membership-${option.subscription.id}`}
                      disabled={otpSent}
                      onPress={() => {
                        selectMembership(option.subscription.id);
                        if (consolidatedRedemption) {
                          void loadRedemptionSelection(
                            option.subscription.id,
                            customer.id,
                          );
                        }
                      }}
                      style={[styles.chip, on && styles.chipOn]}
                    >
                      <Text style={[styles.chipText, on && styles.chipTextOn]}>
                        {option.tier ?? option.productName}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            {consolidatedRedemption ? (
              <>
                <Text style={styles.sectionTitle}>Benefits</Text>
                {redemptionBenefitItems.map((benefit) => {
                  const selectable = benefit.status === "AVAILABLE";

                  const reservedReference =
                    benefit.status === "RESERVED_FOR_ORDER" &&
                    benefit.displayReason?.startsWith("Reserved for Order ")
                      ? benefit.displayReason
                          .slice("Reserved for Order ".length)
                          .trim()
                      : null;

                  const on = selectable && selectedBenefitIds.has(benefit.id);
                  return (
                    <Pressable
                      key={benefit.id}
                      testID={`counter-benefit-${benefit.id}`}
                      accessibilityRole="button"
                      disabled={busy || (!selectable && !reservedReference)}
                      onPress={() =>
                        reservedReference
                          ? void openReservedOrder(reservedReference)
                          : toggleBenefit(benefit.id)
                      }
                      style={[
                        styles.benefitRow,
                        !selectable &&
                          !reservedReference &&
                          benefit.status !== "RESERVED_OTHER_STORE" && {
                            opacity: 0.5,
                          },
                      ]}
                    >
                      <View style={[styles.check, on && styles.checkOn]}>
                        {on ? <Text style={styles.checkMark}>✓</Text> : null}
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.benefitTitle}>
                          {benefit.displayName}
                        </Text>
                        {benefit.description ? (
                          <Text style={styles.muted}>
                            {benefit.description}
                          </Text>
                        ) : null}
                      </View>

                      {!selectable ? (
                        <Text style={styles.usedTag}>
                          {reservedReference
                            ? `🔒 ${benefit.displayReason} · Open Order`
                            : benefit.status === "RESERVED_OTHER_STORE"
                              ? `🔒 ${benefit.displayReason}`
                              : (benefit.displayReason ?? "UNAVAILABLE")}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })}
                {redemptionOfferItems.length ? (
                  <Text style={styles.sectionTitle}>Offers</Text>
                ) : null}
                {redemptionOfferItems.map((offer) => {
                  const selectable = offer.status === "AVAILABLE";
                  const reservedReference =
                    offer.status === "RESERVED_FOR_ORDER" &&
                    offer.displayReason?.startsWith("Reserved for Order ")
                      ? offer.displayReason
                          .slice("Reserved for Order ".length)
                          .trim()
                      : null;
                  const on = selectable && selectedOfferIds.has(offer.id);
                  return (
                    <Pressable
                      key={offer.id}
                      testID={`counter-offer-${offer.id}`}
                      accessibilityRole="button"
                      disabled={busy || (!selectable && !reservedReference)}
                      onPress={() =>
                        reservedReference
                          ? void openReservedOrder(reservedReference)
                          : toggleOffer(offer.id)
                      }
                      style={[
                        styles.offerRow,
                        !selectable &&
                          !reservedReference &&
                          offer.status !== "RESERVED_OTHER_STORE" && {
                            opacity: 0.5,
                          },
                      ]}
                    >
                      <View style={[styles.check, on && styles.checkOn]}>
                        {on ? <Text style={styles.checkMark}>✓</Text> : null}
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.benefitTitle}>
                          {offer.displayName}
                        </Text>
                        {offer.badgeText ? (
                          <Text style={styles.offerBadge}>
                            {offer.badgeText}
                          </Text>
                        ) : null}
                        {offer.description ? (
                          <Text style={styles.muted}>{offer.description}</Text>
                        ) : null}
                      </View>

                      {!selectable ? (
                        <Text style={styles.usedTag}>
                          {reservedReference
                            ? `🔒 ${offer.displayReason} · Open Order`
                            : offer.status === "RESERVED_OTHER_STORE"
                              ? `🔒 ${offer.displayReason}`
                              : (offer.displayReason ?? "UNAVAILABLE")}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </>
            ) : (
              selectedOption?.benefits.map((benefit) => {
                const on =
                  benefit.available && selectedBenefitIds.has(benefit.id);

                return (
                  <Pressable
                    key={benefit.id}
                    testID={`counter-benefit-${benefit.id}`}
                    disabled={!benefit.available || otpSent}
                    onPress={() => toggleBenefit(benefit.id)}
                    style={[
                      styles.benefitRow,
                      !benefit.available && {
                        opacity: 0.5,
                      },
                    ]}
                  >
                    <View style={[styles.check, on && styles.checkOn]}>
                      {on ? <Text style={styles.checkMark}>✓</Text> : null}
                    </View>

                    <View
                      style={{
                        flex: 1,
                      }}
                    >
                      <Text style={styles.benefitTitle}>
                        {benefit.displayName ?? benefit.benefitName}
                      </Text>

                      {benefit.description ? (
                        <Text style={styles.muted}>{benefit.description}</Text>
                      ) : null}
                    </View>

                    {!benefit.available ? (
                      <Text style={styles.usedTag}>USED</Text>
                    ) : null}
                  </Pressable>
                );
              })
            )}
            {consolidatedRedemption &&
            (method === RedemptionMethod.STAFF_ASSISTED || mode === "phone") &&
            selectedSubId &&
            selectedRedemptionProducts.length > 0 ? (
              <RedemptionProductPicker
                subscriptionId={selectedSubId}
                showStoreAvailability={false}
                items={selectedRedemptionProducts}
                loadChoices={(item) =>
                  services.counter.redemptionProductChoices(
                    counterContext(),
                    selectedSubId,
                    item.itemType,
                    item.itemId,
                  )
                }
                onChange={setProductSelection}
              />
            ) : null}
            <View style={styles.redeemBar}>
              <Text style={styles.muted}>
                {consolidatedRedemption
                  ? consolidatedSummary
                    ? `${consolidatedSummary} selected`
                    : "No items selected"
                  : `${selectedCount} selected`}
              </Text>

              {method === RedemptionMethod.STAFF_ASSISTED ? (
                <Pressable
                  testID="counter-redeem-staff-assisted"
                  disabled={consolidatedSelectedCount === 0 || busy}
                  onPress={() => runManual()}
                  style={[
                    styles.primaryBtn,
                    (consolidatedSelectedCount === 0 || busy) &&
                      styles.btnDisabled,
                  ]}
                >
                  <Text style={styles.primaryBtnText}>
                    {busy ? "Preparing..." : "Review Redemption"}
                  </Text>
                </Pressable>
              ) : !otpSent ? (
                <Pressable
                  testID="counter-send-redemption-otp"
                  disabled={consolidatedSelectedCount === 0 || busy}
                  onPress={() => void reviewBeforeRedemptionOtp()}
                  style={[
                    styles.primaryBtn,
                    (consolidatedSelectedCount === 0 || busy) &&
                      styles.btnDisabled,
                  ]}
                >
                  <Text style={styles.primaryBtnText}>Review Redemption</Text>
                </Pressable>
              ) : (
                <View style={styles.otpSection}>
                  <Text style={styles.label}>Redemption Verification</Text>

                  <Text style={styles.muted}>
                    OTP is bound to this membership and the selected items.
                  </Text>

                  {devCode ? (
                    <Text style={styles.tiny}>Dev code: {devCode}</Text>
                  ) : null}

                  <TextInput
                    testID="counter-redemption-otp"
                    value={otpCode}
                    onChangeText={(value) => setOtpCode(normalizeOtp(value))}
                    placeholder="Enter OTP"
                    placeholderTextColor={COLORS.textMuted}
                    keyboardType="number-pad"
                    maxLength={OTP_LENGTH}
                    style={styles.input}
                  />

                  <Pressable
                    testID="counter-redemption-verify"
                    disabled={
                      otpVerifying ||
                      normalizeOtp(otpCode).length !== OTP_LENGTH
                    }
                    onPress={() => {
                      Keyboard.dismiss();
                      void verifyRedemptionOtp();
                    }}
                    style={[
                      styles.primaryBtn,
                      (otpVerifying ||
                        normalizeOtp(otpCode).length !== OTP_LENGTH) &&
                        styles.btnDisabled,
                    ]}
                  >
                    <Text style={styles.primaryBtnText}>
                      {otpVerifying ? "Verifying..." : "Verify & Continue"}
                    </Text>
                  </Pressable>

                  <Pressable
                    testID="counter-redemption-cancel-otp"
                    disabled={otpVerifying}
                    onPress={() => {
                      setOtpRequestId("");
                      setOtpSent(false);
                      setOtpCode("");
                      setDevCode("");
                      setError("");
                    }}
                    style={styles.secondaryBtn}
                  >
                    <Text style={styles.secondaryBtnText}>Cancel OTP</Text>
                  </Pressable>
                </View>
              )}
            </View>
          </>
        )}
        <Pressable
          testID="counter-cancel-redemption-selection"
          disabled={busy}
          onPress={resetIdentity}
          style={[styles.secondaryBtn, busy && styles.btnDisabled]}
        >
          <Text style={styles.secondaryBtnText}>Cancel Selection</Text>
        </Pressable>
      </View>
    );
  };

  /*
   * ------------------------------------------------------------
   * Sale catalogue
   * ------------------------------------------------------------
   */

  const renderSaleCatalog = () => {
    if (!customer) {
      return null;
    }

    return (
      <View
        style={{
          gap: SPACING.xs,
        }}
      >
        <Text style={styles.identified}>Customer: {customer.fullName}</Text>

        <View style={{ gap: SPACING.xs }}>
          <Text style={styles.label}>Membership Offer QR (optional)</Text>

          {resolvedMembershipPurchaseOffer ? (
            <>
              <Text style={styles.identified}>
                Offer applied: {resolvedMembershipPurchaseOffer.displayName}
              </Text>

              <Pressable
                testID="counter-clear-membership-offer-qr"
                onPress={clearMembershipOfferQr}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>Remove Offer</Text>
              </Pressable>
            </>
          ) : (
            <>
              {membershipOfferScannerActive ? (
                <View style={styles.cameraFrame}>
                  <CameraView
                    style={styles.camera}
                    facing="back"
                    barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                    onBarcodeScanned={({ data }) =>
                      void resolveMembershipOfferQr(data)
                    }
                    onMountError={() => {
                      setMembershipOfferScannerActive(false);

                      setError(
                        "The camera is unavailable on this device. Enter the Membership Offer QR reference instead.",
                      );
                    }}
                  />

                  <Pressable
                    onPress={() => setMembershipOfferScannerActive(false)}
                    style={styles.cameraCancel}
                  >
                    <Text style={styles.secondaryBtnText}>Cancel camera</Text>
                  </Pressable>
                </View>
              ) : null}

              <Pressable
                testID="counter-scan-membership-offer-qr"
                disabled={busy}
                onPress={() => void startMembershipOfferCameraScan()}
                style={[styles.primaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.primaryBtnText}>
                  {busy ? "Resolving..." : "Scan Membership Offer QR"}
                </Text>
              </Pressable>

              <TextInput
                testID="counter-membership-offer-qr-input"
                value={membershipOfferQrText}
                onChangeText={setMembershipOfferQrText}
                placeholder="Membership Offer QR reference"
                placeholderTextColor={COLORS.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.input}
              />

              <Pressable
                testID="counter-use-membership-offer-qr"
                disabled={!membershipOfferQrText.trim() || busy}
                onPress={() => {
                  Keyboard.dismiss();
                  void resolveMembershipOfferQr(membershipOfferQrText);
                }}
                style={[
                  styles.secondaryBtn,
                  (!membershipOfferQrText.trim() || busy) && styles.btnDisabled,
                ]}
              >
                <Text style={styles.secondaryBtnText}>Use Offer QR</Text>
              </Pressable>
            </>
          )}
        </View>

        {memberships.length ? (
          <>
            <Text style={styles.label}>Current memberships</Text>

            {memberships.map((option) => (
              <View key={option.subscription.id} style={{ gap: 2 }}>
                <Text style={styles.benefitTitle}>
                  {option.tier ?? "Membership"}
                </Text>
                <Text style={styles.muted}>{option.productName} · owned</Text>
              </View>
            ))}
          </>
        ) : null}

        <Text style={styles.label}>Available memberships</Text>

        {availableForSale.length ? (
          availableForSale.map((product) => (
            <View key={product.id} style={styles.saleRow}>
              <View
                style={{
                  flex: 1,
                }}
              >
                <Text style={styles.benefitTitle}>
                  {product.plans[0]?.subscriptionPlanName ??
                    product.displayName ??
                    "Membership"}
                </Text>

                <Text style={styles.muted}>
                  {product.membershipProductName} · {priceLabel(product)}
                </Text>
              </View>

              <Pressable
                testID={`counter-sell-${product.id}`}
                onPress={() => sellProduct(product.id)}
                style={styles.primaryBtnInline}
              >
                <Text style={styles.primaryBtnText}>Sell</Text>
              </Pressable>
            </View>
          ))
        ) : (
          <Text style={styles.muted}>No available products.</Text>
        )}
      </View>
    );
  };

  const afterIdentify = (method: RedemptionMethod) => (
    <View style={{ gap: 10 }}>
      {customer ? (
        <Pressable
          testID="counter-customer-transaction-history"
          onPress={() =>
            router.push(
              `${APP_ROUTES.counter.transactions}?organizationId=${encodeURIComponent(orgId)}&storeId=${encodeURIComponent(storeId)}&staffId=${encodeURIComponent(staffId)}&customerUserId=${encodeURIComponent(customer.id)}` as never,
            )
          }
          style={styles.secondaryBtn}
        >
          <Text style={styles.secondaryBtnText}>Transaction History</Text>
        </Pressable>
      ) : null}
      {action === "sell" ? renderSaleCatalog() : renderBenefitSelection(method)}
    </View>
  );

  const fixedPosContextReady = Boolean(
    session?.posContext &&
    loadedOrgId === orgId &&
    counterStaff &&
    store &&
    staffId &&
    storeId,
  );
  const normalContextReady = Boolean(
    session &&
    loadedOrgId === orgId &&
    principalStaffIsCurrent &&
    counterStaff &&
    store &&
    staffId &&
    storeId,
  );
  const counterContextReady = session?.posContext
    ? fixedPosContextReady
    : normalContextReady;
  const blockedCounterMessage =
    loadedOrgId !== orgId
      ? "Resolving your Counter access…"
      : !authenticatedStaffId
        ? "Counter access requires an active Counter Operator profile linked to your account."
        : !principalStaffIsCurrent
          ? "Your Counter Operator profile is inactive or unavailable."
          : !storeId
            ? "Your Counter Operator profile needs an active eligible store assignment."
            : "Counter access requires an active Counter Operator profile and store assignment.";

  useEffect(() => {
    if (
      !requestedResumeTransactionId ||
      !counterContextReady ||
      completedResumeRequest.current === requestedResumeTransactionId
    ) {
      return;
    }
    completedResumeRequest.current = requestedResumeTransactionId;
    void resumePendingTransaction(requestedResumeTransactionId);
  }, [counterContextReady, requestedResumeTransactionId]);

  /*
   * ------------------------------------------------------------
   * Render
   * ------------------------------------------------------------
   */

  if (!counterContextReady) {
    return (
      <ScrollView
        testID="staff-counter-blocked-screen"
        style={styles.screen}
        contentContainerStyle={styles.content}
      >
        <Text style={styles.h1}>Counter</Text>
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Counter unavailable</Text>
          <Text style={styles.muted}>{blockedCounterMessage}</Text>
          {hasCapability("ORG_ADMIN_ACCESS", orgId) ? (
            <Pressable
              testID="counter-configure-access"
              onPress={() =>
                router.push(APP_ROUTES.orgAdmin.usersAccess(orgId) as never)
              }
              style={styles.secondaryBtn}
            >
              <Text style={styles.secondaryBtnText}>
                Configure Users &amp; Access
              </Text>
            </Pressable>
          ) : null}
        </View>
        {error ? (
          <Text testID="counter-error" style={styles.errorText}>
            {error}
          </Text>
        ) : null}
      </ScrollView>
    );
  }

  return (
    <ScrollView
      ref={counterScrollRef}
      testID="staff-counter-screen"
      style={styles.screen}
      contentContainerStyle={[styles.content, { paddingBottom: 96 }]}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
      onFocus={() => {
        if (Platform.OS === "web" || Keyboard.isVisible()) {
          revealCounterFocusedInput();
        }
      }}
    >
      <Text style={styles.h1}>Counter</Text>

      <Text style={styles.muted}>
        Redeem member benefits — QR or staff-assisted.
      </Text>

      {/* Fixed staff context */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Signed in</Text>

        <View style={styles.ctxRow}>
          <Text style={styles.ctxLabel}>Business</Text>
          <Text style={styles.ctxValue}>
            {(loadedOrgId === orgId
              ? counterOrganization?.displayName
              : null) ?? "Loading..."}
          </Text>
        </View>

        <View style={styles.ctxRow}>
          <Text style={styles.ctxLabel}>Store</Text>
          {storeChoices.length > 1 &&
          !eligibleStores?.primary &&
          !session?.posContext ? (
            <Pressable
              testID="counter-store-selector"
              onPress={() => setStorePickerVisible(true)}
              style={styles.contextSelector}
            >
              <Text style={styles.contextSelectorText}>
                {store?.name ?? "Select store"}
              </Text>
            </Pressable>
          ) : (
            <Text style={styles.ctxValue}>{store?.name ?? "—"}</Text>
          )}
        </View>

        <View style={styles.ctxRow}>
          <Text style={styles.ctxLabel}>Staff</Text>
          {session?.posContext || principalStaffIsCurrent || !selectedStaff ? (
            <Text style={styles.ctxValue}>
              {counterStaff
                ? `${counterStaffName || "Staff"} · ${counterStaff.role}`
                : selectedStaff
                  ? `${staffNamesById[selectedStaff.id] || selectedStaff.designation || selectedStaff.staffCode} · ${selectedStaff.role}`
                  : activeStaffMembers.length === 0
                    ? "No active staff"
                    : "Resolving staff..."}
            </Text>
          ) : (
            <Pressable
              testID="counter-staff-selector"
              onPress={() => setStaffPickerVisible(true)}
              style={styles.contextSelector}
            >
              <Text style={styles.contextSelectorText}>
                {counterStaff
                  ? `${counterStaffName || counterStaff.staffCode} · ${counterStaff.role}`
                  : selectedStaff
                    ? `${staffNamesById[selectedStaff.id] || selectedStaff.designation || selectedStaff.staffCode} · ${selectedStaff.role}`
                    : activeStaffMembers.length > 0
                      ? "Select staff"
                      : "No active staff"}
              </Text>
            </Pressable>
          )}
        </View>
      </View>

      <Modal
        visible={staffPickerVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setStaffPickerVisible(false)}
      >
        <Pressable
          style={styles.modalBackdrop}
          onPress={() => setStaffPickerVisible(false)}
        >
          <Pressable style={styles.modalCard} onPress={() => undefined}>
            <Text style={styles.cardTitle}>Select Counter Staff</Text>
            <Text style={styles.muted}>
              Operational staff selection for{" "}
              {counterOrganization?.displayName ?? orgId}.
            </Text>
            {activeStaffMembers.map((item) => (
              <Pressable
                key={item.id}
                testID={`counter-staff-option-${item.id}`}
                style={styles.staffOption}
                onPress={() => {
                  resetIdentity();
                  setSelectedStaffId(item.id);
                  setSelectedStoreId("");
                  setStaffPickerVisible(false);
                }}
              >
                <Text style={styles.benefitTitle}>
                  {staffNamesById[item.id] ||
                    item.designation?.trim() ||
                    item.staffCode}
                </Text>
                <Text style={styles.muted}>
                  {item.designation?.trim() || item.staffCode}
                </Text>
              </Pressable>
            ))}
          </Pressable>
        </Pressable>
      </Modal>

      <Modal
        visible={storePickerVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setStorePickerVisible(false)}
      >
        <Pressable
          style={styles.modalBackdrop}
          onPress={() => setStorePickerVisible(false)}
        >
          <Pressable style={styles.modalCard} onPress={() => undefined}>
            <Text style={styles.cardTitle}>Select Counter Store</Text>
            {storeChoices.map((item) => (
              <Pressable
                key={item.id}
                testID={`counter-store-option-${item.id}`}
                style={styles.staffOption}
                onPress={() => {
                  resetIdentity();
                  setSelectedStoreId(item.id);
                  setStorePickerVisible(false);
                }}
              >
                <Text style={styles.benefitTitle}>{item.name}</Text>
              </Pressable>
            ))}
          </Pressable>
        </Pressable>
      </Modal>

      <Modal
        visible={cashConfirmationVisible}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!busy) setCashConfirmationVisible(false);
        }}
      >
        <Pressable
          style={styles.modalBackdrop}
          onPress={() => {
            if (!busy) setCashConfirmationVisible(false);
          }}
        >
          <Pressable style={styles.modalCard} onPress={() => undefined}>
            <Text style={styles.cardTitle}>Confirm Cash &amp; Redeem</Text>
            <Text style={styles.muted}>
              Record cash received only after collecting the exact amount below.
            </Text>
            <View style={styles.ctxRow}>
              <Text style={styles.ctxLabel}>Redemption</Text>
              <Text style={styles.ctxValue}>
                {redemptionCheckout?.transactionNumber ?? ""}
              </Text>
            </View>
            <View style={styles.ctxRow}>
              <Text style={styles.ctxLabel}>Cash received</Text>
              <Text style={styles.ctxValue}>
                {redemptionCheckout?.currencyCode ?? ""}{" "}
                {((redemptionCheckout?.totalMinor ?? 0) / 100).toFixed(2)}
              </Text>
            </View>
            <Text style={styles.muted}>
              This completes the existing redemption. It does not send a Poynt
              payment request.
            </Text>
            <View style={styles.rowWrap}>
              <Pressable
                disabled={busy}
                onPress={() => setCashConfirmationVisible(false)}
                style={[styles.secondaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.secondaryBtnText}>Cancel</Text>
              </Pressable>
              <Pressable
                testID="counter-redemption-confirm-cash"
                disabled={busy}
                onPress={() => void confirmReviewedRedemptionCashPayment()}
                style={[styles.primaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.primaryBtnText}>
                  {busy ? "Confirming..." : "Confirm Cash Received"}
                </Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      <Modal
        visible={missingAttemptConfirmation !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setMissingAttemptConfirmation(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.cardTitle}>Verify Previous Payment</Text>
            <Text style={styles.muted}>
              We cannot see the earlier card payment. Please check the terminal
              and confirm the customer was not charged before continuing.
            </Text>
            <Text style={styles.muted}>
              Redemption: {redemptionCheckout?.transactionNumber ?? ""}
            </Text>
            <View style={styles.rowWrap}>
              <Pressable
                disabled={busy}
                onPress={() => setMissingAttemptConfirmation(null)}
                style={[styles.secondaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.secondaryBtnText}>
                  Not Verified / Go Back
                </Text>
              </Pressable>
              <Pressable
                testID="counter-redemption-verify-missing-attempt"
                disabled={busy || !redemptionCheckout}
                onPress={() => {
                  if (!redemptionCheckout) return;
                  const choice = missingAttemptConfirmation;
                  verifiedMissingAttemptIdRef.current =
                    redemptionCheckout.redemptionTransactionId;
                  setMissingAttemptConfirmation(null);
                  if (choice === "POYNT") void startReviewedRedemptionPayment();
                  if (choice === "CASH") setCashConfirmationVisible(true);
                }}
                style={[styles.primaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.primaryBtnText}>
                  I Verified No Previous Payment
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={cashFallbackVisible}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!busy) setCashFallbackVisible(false);
        }}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.cardTitle}>
              {cashFallbackAction === "CASH"
                ? "Continue with Cash"
                : "Cancel Redemption"}
            </Text>
            <Text style={styles.muted}>
              Please check the card terminal before proceeding.
            </Text>
            <Text style={styles.muted}>
              Redemption: {redemptionCheckout?.transactionNumber ?? ""}
            </Text>
            <Pressable
              testID="counter-timeout-terminal-confirmation"
              disabled={busy}
              onPress={() =>
                setCashFallbackCheckedTerminal((current) => !current)
              }
              style={styles.secondaryBtn}
            >
              <Text style={styles.secondaryBtnText}>
                {cashFallbackCheckedTerminal ? "☑" : "☐"} I checked the
                terminal. No successful card payment was shown.
              </Text>
            </Pressable>
            <Text style={styles.muted}>
              {cashFallbackAction === "CASH"
                ? "Continue with cash payment?"
                : "Cancel this redemption?"}
            </Text>
            <Text style={styles.muted}>
              {cashFallbackAction === "CASH"
                ? "After continuing, collect cash and confirm the amount received."
                : "This will cancel the redemption. No benefits will be used."}
            </Text>
            {cashFallbackRequestResult ? (
              <Text style={styles.muted}>{cashFallbackRequestResult}</Text>
            ) : null}
            <View style={styles.rowWrap}>
              <Pressable
                disabled={busy}
                onPress={() => setCashFallbackVisible(false)}
                style={[styles.secondaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.secondaryBtnText}>Back</Text>
              </Pressable>
              <Pressable
                testID="counter-timeout-confirm-recovery"
                disabled={busy || !cashFallbackCheckedTerminal}
                onPress={() => void recoverAfterTerminalTimeout()}
                style={[
                  styles.primaryBtn,
                  (busy || !cashFallbackCheckedTerminal) && styles.btnDisabled,
                ]}
              >
                <Text style={styles.primaryBtnText}>
                  {busy
                    ? "Please wait..."
                    : cashFallbackAction === "CASH"
                      ? "Continue to Cash"
                      : "Cancel Redemption"}
                </Text>
              </Pressable>
            </View>
            <Pressable
              disabled={busy}
              onPress={continueWithNextCustomer}
              style={styles.secondaryBtn}
            >
              <Text style={styles.secondaryBtnText}>
                Continue with Next Customer
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <Modal
        visible={closeUnpaidConfirmationVisible}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!busy) setCloseUnpaidConfirmationVisible(false);
        }}
      >
        <Pressable
          style={styles.modalBackdrop}
          onPress={() => {
            if (!busy) setCloseUnpaidConfirmationVisible(false);
          }}
        >
          <Pressable style={styles.modalCard} onPress={() => undefined}>
            <Text style={styles.cardTitle}>Close Unpaid Redemption</Text>
            <Text style={styles.muted}>
              Confirm only when the terminal outcome is recorded as declined or
              cancelled. This does not refund, reverse, or consume the
              redemption.
            </Text>
            <View style={styles.ctxRow}>
              <Text style={styles.ctxLabel}>Redemption</Text>
              <Text style={styles.ctxValue}>
                {redemptionCheckout?.transactionNumber ?? ""}
              </Text>
            </View>
            <View style={styles.rowWrap}>
              <Pressable
                disabled={busy}
                onPress={() => setCloseUnpaidConfirmationVisible(false)}
                style={[styles.secondaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.secondaryBtnText}>Keep Open</Text>
              </Pressable>
              <Pressable
                testID="counter-redemption-confirm-close-unpaid"
                disabled={busy}
                onPress={() => void closeRedemptionUnpaid()}
                style={[styles.primaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.primaryBtnText}>
                  {busy ? "Closing..." : "Confirm Close Unpaid"}
                </Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* Redeem vs Sell */}
      <View style={styles.modeRow}>
        {(["redeem", "sell"] as const).map((currentAction) => {
          const on = currentAction === action;

          return (
            <Pressable
              key={currentAction}
              testID={`counter-action-${currentAction}`}
              onPress={() => {
                setAction(currentAction);

                setMode(currentAction === "redeem" ? "qr" : "phone");

                resetIdentity();
              }}
              style={[styles.modeBtn, on && styles.modeBtnOn]}
            >
              <Text style={[styles.modeText, on && styles.modeTextOn]}>
                {currentAction === "redeem" ? "Redeem" : "Sell Membership"}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Mode */}
      <View style={styles.modeRow}>
        {(action === "redeem"
          ? (["qr", "phone", "assisted"] as Mode[])
          : (["phone", "assisted", "new"] as Mode[])
        ).map((currentMode) => {
          const on = currentMode === mode;

          const label =
            currentMode === "qr"
              ? "Scan QR"
              : currentMode === "phone"
                ? "Phone Lookup"
                : currentMode === "assisted"
                  ? "Staff-Assisted"
                  : "New Customer";

          return (
            <Pressable
              key={currentMode}
              testID={`counter-mode-${currentMode}`}
              onPress={() => {
                setMode(currentMode);

                resetIdentity();
              }}
              style={[styles.modeBtn, on && styles.modeBtnOn]}
            >
              <Text style={[styles.modeText, on && styles.modeTextOn]}>
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* QR */}
      {action === "redeem" &&
      mode === "qr" &&
      (dynamicRedemptionStage === "success" ||
        dynamicRedemptionStage === "scan" ||
        (dynamicRedemptionStage === "review" &&
          !redemptionReview &&
          !redemptionCheckout &&
          redemptionCheckoutStage === "idle")) ? (
        <View style={styles.card}>
          {dynamicRedemptionStage === "success" && executedTransaction ? (
            <>
              <Text style={styles.cardTitle}>
                {redemptionCheckout?.fulfillmentOrderId
                  ? "Order created successfully"
                  : "Redemption successful"}
              </Text>
              <Text style={styles.resultMsg}>
                {
                  transactionValidation.filter(
                    (item) => item.itemType === "BENEFIT",
                  ).length
                }{" "}
                benefit
                {transactionValidation.filter(
                  (item) => item.itemType === "BENEFIT",
                ).length === 1
                  ? ""
                  : "s"}{" "}
                and{" "}
                {
                  transactionValidation.filter(
                    (item) => item.itemType === "OFFER",
                  ).length
                }{" "}
                offer
                {transactionValidation.filter(
                  (item) => item.itemType === "OFFER",
                ).length === 1
                  ? ""
                  : "s"}{" "}
                {redemptionCheckout?.fulfillmentOrderId
                  ? "reserved for this order. Actual redemption happens during collection in Orders."
                  : "redeemed."}
              </Text>
              <Text style={styles.muted}>
                Transaction: {executedTransaction.transactionNumber}
              </Text>
              <Pressable
                testID="counter-redemption-scan-next"
                onPress={resetDynamicRedemption}
                style={styles.primaryBtn}
              >
                <Text style={styles.primaryBtnText}>Done / Scan Next</Text>
              </Pressable>
            </>
          ) : dynamicRedemptionStage === "review" &&
            resolvedTransaction &&
            !redemptionReview ? (
            <>
              <Text style={styles.cardTitle}>
                Redeem {transactionValidation.length} item
                {transactionValidation.length === 1 ? "" : "s"}
              </Text>
              <Text style={styles.muted}>
                Transaction {resolvedTransaction.transactionNumber}. The
                financial summary must be loaded and reviewed before redemption
                can be confirmed.
              </Text>
              {(["BENEFIT", "OFFER"] as const).map((itemType) => {
                const items = transactionValidation.filter(
                  (item) => item.itemType === itemType,
                );
                if (!items.length) return null;
                return (
                  <View key={itemType} style={styles.redemptionSection}>
                    <Text style={styles.label}>
                      {itemType === "BENEFIT" ? "Benefits" : "Offers"}
                    </Text>
                    {items.map((item) => (
                      <View key={item.itemId} style={styles.redemptionItem}>
                        <View
                          style={[
                            styles.redemptionIndicator,
                            item.eligible
                              ? styles.redemptionEligible
                              : styles.redemptionIneligible,
                          ]}
                        >
                          <Text style={styles.redemptionIndicatorText}>
                            {item.eligible ? "✓" : "×"}
                          </Text>
                        </View>
                        <View style={styles.redemptionItemContent}>
                          <Text style={styles.benefitTitle}>
                            {item.displayName?.trim() ||
                              (itemType === "BENEFIT" ? "Benefit" : "Offer")}
                          </Text>
                          {item.description ? (
                            <Text style={styles.muted}>{item.description}</Text>
                          ) : null}
                          {!item.eligible && item.rejectionReason ? (
                            <Text style={styles.redemptionRejection}>
                              {item.rejectionReason}
                            </Text>
                          ) : null}
                        </View>
                      </View>
                    ))}
                  </View>
                );
              })}
              <Pressable
                testID="counter-confirm-consolidated-redemption"
                disabled={
                  busy ||
                  transactionValidation.length === 0 ||
                  transactionValidation.some((item) => !item.eligible)
                }
                onPress={executeDynamicRedemption}
                style={[
                  styles.primaryBtn,
                  (busy ||
                    transactionValidation.length === 0 ||
                    transactionValidation.some((item) => !item.eligible)) &&
                    styles.btnDisabled,
                ]}
              >
                <Text style={styles.primaryBtnText}>
                  {busy
                    ? "Loading financial summary..."
                    : "Retry Financial Summary"}
                </Text>
              </Pressable>
              <Pressable
                testID="counter-scan-another-redemption-qr"
                disabled={busy}
                onPress={resetDynamicRedemption}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>Scan Another QR</Text>
              </Pressable>
            </>
          ) : (
            <>
              {!pickupOrder ? (
                <>
                  <Text style={styles.cardTitle}>
                    Scan Redemption / Pickup QR
                  </Text>
                  <Text style={styles.muted}>
                    Scan the customer&apos;s Redemption or Pickup QR. For a
                    pre-order, verification and payment happen here; Orders
                    handles handover.
                  </Text>
                  {scannerActive ? (
                    <View style={styles.cameraFrame}>
                      <CameraView
                        style={styles.camera}
                        facing="back"
                        barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                        onCameraReady={() => {
                          recordQrDiagnostic("Camera ready");
                          setQrDiagnostics((previous) => ({
                            ...previous,
                            cameraReady: true,
                          }));
                        }}
                        onBarcodeScanned={({ data }) => {
                          qrDiagnosticsRef.current += 1;

                          const detectedAt = formatCounterTimestamp();

                          console.log("[MEMGINE_QR]", {
                            event: "QR_DETECTED",
                            detectedAt,
                            count: qrDiagnosticsRef.current,
                            payloadLength: data.length,
                            platform: Platform.OS,
                          });

                          setQrDiagnostics((previous) => ({
                            ...previous,
                            stage: "QR detected — resolving",
                            detectedCount: qrDiagnosticsRef.current,
                            lastDetectedAt: detectedAt,
                            payloadLength: data.length,
                          }));

                          void resolveRedemptionQr(data);
                        }}
                        onMountError={(event) => {
                          recordQrDiagnostic("Camera initialization failed");

                          console.error("[MEMGINE_QR] Camera mount error", {
                            message: event.message,
                          });

                          setScannerActive(false);
                          setError(
                            "The camera is unavailable on this device. Enter the QR reference instead.",
                          );
                        }}
                      />
                      <Pressable
                        onPress={() => setScannerActive(false)}
                        style={styles.cameraCancel}
                      >
                        <Text style={styles.secondaryBtnText}>
                          Cancel camera
                        </Text>
                      </Pressable>
                    </View>
                  ) : null}
                  <Pressable
                    testID="counter-qr-diagnostics-open"
                    accessibilityRole="button"
                    accessibilityLabel="Open QR scanner diagnostics"
                    onPress={() => setQrDiagnosticsVisible(true)}
                    style={{
                      alignSelf: "flex-start",
                      paddingVertical: 6,
                      paddingHorizontal: 4,
                    }}
                  >
                    <Text style={{ color: COLORS.text, fontWeight: "600" }}>
                      + QR Diagnostics
                    </Text>
                  </Pressable>
                  <Modal
                    visible={qrDiagnosticsVisible}
                    transparent
                    animationType="fade"
                    onRequestClose={() => setQrDiagnosticsVisible(false)}
                  >
                    <Pressable
                      style={styles.modalBackdrop}
                      onPress={() => setQrDiagnosticsVisible(false)}
                    >
                      <Pressable
                        style={styles.modalCard}
                        onPress={() => undefined}
                      >
                        <Text style={styles.cardTitle}>
                          QR Scanner Diagnostics
                        </Text>
                        <Text style={styles.muted}>
                          Platform: {Platform.OS}
                        </Text>
                        <Text style={styles.muted}>
                          Stage: {qrDiagnostics.stage}
                        </Text>
                        <Text style={styles.muted}>
                          Camera ready:{" "}
                          {qrDiagnostics.cameraReady ? "Yes" : "No"}
                        </Text>
                        <Text style={styles.muted}>
                          QR detected: {qrDiagnostics.detectedCount} times
                        </Text>
                        <Text style={styles.muted}>
                          Last detection: {qrDiagnostics.lastDetectedAt}
                        </Text>
                        <Text style={styles.muted}>
                          Payload length: {qrDiagnostics.payloadLength}
                        </Text>
                        <Pressable
                          testID="counter-qr-diagnostics-close"
                          accessibilityRole="button"
                          onPress={() => setQrDiagnosticsVisible(false)}
                          style={styles.secondaryBtn}
                        >
                          <Text style={styles.secondaryBtnText}>Close</Text>
                        </Pressable>
                      </Pressable>
                    </Pressable>
                  </Modal>
                  <Pressable
                    testID="counter-scan-redemption-qr"
                    disabled={busy}
                    onPress={() => void startCameraScan()}
                    style={[styles.primaryBtn, busy && styles.btnDisabled]}
                  >
                    <Text style={styles.primaryBtnText}>
                      {busy ? "Resolving..." : "Scan Redemption / Pickup QR"}
                    </Text>
                  </Pressable>
                  <Text style={styles.label}>
                    Enter 6-digit verification code / Redemption QR reference
                  </Text>
                  <TextInput
                    testID="counter-qr-input"
                    editable={!pickupOrder}
                    value={tokenText}
                    onChangeText={setTokenText}
                    placeholder="6-digit code or QR reference"
                    placeholderTextColor={COLORS.textMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="off"
                    returnKeyType="done"
                    onSubmitEditing={() => {
                      if (!tokenText.trim() || busy || pickupOrder) return;
                      Keyboard.dismiss();
                      void resolveRedemptionQr(tokenText);
                    }}
                    style={styles.input}
                  />
                  <Pressable
                    testID="counter-redeem-qr"
                    disabled={!tokenText.trim() || busy || !!pickupOrder}
                    onPress={() => {
                      Keyboard.dismiss();
                      void resolveRedemptionQr(tokenText);
                    }}
                    style={[
                      styles.primaryBtn,
                      (!tokenText.trim() || busy || !!pickupOrder) &&
                        styles.btnDisabled,
                    ]}
                  >
                    <Text style={styles.primaryBtnText}>
                      Verify Code / Use QR Reference
                    </Text>
                  </Pressable>
                </>
              ) : null}

              {pickupOrder ? (
                <View
                  style={styles.pickupCheckoutPanel}
                  testID="counter-309f-pickup-order"
                >
                  <CounterOrderFinancialReview order={pickupOrder} />

                  {!pickupOrder.lifecycle?.verificationMethod &&
                  pickupOrder.lifecycle?.canAuthorizeCollection ? (
                    <>
                      <Text style={styles.muted}>
                        An order reference identifies the order. Verify the
                        customer to continue.
                      </Text>
                      <Pressable
                        style={styles.secondaryBtn}
                        disabled={busy}
                        onPress={() => setOrderVerification("phone")}
                      >
                        <Text style={styles.secondaryBtnText}>
                          Verify by Phone OTP
                        </Text>
                      </Pressable>
                      <Pressable
                        style={styles.secondaryBtn}
                        disabled={busy}
                        onPress={() => setOrderVerification("assisted")}
                      >
                        <Text style={styles.secondaryBtnText}>
                          Staff-Assisted Verification
                        </Text>
                      </Pressable>
                    </>
                  ) : null}
                  {orderVerification ? (
                    <CounterOrderVerification
                      key={`${pickupOrder.id}:${orderVerification}`}
                      context={counterContext()}
                      order={pickupOrder}
                      mode={orderVerification}
                      onClose={() => setOrderVerification(undefined)}
                      onVerified={() => {
                        setOrderVerification(undefined);
                        void refreshPickupOrder(pickupOrder.id).catch(() =>
                          setPickupError(
                            "Refresh failed. Check order verification.",
                          ),
                        );
                      }}
                    />
                  ) : null}

                  {pickupOrder.lifecycle?.canStartTerminal ||
                  pickupOrder.lifecycle?.canStartCash ? (
                    <>
                      <Text style={styles.paymentSectionTitle}>
                        Collect Payment
                      </Text>
                      <View style={styles.pickupPaymentChoices}>
                        {pickupOrder.lifecycle?.canStartTerminal ? (
                          <Pressable
                            testID="counter-pickup-terminal-payment"
                            accessibilityRole="button"
                            disabled={
                              busy ||
                              !counterFinancialReviewAvailable(pickupOrder) ||
                              !pickupOrder.lifecycle?.verificationMethod
                            }
                            onPress={() =>
                              void runPickupPayment("start-terminal")
                            }
                            style={[
                              styles.pickupPaymentChoice,
                              (busy ||
                                !counterFinancialReviewAvailable(pickupOrder) ||
                                !pickupOrder.lifecycle?.verificationMethod) &&
                                styles.btnDisabled,
                            ]}
                          >
                            <Text style={styles.pickupPaymentChoiceTitle}>
                              Terminal
                            </Text>
                            <Text style={styles.pickupPaymentChoiceHint}>
                              Card / Tap / Wallet
                            </Text>
                          </Pressable>
                        ) : null}
                        {pickupOrder.lifecycle?.canStartCash ? (
                          <Pressable
                            testID="counter-pickup-cash-payment"
                            accessibilityRole="button"
                            disabled={
                              busy ||
                              !counterFinancialReviewAvailable(pickupOrder) ||
                              !pickupOrder.lifecycle?.verificationMethod
                            }
                            onPress={() => void runPickupPayment("start-cash")}
                            style={[
                              styles.pickupPaymentChoice,
                              (busy ||
                                !counterFinancialReviewAvailable(pickupOrder) ||
                                !pickupOrder.lifecycle?.verificationMethod) &&
                                styles.btnDisabled,
                            ]}
                          >
                            <Text style={styles.pickupPaymentChoiceTitle}>
                              Cash
                            </Text>
                            <Text style={styles.pickupPaymentChoiceHint}>
                              Pay at counter
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    </>
                  ) : null}

                  {pickupOrder.lifecycle?.canConfirmCash ? (
                    <>
                      <Pressable
                        onPress={() => setPickupCashConfirm((v) => !v)}
                        style={styles.secondaryBtn}
                      >
                        <Text style={styles.secondaryBtnText}>
                          {pickupCashConfirm ? "✓ " : "○ "}I received the
                          displayed cash amount
                        </Text>
                      </Pressable>

                      <Pressable
                        disabled={busy || !pickupCashConfirm}
                        onPress={() => void runPickupPayment("confirm-cash")}
                        style={[
                          styles.primaryBtn,
                          (busy || !pickupCashConfirm) && styles.btnDisabled,
                        ]}
                      >
                        <Text style={styles.primaryBtnText}>
                          Confirm Cash Received
                        </Text>
                      </Pressable>
                    </>
                  ) : null}

                  {pickupOrder.lifecycle?.terminalRecoveryAttemptId ? (
                    <>
                      <Text style={styles.muted}>
                        Payment unconfirmed. Inspect the physical terminal
                        before taking cash.
                      </Text>

                      <Pressable
                        onPress={() => setPickupRecoveryConfirm((v) => !v)}
                        style={styles.secondaryBtn}
                      >
                        <Text style={styles.secondaryBtnText}>
                          {pickupRecoveryConfirm ? "✓ " : "○ "}I confirmed no
                          successful terminal charge
                        </Text>
                      </Pressable>

                      <Pressable
                        disabled={busy || !pickupRecoveryConfirm}
                        onPress={() =>
                          void runPickupPayment("recover-terminal")
                        }
                        style={[
                          styles.secondaryBtn,
                          (busy || !pickupRecoveryConfirm) &&
                            styles.btnDisabled,
                        ]}
                      >
                        <Text style={styles.secondaryBtnText}>
                          Check Terminal and Take Cash
                        </Text>
                      </Pressable>
                    </>
                  ) : null}

                  {pickupError ? (
                    <Text style={styles.errorText}>{pickupError}</Text>
                  ) : null}

                  <View style={styles.pickupUtilityRow}>
                    <Pressable
                      disabled={busy || checkingPickupStatus}
                      onPress={() => void checkPickupStatus(pickupOrder.id)}
                      style={[
                        styles.pickupUtilityButton,
                        (busy || checkingPickupStatus) && styles.btnDisabled,
                      ]}
                    >
                      <Text style={styles.secondaryBtnText}>
                        {checkingPickupStatus ? "Checking…" : "Check Status"}
                      </Text>
                    </Pressable>

                    <Pressable
                      disabled={busy}
                      onPress={resetDynamicRedemption}
                      style={[
                        styles.pickupUtilityButton,
                        busy && styles.btnDisabled,
                      ]}
                    >
                      <Text style={styles.secondaryBtnText}>Next Customer</Text>
                    </Pressable>
                  </View>
                  {pickupStatusNotice ? (
                    <Text accessibilityLiveRegion="polite" style={styles.muted}>
                      {pickupStatusNotice}
                    </Text>
                  ) : null}
                  {ENABLE_DEV_POYNT_SIMULATOR &&
                  pickupOrder.lifecycle?.journey === "ADVANCE_PAY_AT_COUNTER" &&
                  pickupOrder.lifecycle?.canStartTerminal &&
                  counterFinancialReviewAvailable(pickupOrder) ? (
                    <View style={styles.pickupSimulatorPanel}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{
                          expanded: pickupSimulatorExpanded,
                        }}
                        onPress={() =>
                          setPickupSimulatorExpanded((value) => !value)
                        }
                        style={{ minHeight: 44, justifyContent: "center" }}
                      >
                        <Text style={styles.identified}>
                          DEV · Payment Simulator{" "}
                          {pickupSimulatorExpanded ? "▲" : "▼"}
                        </Text>
                      </Pressable>

                      {pickupSimulatorExpanded ? (
                        <>
                          <Text style={styles.muted}>
                            Simulation only. No real payment will be collected.
                          </Text>

                          {(
                            [
                              ["SUCCESS", "Simulate Approved"],
                              ["DECLINE", "Simulate Declined"],
                              ["CANCEL", "Simulate Cancelled"],
                            ] as const
                          ).map(([outcome, label]) => (
                            <Pressable
                              key={outcome}
                              disabled={busy || simulatingPoyntOutcome !== null}
                              onPress={() =>
                                void simulateAdvancePickupPayment(outcome)
                              }
                              style={[
                                styles.secondaryBtn,
                                (busy || simulatingPoyntOutcome !== null) &&
                                  styles.btnDisabled,
                              ]}
                            >
                              <Text style={styles.secondaryBtnText}>
                                {label}
                              </Text>
                            </Pressable>
                          ))}

                          {simulatingPoyntOutcome !== null ? (
                            <Text style={styles.muted}>
                              Processing simulated terminal outcome…
                            </Text>
                          ) : null}
                        </>
                      ) : null}
                    </View>
                  ) : null}

                  <Text style={styles.muted}>
                    Order preparation, final handover and benefit consumption
                    remain in Orders.
                  </Text>
                </View>
              ) : null}

              {!pickupOrder ? (
                <View style={{ marginTop: 12 }}>
                  {alreadyVerifiedNotice ? (
                    <View
                      style={styles.alreadyVerifiedNotice}
                      testID="counter-pickup-already-verified-notice"
                    >
                      <Text style={styles.alreadyVerifiedNoticeText}>
                        This pickup code was already verified. Search for the existing
                        order below to reopen it. No new
                        verification or payment will be started.
                      </Text>
                    </View>
                  ) : null}
                  <CounterOrderSearch key={`${orgId}:${storeId}:${staffId}`} context={counterContext()} disabled={busy || scannerActive}
                    onSelect={(order) => void openSearchedPickupOrder(order)} />
                  {pickupError ? (
                    <Text style={styles.errorText}>{pickupError}</Text>
                  ) : null}
                </View>
              ) : null}

              {error ? (
                <Pressable
                  testID="counter-redemption-scan-again"
                  onPress={resetDynamicRedemption}
                  style={styles.secondaryBtn}
                >
                  <Text style={styles.secondaryBtnText}>Scan Again</Text>
                </Pressable>
              ) : null}
            </>
          )}
        </View>
      ) : null}

      {/* Phone lookup — OTP is requested only after the exact action is selected */}
      {mode === "phone" &&
      (action !== "redeem" || !redemptionWorkflowActive) ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Phone Lookup</Text>

          <Text style={styles.muted}>
            Find the customer first. For a sale, the single OTP is requested
            after the membership is selected. For a manual redemption, it is
            requested after the exact benefits are selected.
          </Text>

          {!customer ? (
            <>
              <TextInput
                testID="counter-phone-input"
                value={phone}
                onChangeText={(value) => setPhone(normalizePhone(value))}
                placeholder="Customer phone number"
                placeholderTextColor={COLORS.textMuted}
                keyboardType="number-pad"
                maxLength={MAX_PHONE_DIGITS}
                style={styles.input}
              />

              <Pressable
                testID="counter-find-phone"
                disabled={busy || normalizePhone(phone).length !== MAX_PHONE_DIGITS}
                onPress={() => {
                  Keyboard.dismiss();
                  void findCustomerByPhone();
                }}
                style={[
                  styles.primaryBtn,
                  normalizePhone(phone).length !== MAX_PHONE_DIGITS &&
                    styles.btnDisabled,
                ]}
              >
                <Text style={styles.primaryBtnText}>Find Customer</Text>
              </Pressable>
            </>
          ) : null}

          {action === "redeem" && !customer ? (
            <View style={{ gap: 8, marginTop: 12 }}>
              <Text style={styles.cardTitle}>Existing orders</Text>
              <Text style={styles.muted}>Locate a previous order without starting a new redemption.</Text>
              <CounterOrderSearch key={`${orgId}:${storeId}:${staffId}`} context={counterContext()} phoneOnly disabled={busy}
                onSelect={(order) => void openSearchedPickupOrder(order)} />
            </View>
          ) : null}
          {afterIdentify(RedemptionMethod.OTP)}
        </View>
      ) : null}

      {/* Staff-Assisted */}
      {mode === "assisted" &&
      (action !== "redeem" || !redemptionWorkflowActive) ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Staff-Assisted Lookup</Text>

          <Text style={styles.muted}>
            For customers without their phone/app. Search by phone or name — no
            OTP.
          </Text>

          <View style={styles.searchRow}>
            <TextInput
              testID="counter-search-input"
              value={searchTerm}
              onChangeText={setSearchTerm}
              placeholder="Customer phone or name"
              placeholderTextColor={COLORS.textMuted}
              autoCapitalize="none"
              style={[
                styles.input,
                {
                  flex: 1,
                },
              ]}
            />

            <Pressable
              testID="counter-search"
              onPress={() => {
                Keyboard.dismiss();
                void runSearch();
              }}
              style={styles.primaryBtnInline}
            >
              <Text style={styles.primaryBtnText}>Search</Text>
            </Pressable>
          </View>

          {searched && searchResults.length === 0 ? (
            <Text style={styles.muted}>No matching customers.</Text>
          ) : null}

          {!customer && searchResults.length > 0 ? (
            <View
              style={{
                gap: 6,
              }}
            >
              {searchResults.map((searchCustomer) => (
                <Pressable
                  key={searchCustomer.id}
                  testID={`counter-customer-${searchCustomer.id}`}
                  onPress={() => identifyCustomer(searchCustomer.id)}
                  style={styles.customerRow}
                >
                  <Text style={styles.benefitTitle}>
                    {searchCustomer.fullName}
                  </Text>

                  <Text style={styles.muted}>
                    {searchCustomer.phone ??
                      searchCustomer.email ??
                      searchCustomer.id}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          {afterIdentify(RedemptionMethod.STAFF_ASSISTED)}
        </View>
      ) : null}

      {/* New Customer */}
      {action === "sell" && mode === "new" ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>New Customer</Text>

          <Text style={styles.muted}>
            Add the customer details and choose a membership. The customer will
            receive one purchase-bound OTP after the membership is selected. The
            customer is created only when that verified purchase completes.
          </Text>

          {!customer ? (
            countries.length > 0 && userStatuses.length > 0 ? (
              <CustomerForm
                organizationId={orgId}
                stores={[]}
                initialSourceStoreId={store?.id}
                hideAcquisitionSection
                hideUserStatusSection
                countries={countries}
                userStatuses={userStatuses}
                activeUserStatusId={
                  userStatuses.find(
                    (status) =>
                      status.statusCode?.trim().toUpperCase() === "ACTIVE",
                  )?.id ?? ""
                }
                mode="add"
                onSave={handleNewCustomerFormSave}
                onCancel={() => {
                  counterCheckout.clear();
                  setNewCustomerWasExisting(false);
                  setError("");
                }}
              />
            ) : (
              <Text style={styles.muted}>
                Loading customer reference data...
              </Text>
            )
          ) : (
            <View style={styles.customerSavedBox}>
              <Text style={styles.identified}>
                {newCustomerWasExisting
                  ? "Existing customer found — choose a membership"
                  : "Customer details ready — choose a membership"}
              </Text>

              {newCustomerWasExisting ? (
                <Text style={styles.muted}>
                  This phone number already belongs to an existing customer, so
                  the existing customer will be used.
                </Text>
              ) : null}

              <Text style={styles.muted}>{customer.fullName}</Text>
              {customer.phone ? (
                <Text style={styles.tiny}>{customer.phone}</Text>
              ) : null}
              {customer.email ? (
                <Text style={styles.tiny}>{customer.email}</Text>
              ) : null}
            </View>
          )}

          {afterIdentify(RedemptionMethod.STAFF_ASSISTED)}
        </View>
      ) : null}

      {action === "redeem" &&
      redemptionCheckoutStage === "failed" &&
      !redemptionCheckout &&
      resolvedTransaction &&
      transactionValidation.length > 0 &&
      transactionValidation.every((item) => item.eligible) ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>POS Checkout Not Completed</Text>
          <Text style={styles.muted}>
            The redemption is still pending and has not consumed any Benefit or
            Offer.
          </Text>

          <Pressable
            testID="counter-redemption-retry-checkout"
            disabled={busy}
            onPress={() =>
              void loadRedemptionReview(
                resolvedTransaction,
                transactionValidation,
              )
            }
            style={[styles.primaryBtn, busy && styles.btnDisabled]}
          >
            <Text style={styles.primaryBtnText}>
              {busy ? "Loading..." : "Retry Financial Summary"}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {action === "redeem" &&
      mode === "phone" &&
      preOtpReview &&
      !redemptionReview &&
      !redemptionCheckout &&
      !resolvedTransaction ? (
        <View testID="counter-redemption-pre-otp-review" style={styles.card}>
          <Text style={styles.cardTitle}>Review Redemption</Text>
          <Text style={styles.muted}>
            Confirm the current prices, discounts and estimated tax before
            requesting the customer&apos;s OTP.
          </Text>
          <Text style={styles.identified}>Customer: {customer?.fullName}</Text>
          <Text style={styles.muted}>Store: {store?.name ?? storeId}</Text>
          {preOtpReview.lines.map((item) => (
            <View
              key={`${item.itemType}:${item.itemId}`}
              style={styles.redemptionItem}
            >
              <View style={styles.redemptionItemContent}>
                <Text style={styles.benefitTitle}>{item.productName}</Text>
                <Text style={styles.muted}>
                  {item.itemType === "BENEFIT" ? "Benefit" : "Offer"} · Quantity{" "}
                  {item.quantity} · {preOtpReview.currencyCode}{" "}
                  {(item.unitPriceMinor / 100).toFixed(2)} each
                </Text>
                {item.allocations.map((allocation) => (
                  <Text key={allocation.adjustmentId} style={styles.muted}>
                    {allocation.itemType === "BENEFIT" ? "Benefit" : "Offer"}{" "}
                    discount: -{preOtpReview.currencyCode}{" "}
                    {(allocation.appliedAmountMinor / 100).toFixed(2)}
                  </Text>
                ))}
              </View>
              <Text style={styles.ctxValue}>
                {preOtpReview.currencyCode}{" "}
                {(item.subtotalMinor / 100).toFixed(2)}
              </Text>
            </View>
          ))}
          <View style={styles.ctxRow}>
            <Text style={styles.ctxLabel}>Subtotal</Text>
            <Text style={styles.ctxValue}>
              {preOtpReview.currencyCode}{" "}
              {(preOtpReview.subtotalMinor / 100).toFixed(2)}
            </Text>
          </View>
          <View style={styles.ctxRow}>
            <Text style={styles.ctxLabel}>Benefits / Offers</Text>
            <Text style={styles.ctxValue}>
              -{preOtpReview.currencyCode}{" "}
              {(preOtpReview.adjustmentTotalMinor / 100).toFixed(2)}
            </Text>
          </View>
          <View style={styles.ctxRow}>
            <Text style={styles.ctxLabel}>Estimated tax</Text>
            <Text style={styles.ctxValue}>
              {preOtpReview.currencyCode}{" "}
              {(preOtpReview.taxTotalMinor / 100).toFixed(2)}
            </Text>
          </View>
          <View style={styles.ctxRow}>
            <Text style={styles.ctxLabel}>Estimated total payable</Text>
            <Text style={styles.ctxValue}>
              {preOtpReview.currencyCode}{" "}
              {(preOtpReview.totalMinor / 100).toFixed(2)}
            </Text>
          </View>
          <RedemptionSavingsRow
            amountMinor={preOtpReview.adjustmentTotalMinor}
            currency={preOtpReview.currencyCode}
          />
          <Text style={styles.muted}>
            Estimated from current POS prices. The server will revalidate
            eligibility and pricing after OTP.
          </Text>
          {!otpSent ? (
            <View style={styles.rowWrap}>
              <Pressable
                testID="counter-redemption-pre-otp-back"
                disabled={busy}
                onPress={() => {
                  setPreOtpReview(null);
                  setError("");
                }}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>
                  Back / Edit Selection
                </Text>
              </Pressable>
              <Pressable
                testID="counter-send-redemption-otp"
                disabled={busy}
                onPress={() => void sendRedemptionOtp()}
                style={[styles.primaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.primaryBtnText}>
                  {busy ? "Sending..." : "Confirm & Send OTP"}
                </Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.otpSection}>
              <Text style={styles.label}>Redemption Verification</Text>
              <Text style={styles.muted}>
                OTP authorizes the selections reviewed above.
              </Text>
              {devCode ? (
                <Text style={styles.tiny}>Dev code: {devCode}</Text>
              ) : null}
              <TextInput
                testID="counter-redemption-otp"
                value={otpCode}
                onChangeText={(value) => setOtpCode(normalizeOtp(value))}
                placeholder="Enter OTP"
                placeholderTextColor={COLORS.textMuted}
                keyboardType="number-pad"
                maxLength={OTP_LENGTH}
                style={styles.input}
              />
              <Pressable
                testID="counter-redemption-verify"
                disabled={
                  otpVerifying || normalizeOtp(otpCode).length !== OTP_LENGTH
                }
                onPress={() => {
                  Keyboard.dismiss();
                  void verifyRedemptionOtp();
                }}
                style={[
                  styles.primaryBtn,
                  (otpVerifying ||
                    normalizeOtp(otpCode).length !== OTP_LENGTH) &&
                    styles.btnDisabled,
                ]}
              >
                <Text style={styles.primaryBtnText}>
                  {otpVerifying ? "Verifying..." : "Verify & Continue"}
                </Text>
              </Pressable>
              <Pressable
                testID="counter-redemption-cancel-otp"
                disabled={otpVerifying}
                onPress={() => {
                  setOtpSent(false);
                  setOtpRequestId("");
                  setOtpCode("");
                  setDevCode("");
                  setError("");
                }}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>Cancel OTP</Text>
              </Pressable>
            </View>
          )}
        </View>
      ) : null}

      {action === "redeem" &&
      redemptionReview &&
      redemptionCheckoutStage === "idle" ? (
        <View testID="counter-redemption-review" style={styles.card}>
          <Text style={styles.cardTitle}>Review Redemption</Text>
          <Text style={styles.muted}>
            Redemption {redemptionReview.transactionNumber}
          </Text>
          <Text style={styles.identified}>
            Customer: {customer?.fullName ?? "Customer"}
          </Text>
          <Text style={styles.muted}>Store: {store?.name ?? storeId}</Text>
          {redemptionReview.lines.map((line) => (
            <View key={line.redemptionItemId} style={styles.redemptionItem}>
              <View style={styles.redemptionItemContent}>
                <Text style={styles.benefitTitle}>{line.productName}</Text>
                <Text style={styles.muted}>
                  Quantity {line.quantity} · {line.currencyCode}{" "}
                  {(line.unitPriceMinor / 100).toFixed(2)} each
                </Text>
                {line.allocations.map((allocation) => (
                  <Text key={allocation.adjustmentId} style={styles.muted}>
                    {allocation.itemType === "BENEFIT" ? "Benefit" : "Offer"}{" "}
                    allocation: -{line.currencyCode}{" "}
                    {(allocation.appliedAmountMinor / 100).toFixed(2)}
                  </Text>
                ))}
              </View>
              <Text style={styles.ctxValue}>
                {line.currencyCode} {(line.lineSubtotalMinor / 100).toFixed(2)}
              </Text>
            </View>
          ))}
          <View style={styles.ctxRow}>
            <Text style={styles.ctxLabel}>Subtotal</Text>
            <Text style={styles.ctxValue}>
              {redemptionReview.currencyCode}{" "}
              {(redemptionReview.subtotalMinor / 100).toFixed(2)}
            </Text>
          </View>
          <View style={styles.ctxRow}>
            <Text style={styles.ctxLabel}>Benefits / Offers</Text>
            <Text style={styles.ctxValue}>
              -{redemptionReview.currencyCode}{" "}
              {(redemptionReview.adjustmentTotalMinor / 100).toFixed(2)}
            </Text>
          </View>
          <View style={styles.ctxRow}>
            <Text style={styles.ctxLabel}>Estimated tax</Text>
            <Text style={styles.ctxValue}>
              {redemptionReview.currencyCode}{" "}
              {(
                (redemptionReview.payableTotalMinor -
                  redemptionReview.subtotalMinor +
                  redemptionReview.adjustmentTotalMinor) /
                100
              ).toFixed(2)}
            </Text>
          </View>
          <View style={styles.ctxRow}>
            <Text style={styles.ctxLabel}>Estimated total payable</Text>
            <Text style={styles.ctxValue}>
              {redemptionReview.currencyCode}{" "}
              {(redemptionReview.payableTotalMinor / 100).toFixed(2)}
            </Text>
          </View>
          <RedemptionSavingsRow
            amountMinor={redemptionReview.adjustmentTotalMinor}
            currency={redemptionReview.currencyCode}
          />
          <Text style={styles.muted}>
            This is an estimate. Final provider-order totals are confirmed
            before payment is sent.
          </Text>
          <View style={styles.rowWrap}>
            <Pressable
              testID="counter-redemption-review-back"
              disabled={busy}
              onPress={returnToRedemptionSelection}
              style={[styles.secondaryBtn, busy && styles.btnDisabled]}
            >
              <Text style={styles.secondaryBtnText}>Back / Edit Selection</Text>
            </Pressable>
            <Pressable
              testID="counter-redemption-review-confirm"
              disabled={busy}
              onPress={() => void confirmRedemptionReview()}
              style={[styles.primaryBtn, busy && styles.btnDisabled]}
            >
              <Text style={styles.primaryBtnText}>
                {busy ? "Confirming..." : "Confirm Redemption"}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {action === "redeem" &&
      redemptionCheckout &&
      redemptionCheckoutStage !== "idle" &&
      redemptionCheckoutStage !== "complete" ? (
        <View testID="counter-redemption-checkout" style={styles.card}>
          <Text style={styles.cardTitle}>
            {redemptionCheckoutStage === "preparing"
              ? "Preparing POS Order"
              : redemptionCheckoutStage === "waiting"
                ? redemptionPaymentTimedOut
                  ? needsMissingAttemptVerification(redemptionCheckout)
                    ? "Payment Status Needs Verification"
                    : "Card Payment Not Confirmed"
                  : "Waiting for Payment"
                : redemptionCheckoutStage === "failed"
                  ? "Payment Not Completed"
                  : redemptionCheckout.latestPaymentAttempt?.providerStatus ===
                      "FAILED"
                    ? "Previous Payment Declined"
                    : redemptionCheckout.latestPaymentAttempt
                          ?.providerStatus === "CANCELLED"
                      ? "Previous Payment Cancelled"
                      : "Ready for Payment"}
          </Text>

          <Text style={styles.muted}>
            Redemption {redemptionCheckout.transactionNumber}
          </Text>

          {redemptionCheckout.subtotalMinor != null &&
          redemptionCheckout.currencyCode ? (
            <>
              <View style={styles.ctxRow}>
                <Text style={styles.ctxLabel}>POS subtotal</Text>
                <Text style={styles.ctxValue}>
                  {redemptionCheckout.currencyCode}{" "}
                  {(redemptionCheckout.subtotalMinor / 100).toFixed(2)}
                </Text>
              </View>

              <View style={styles.ctxRow}>
                <Text style={styles.ctxLabel}>Benefit / Offer discount</Text>
                <Text style={styles.ctxValue}>
                  {redemptionCheckout.currencyCode}{" "}
                  {(
                    (redemptionCheckout.adjustmentTotalMinor ?? 0) / 100
                  ).toFixed(2)}
                </Text>
              </View>

              <View style={styles.ctxRow}>
                <Text style={styles.ctxLabel}>Tax</Text>
                <Text style={styles.ctxValue}>
                  {redemptionCheckout.currencyCode}{" "}
                  {((redemptionCheckout.taxTotalMinor ?? 0) / 100).toFixed(2)}
                </Text>
              </View>

              <View style={styles.ctxRow}>
                <Text style={styles.ctxLabel}>Amount to pay</Text>
                <Text style={styles.ctxValue}>
                  {redemptionCheckout.currencyCode}{" "}
                  {((redemptionCheckout.totalMinor ?? 0) / 100).toFixed(2)}
                </Text>
              </View>
            </>
          ) : null}

          <RedemptionSavingsRow
            amountMinor={
              redemptionCheckoutStage === "preparing" ||
              (redemptionCheckout.pricingReconciliationRequired &&
                !redemptionCheckout.pricingAcknowledged)
                ? undefined
                : redemptionCheckout.adjustmentTotalMinor
            }
            currency={redemptionCheckout.currencyCode}
          />

          {redemptionCheckout.pricingReconciliationRequired &&
          !redemptionCheckout.pricingAcknowledged ? (
            <View style={styles.customerSavedBox}>
              <Text style={styles.identified}>POS prices changed</Text>
              <Text style={styles.muted}>
                Review the current Poynt prices before sending payment to the
                terminal.
              </Text>
              {(redemptionCheckout.pricingDiscrepancies ?? []).map((item) => (
                <View key={item.lineId} style={styles.ctxRow}>
                  <Text style={styles.ctxLabel}>{item.productName}</Text>
                  <Text style={styles.ctxValue}>
                    {item.storedCurrencyCode}{" "}
                    {(item.storedPriceMinor / 100).toFixed(2)}
                    {" -> "}
                    {item.poyntCurrencyCode}{" "}
                    {(item.poyntPriceMinor / 100).toFixed(2)}
                  </Text>
                </View>
              ))}
              <Pressable
                testID="counter-redemption-acknowledge-pricing"
                disabled={busy}
                onPress={() => void acknowledgeRedemptionPricing()}
                style={[styles.primaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.primaryBtnText}>
                  {busy ? "Confirming..." : "Acknowledge Updated POS Prices"}
                </Text>
              </Pressable>
            </View>
          ) : null}
          {latestPaymentAttempt ? (
            <View
              style={styles.customerSavedBox}
              testID="counter-payment-attempt-status"
            >
              <Text style={styles.identified}>
                {paymentAttemptOutcomeLabel(latestPaymentAttempt)}
              </Text>
              <Pressable
                testID="counter-redemption-toggle-payment-details"
                accessibilityRole="button"
                accessibilityState={{
                  expanded: terminalPaymentDetailsExpanded,
                }}
                onPress={() =>
                  setTerminalPaymentDetailsExpanded((expanded) => !expanded)
                }
                style={styles.paymentDetailsToggle}
              >
                <Text style={styles.secondaryBtnText}>
                  {terminalPaymentDetailsExpanded ? "−" : "+"} Terminal payment
                  details
                </Text>
              </Pressable>
              {terminalPaymentDetailsExpanded ? (
                <View style={styles.paymentDetailsContent}>
                  <View style={styles.ctxRow}>
                    <Text style={styles.ctxLabel}>Provider</Text>
                    <Text style={styles.ctxValue}>Poynt</Text>
                  </View>
                  <View style={styles.ctxRow}>
                    <Text style={styles.ctxLabel}>Method</Text>
                    <Text style={styles.ctxValue}>Terminal</Text>
                  </View>
                  <View style={styles.ctxRow}>
                    <Text style={styles.ctxLabel}>Status</Text>
                    <Text style={styles.ctxValue}>
                      {paymentAttemptStatusLabel(
                        latestPaymentAttempt.providerStatus,
                      )}
                    </Text>
                  </View>
                  <View style={styles.ctxRow}>
                    <Text style={styles.ctxLabel}>Reference</Text>
                    <Text style={styles.ctxValue}>
                      {latestPaymentAttempt.providerReferenceId}
                    </Text>
                  </View>
                  {latestPaymentAttempt.failureMessage ? (
                    <View style={styles.ctxRow}>
                      <Text style={styles.ctxLabel}>Terminal response</Text>
                      <Text style={styles.ctxValue}>
                        {latestPaymentAttempt.failureMessage}
                      </Text>
                    </View>
                  ) : null}
                  {latestPaymentAttempt.lastCallbackAt ? (
                    <View style={styles.ctxRow}>
                      <Text style={styles.ctxLabel}>Last update</Text>
                      <Text style={styles.ctxValue}>
                        {formatCounterTimestamp(
                          new Date(latestPaymentAttempt.lastCallbackAt),
                        )}
                      </Text>
                    </View>
                  ) : null}
                  <View style={styles.ctxRow}>
                    <Text style={styles.ctxLabel}>Amount</Text>
                    <Text style={styles.ctxValue}>
                      {redemptionCheckout.currencyCode ?? ""}{" "}
                      {((redemptionCheckout.totalMinor ?? 0) / 100).toFixed(2)}
                    </Text>
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}
          {redemptionCheckoutStage === "waiting" && manualPaymentStatus ? (
            <Text
              testID="counter-redemption-manual-status-result"
              style={styles.identified}
            >
              {manualPaymentStatus}
            </Text>
          ) : null}

          {redemptionCheckoutStage === "waiting" ? (
            <View style={styles.rowWrap}>
              {!redemptionPaymentTimedOut &&
              redemptionCheckout.cashPaymentStatus !== "PENDING" ? (
                <View
                  style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                >
                  <ActivityIndicator color={COLORS.accent} />
                  {pendingRedemptionTerminalPayment ? (
                    <Text
                      testID="counter-redemption-payment-elapsed"
                      accessibilityLabel={`Payment check: ${paymentElapsedLabel} elapsed out of 2 minutes`}
                      style={styles.identified}
                    >
                      {paymentElapsedLabel} / 02:00
                    </Text>
                  ) : null}
                </View>
              ) : null}
              <Text style={styles.identified}>
                {redemptionCheckout.cashPaymentStatus === "PENDING"
                  ? "Cash payment is waiting for confirmation. Confirm only after receiving the cash."
                  : paymentOutcomeUnresolved
                    ? "We have not received the card payment result. Please check the terminal before taking another payment."
                    : restoredRedemptionIdRef.current ===
                          redemptionCheckout.redemptionTransactionId &&
                        !redemptionCheckout.latestPaymentAttempt
                      ? "We could not find the earlier card payment details. Please check the terminal before accepting another payment."
                      : redemptionCheckout.latestPaymentAttempt
                            ?.providerStatus === "SUCCEEDED"
                        ? "The terminal shows the card payment succeeded. Please check the transaction before trying again."
                        : isFailedTerminalAttempt(redemptionCheckout) &&
                            !retryCardAvailable
                          ? "Please check this payment before trying again."
                          : redemptionPaymentTimedOut
                            ? "The card payment is still awaiting confirmation. Check the terminal, then choose cash or cancel. You can also check again or help the next customer."
                            : pendingRedemptionTerminalPayment
                              ? "Checking the existing Poynt payment every two seconds. No new payment request will be sent."
                              : "Payment status is being verified. No new payment request will be sent."}
              </Text>
            </View>
          ) : redemptionCheckoutStage === "ready" ? (
            <Text style={styles.muted}>
              {redemptionCheckout.latestPaymentAttempt?.providerStatus ===
              "FAILED"
                ? `The previous card payment was declined. ${redemptionCheckout.latestPaymentAttempt.failureMessage ?? ""} You can try again when ready.`
                : redemptionCheckout.latestPaymentAttempt?.providerStatus ===
                    "CANCELLED"
                  ? "The previous card payment was cancelled. You can try again when ready."
                  : needsMissingAttemptVerification(redemptionCheckout)
                    ? "Please check the terminal and confirm no earlier payment was taken before proceeding."
                    : "Ready to send the card payment request."}
            </Text>
          ) : null}

          {redemptionCheckoutStage === "waiting" ? (
            <View style={styles.rowWrap}>
              <Pressable
                testID="counter-redemption-next-customer"
                disabled={busy}
                onPress={continueWithNextCustomer}
                style={[styles.secondaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.secondaryBtnText}>
                  Continue with Next Customer
                </Text>
              </Pressable>
              {isActiveTerminalAttempt(redemptionCheckout) &&
              redemptionCheckout.cashPaymentStatus !== "PENDING" ? (
                <>
                  <Pressable
                    testID="counter-redemption-cash-fallback"
                    disabled={busy}
                    onPress={() => {
                      setCashFallbackAction("CASH");
                      setCashFallbackCheckedTerminal(false);
                      setCashFallbackRequestResult(null);
                      setCashFallbackVisible(true);
                    }}
                    style={[styles.primaryBtn, busy && styles.btnDisabled]}
                  >
                    <Text style={styles.primaryBtnText}>Cash &amp; Redeem</Text>
                  </Pressable>
                  <Pressable
                    testID="counter-redemption-cancel-timeout"
                    disabled={busy}
                    onPress={() => {
                      setCashFallbackAction("CANCEL");
                      setCashFallbackCheckedTerminal(false);
                      setCashFallbackRequestResult(null);
                      setCashFallbackVisible(true);
                    }}
                    style={[styles.secondaryBtn, busy && styles.btnDisabled]}
                  >
                    <Text style={styles.secondaryBtnText}>
                      Cancel Transaction
                    </Text>
                  </Pressable>
                </>
              ) : null}
            </View>
          ) : null}

          {redemptionCheckoutStage === "ready" &&
          redemptionCheckout.providerCode === "TEST" &&
          mayStartPayment(redemptionCheckout) ? (
            <Pressable
              testID="counter-redemption-test-payment"
              disabled={busy}
              onPress={() => void completeTestRedemptionPayment()}
              style={[styles.primaryBtn, busy && styles.btnDisabled]}
            >
              <Text style={styles.primaryBtnText}>
                {busy ? "Completing..." : "Complete TEST Payment"}
              </Text>
            </Pressable>
          ) : null}

          {redemptionCheckoutStage === "ready" &&
          redemptionCheckout.providerCode === "POYNT" &&
          mayStartPayment(redemptionCheckout) &&
          !paymentOutcomeUnresolved &&
          (!redemptionCheckout.pricingReconciliationRequired ||
            redemptionCheckout.pricingAcknowledged) ? (
            <Pressable
              testID="counter-redemption-start-payment"
              disabled={busy}
              onPress={() => void startReviewedRedemptionPayment()}
              style={[styles.primaryBtn, busy && styles.btnDisabled]}
            >
              <Text style={styles.primaryBtnText}>
                {retryCardAvailable
                  ? "Retry Payment"
                  : "Confirm & Send Payment"}
              </Text>
            </Pressable>
          ) : null}

          {ENABLE_DEV_POYNT_SIMULATOR &&
          redemptionCheckoutStage === "ready" &&
          redemptionCheckout.providerCode === "POYNT" &&
          mayStartPayment(redemptionCheckout) &&
          !paymentOutcomeUnresolved &&
          (!redemptionCheckout.pricingReconciliationRequired ||
            redemptionCheckout.pricingAcknowledged) ? (
            <View style={styles.customerSavedBox}>
              <Text style={styles.identified}>
                DEV — Simulated Poynt Terminal
              </Text>

              <Text style={styles.muted}>
                No real terminal charge will be made. Each outcome is delayed by
                approximately 5 seconds.
              </Text>

              <View style={styles.rowWrap}>
                {(
                  [
                    ["SUCCESS", "Redeem Success"],
                    ["DECLINE", "Redeem Decline"],
                    ["CANCEL", "Redeem Cancel"],
                  ] as const
                ).map(([outcome, label]) => (
                  <Pressable
                    key={outcome}
                    testID={`counter-dev-poynt-${outcome.toLowerCase()}`}
                    disabled={busy}
                    onPress={() =>
                      void simulateReviewedRedemptionPayment(outcome)
                    }
                    style={[styles.secondaryBtn, busy && styles.btnDisabled]}
                  >
                    <Text style={styles.secondaryBtnText}>{label}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}

          {ENABLE_DEV_POYNT_SIMULATOR && simulatingPoyntOutcome !== null ? (
            <View
              testID="counter-dev-poynt-processing"
              style={styles.customerSavedBox}
            >
              <View style={styles.rowWrap}>
                <ActivityIndicator size="large" color={COLORS.accent} />
                <Text style={styles.identified}>
                  Processing simulated Poynt payment...
                </Text>
              </View>

              <Text style={styles.muted}>
                Terminal response pending. Simulating{" "}
                {simulatingPoyntOutcome.toLowerCase()}.
              </Text>
            </View>
          ) : null}

          {redemptionCheckoutStage === "ready" &&
          (redemptionCheckout.totalMinor ?? 0) > 0 &&
          mayStartPayment(redemptionCheckout) &&
          !paymentOutcomeUnresolved &&
          (!redemptionCheckout.pricingReconciliationRequired ||
            redemptionCheckout.pricingAcknowledged) ? (
            <Pressable
              testID="counter-redemption-cash-payment"
              disabled={busy}
              onPress={() => setCashConfirmationVisible(true)}
              style={[styles.secondaryBtn, busy && styles.btnDisabled]}
            >
              <Text style={styles.secondaryBtnText}>Cash &amp; Redeem</Text>
            </Pressable>
          ) : null}

          {redemptionCheckoutStage === "ready" && terminalRecoveryAvailable ? (
            <View style={styles.rowWrap}>
              <Pressable
                testID="counter-redemption-close-unpaid"
                disabled={busy}
                onPress={() => setCloseUnpaidConfirmationVisible(true)}
                style={[styles.smallDestructiveBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.smallDestructiveBtnText}>Close Unpaid</Text>
              </Pressable>
              <Pressable
                testID="counter-redemption-back-to-counter"
                disabled={busy}
                onPress={continueWithNextCustomer}
                style={[styles.smallNavigationBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.secondaryBtnText}>Back to Counter</Text>
              </Pressable>
            </View>
          ) : null}

          {redemptionCheckoutStage === "ready" &&
          mayStartPayment(redemptionCheckout) ? (
            <Pressable
              testID="counter-redemption-set-aside"
              disabled={busy}
              onPress={setAsideReadyRedemptionCheckout}
              style={[styles.secondaryBtn, busy && styles.btnDisabled]}
            >
              <Text style={styles.secondaryBtnText}>Cancel</Text>
            </Pressable>
          ) : null}

          {redemptionCheckoutStage === "waiting" &&
          redemptionCheckout.cashPaymentStatus === "PENDING" ? (
            <View style={styles.rowWrap}>
              <Pressable
                testID="counter-redemption-resume-cash-confirmation"
                disabled={busy}
                onPress={() => setCashConfirmationVisible(true)}
                style={[styles.primaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.primaryBtnText}>Confirm Cash Received</Text>
              </Pressable>
              <Pressable
                disabled={busy}
                onPress={() => void checkRedemptionPaymentStatus()}
                style={[styles.secondaryBtn, busy && styles.btnDisabled]}
              >
                <Text style={styles.secondaryBtnText}>
                  Check Payment Status
                </Text>
              </Pressable>
            </View>
          ) : null}

          {redemptionCheckoutStage === "waiting" &&
          redemptionPaymentTimedOut ? (
            <Pressable
              testID="counter-redemption-check-payment-status"
              disabled={busy}
              onPress={() => void checkRedemptionPaymentStatus(true)}
              style={[styles.primaryBtn, busy && styles.btnDisabled]}
            >
              <Text style={styles.primaryBtnText}>
                {busy ? "Checking..." : "Check & Resume Payment"}
              </Text>
            </Pressable>
          ) : null}

          {redemptionCheckoutStage === "waiting" &&
          redemptionCheckout.cashPaymentStatus !== "PENDING" &&
          !redemptionPaymentTimedOut ? (
            <Pressable
              testID="counter-redemption-check-payment-status"
              disabled={busy}
              onPress={() => void checkRedemptionPaymentStatus()}
              style={[styles.secondaryBtn, busy && styles.btnDisabled]}
            >
              <Text style={styles.secondaryBtnText}>Check Payment Status</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {error ? (
        <Text testID="counter-error" style={styles.errorText}>
          {error}
        </Text>
      ) : null}

      {/* Result */}
      {result ? (
        <View
          testID="counter-result"
          style={[
            styles.card,
            {
              backgroundColor: RESULT_STYLE[result.kind].bg,
            },
          ]}
        >
          <Text
            style={[
              styles.resultKind,
              {
                color: RESULT_STYLE[result.kind].fg,
              },
            ]}
          >
            {result.kind}
          </Text>

          <Text style={styles.resultMsg}>{result.message}</Text>

          {"outcomes" in result ? (
            <>
              {result.customer ? (
                <Text style={styles.tiny}>
                  {result.customer.fullName}

                  {result.subscription ? ` · ${result.subscription.id}` : ""}
                </Text>
              ) : null}

              {result.outcomes.map((outcome) => (
                <Text key={outcome.benefitId} style={styles.outcome}>
                  • {outcome.title} — {outcome.status}
                </Text>
              ))}
            </>
          ) : (
            <>
              {result.offer ? (
                <Text style={styles.tiny}>
                  {result.offer.offerName}
                  {result.userId ? ` · ${result.userId}` : ""}
                </Text>
              ) : null}

              {result.redemption ? (
                <Text style={styles.tiny}>
                  Redemption: {result.redemption.redemptionNumber}
                </Text>
              ) : null}
            </>
          )}
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: COLORS.background,
  },

  content: {
    padding: SPACING.md,
    gap: SPACING.sm,
    maxWidth: 760,
    width: "100%",
    alignSelf: "center",
  },

  h1: {
    fontSize: 24,
    fontWeight: "700",
    color: COLORS.text,
  },

  muted: {
    fontSize: 13,
    color: COLORS.textMuted,
  },

  tiny: {
    fontSize: 12,
    color: COLORS.textMuted,
  },

  label: {
    fontSize: 12,
    fontWeight: "700",
    color: COLORS.textMuted,
    marginTop: SPACING.xs,
  },

  card: {
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    padding: SPACING.sm,
    gap: 8,
  },

  cardTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: COLORS.text,
  },

  ctxRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },

  ctxLabel: {
    fontSize: 13,
    color: COLORS.textMuted,
  },

  ctxValue: {
    fontSize: 14,
    fontWeight: "600",
    color: COLORS.text,
  },

  orderReviewWrap: {
    overflow: "hidden",
    borderColor: COLORS.border,
    borderWidth: 1,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.surface,
  },
  orderReviewHeader: {
    padding: 16,
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
    backgroundColor: "#F5F8FB",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.border,
  },
  orderReviewHeaderText: { flex: 1 },
  orderReviewEyebrow: {
    fontSize: 10,
    fontWeight: "700",
    color: "#64748B",
    letterSpacing: 1,
  },
  orderReviewTitle: {
    fontSize: 19,
    fontWeight: "700",
    color: "#0F172A",
    marginTop: 5,
  },
  orderReviewReference: { fontSize: 12, color: "#475569", marginTop: 5 },
  orderReviewStatusChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 20,
    backgroundColor: "#E7EDF4",
  },
  orderReviewStatusText: { fontSize: 11, color: "#334155", fontWeight: "700" },
  orderReviewMeta: {
    padding: 16,
    flexDirection: "row",
    flexWrap: "wrap",
    rowGap: 14,
    columnGap: 10,
  },
  orderReviewMetaCell: { width: "47%", minWidth: 135, flexGrow: 1 },
  orderReviewMetaLabel: {
    fontSize: 10,
    color: "#64748B",
    fontWeight: "700",
    letterSpacing: 0.7,
  },
  orderReviewMetaValue: {
    fontSize: 13,
    color: COLORS.text,
    fontWeight: "600",
    marginTop: 5,
  },
  orderReviewItems: { marginHorizontal: 16, marginTop: 3 },
  orderReviewSectionTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: COLORS.text,
    marginBottom: 11,
  },
  orderReviewTableHeader: {
    flexDirection: "row",
    backgroundColor: "#F5F8FB",
    paddingVertical: 9,
    paddingHorizontal: 7,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.border,
  },
  orderReviewTableCaption: {
    color: "#64748B",
    fontSize: 10,
    fontWeight: "700",
    textAlign: "right",
  },
  orderReviewItemBlock: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.border,
  },
  orderReviewItemRow: {
    flexDirection: "row",
    paddingVertical: 12,
    paddingHorizontal: 7,
    alignItems: "flex-start",
  },
  orderReviewItemCol: { flex: 1.45, textAlign: "left" },
  orderReviewQtyCol: { width: 35, textAlign: "center" },
  orderReviewMoneyCol: { flex: 1, textAlign: "right" },
  orderReviewItemName: { fontSize: 13, fontWeight: "600", color: COLORS.text },
  orderReviewCell: { fontSize: 12, color: "#475569" },
  orderReviewItemAmount: {
    fontSize: 12,
    fontWeight: "700",
    color: COLORS.text,
  },
  orderReviewLineDiscount: {
    fontSize: 11,
    color: "#15803D",
    marginLeft: 7,
    marginBottom: 9,
  },
  orderReviewTotals: {
    paddingHorizontal: 16,
    paddingTop: 15,
    paddingBottom: 16,
    gap: 9,
  },
  orderReviewTotalRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  orderReviewTotalLabel: { fontSize: 13, color: "#64748B" },
  orderReviewTotalValue: {
    fontSize: 13,
    fontWeight: "600",
    color: COLORS.text,
  },
  orderReviewDiscountValue: {
    fontSize: 13,
    fontWeight: "600",
    color: "#15803D",
  },
  orderReviewGrandTotal: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 8,
    paddingTop: 13,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
  },
  orderReviewGrandTotalLabel: {
    fontSize: 15,
    color: COLORS.text,
    fontWeight: "700",
  },
  orderReviewGrandTotalAmount: {
    fontSize: 20,
    color: "#0F172A",
    fontWeight: "800",
  },
  orderReviewOutstanding: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    borderRadius: 8,
    backgroundColor: "#FFF7ED",
    padding: 12,
    marginTop: 8,
  },
  orderReviewOutstandingLabel: {
    color: "#9A3412",
    fontSize: 11,
    fontWeight: "700",
  },
  orderReviewOutstandingAmount: {
    color: "#9A3412",
    fontSize: 19,
    fontWeight: "800",
  },
  orderReviewSuccess: {
    backgroundColor: "#ECFDF5",
    borderTopWidth: 1,
    borderTopColor: "#D1FAE5",
    padding: 14,
    gap: 5,
  },
  orderReviewSuccessTitle: {
    color: "#065F46",
    fontSize: 13,
    fontWeight: "700",
  },
  orderReviewSuccessDetail: { color: "#047857", fontSize: 12, lineHeight: 18 },
  orderReviewWarning: { padding: 12, backgroundColor: "#FFF7ED" },
  orderReviewWarningText: { fontSize: 12, color: "#9A3412" },

  contextSelector: {
    maxWidth: 360,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    paddingHorizontal: 10,
    paddingVertical: 7,
    backgroundColor: COLORS.background,
  },

  contextSelectorText: {
    fontSize: 14,
    fontWeight: "600",
    color: COLORS.text,
  },

  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.35)",
    alignItems: "center",
    justifyContent: "center",
    padding: SPACING.md,
  },

  // Pick-up checkout: one receipt surface with equal-weight payment choices.
  pickupCheckoutPanel: {
    padding: 8,
    gap: 8,
    backgroundColor: COLORS.background,
    borderRadius: RADIUS.md,
  },
  receiptPanel: {
    padding: 10,
    gap: 8,
    backgroundColor: COLORS.surface,
    borderRadius: RADIUS.md,
  },
  receiptCustomer: {
    fontSize: 14,
    fontWeight: "700",
    color: COLORS.text,
  },
  receiptBreakdown: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  receiptSavings: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 5,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.border,
  },
  receiptSavingsText: {
    fontSize: 12,
    color: "#15803D",
    fontWeight: "700",
  },
  receiptSavingsAmount: {
    fontSize: 13,
    color: "#15803D",
    fontWeight: "700",
  },
  receiptAmountRow: {
    padding: 12,
    borderRadius: RADIUS.sm,
    backgroundColor: COLORS.accentSoft,
    gap: 3,
  },
  receiptAmountLabel: {
    fontSize: 11,
    color: COLORS.textMuted,
    fontWeight: "700",
  },
  receiptAmount: {
    fontSize: 23,
    fontWeight: "800",
    color: COLORS.text,
  },
  paymentSectionTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: COLORS.text,
    marginTop: 4,
  },
  pickupPaymentChoices: {
    flexDirection: "row",
    gap: 8,
  },
  pickupPaymentChoice: {
    flex: 1,
    minWidth: 0,
    minHeight: 76,
    borderWidth: 1,
    borderColor: COLORS.accent,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.surface,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 5,
    paddingVertical: 10,
    gap: 3,
  },
  pickupPaymentChoiceTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: COLORS.accent,
  },
  pickupPaymentChoiceHint: {
    fontSize: 11,
    color: COLORS.textMuted,
    textAlign: "center",
  },
  pickupUtilityRow: {
    flexDirection: "row",
    gap: 8,
  },
  pickupUtilityButton: {
    flex: 1,
    minHeight: 44,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    paddingHorizontal: 6,
    justifyContent: "center",
    alignItems: "center",
  },
  pickupSimulatorPanel: {
    paddingHorizontal: 8,
    backgroundColor: COLORS.background,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.border,
  },
  compactReview: {
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    padding: 10,
    gap: 8,
    overflow: "hidden",
  },
  compactHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 8,
  },
  compactEyebrow: {
    fontSize: 10,
    fontWeight: "700",
    color: COLORS.textMuted,
  },
  compactReference: {
    fontSize: 14,
    fontWeight: "700",
    color: COLORS.text,
    marginTop: 2,
  },
  compactMeta: {
    fontSize: 12,
    color: COLORS.textMuted,
    flexShrink: 1,
  },
  compactStatus: {
    borderRadius: 12,
    backgroundColor: COLORS.accentSoft,
    paddingHorizontal: 8,
    paddingVertical: 5,
    maxWidth: "45%",
  },
  compactStatusText: {
    color: COLORS.text,
    fontSize: 11,
    fontWeight: "700",
    textAlign: "center",
  },
  compactItems: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.border,
  },
  compactItem: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 8,
    paddingVertical: 7,
  },
  compactItemName: {
    fontSize: 13,
    fontWeight: "600",
    color: COLORS.text,
  },
  compactItemAmount: {
    fontSize: 13,
    fontWeight: "700",
    color: COLORS.text,
    flexShrink: 1,
    textAlign: "right",
  },
  compactDiscount: {
    fontSize: 11,
    color: "#15803D",
    marginTop: 2,
  },
  compactBreakdown: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  compactAmountRow: {
    backgroundColor: COLORS.accentSoft,
    borderRadius: RADIUS.sm,
    padding: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  compactAmountLabel: {
    fontSize: 14,
    fontWeight: "700",
    color: COLORS.text,
    flexShrink: 1,
  },
  compactAmount: {
    fontSize: 21,
    fontWeight: "800",
    color: COLORS.text,
    flexShrink: 1,
    textAlign: "right",
  },
  compactDetailsButton: {
    minHeight: 44,
    justifyContent: "center",
    alignSelf: "flex-start",
  },
  compactDetailsText: {
    color: COLORS.accent,
    fontSize: 12,
    fontWeight: "700",
  },
  alreadyVerifiedNotice: {
    backgroundColor: COLORS.accentSoft,
    borderColor: COLORS.border,
    borderWidth: 1,
    borderRadius: RADIUS.sm,
    padding: 10,
    marginBottom: 6,
  },
  alreadyVerifiedNoticeText: {
    fontSize: 12,
    color: COLORS.text,
    lineHeight: 18,
  },
  compactDetails: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.border,
    paddingTop: 8,
    gap: 4,
  },
  modalCard: {
    width: "100%",
    maxWidth: 520,
    maxHeight: "80%",
    backgroundColor: COLORS.surface,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SPACING.md,
    gap: 8,
  },

  staffOption: {
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    padding: 12,
    backgroundColor: COLORS.background,
  },

  input: {
    backgroundColor: COLORS.background,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    color: COLORS.text,
  },

  inputMultiline: {
    minHeight: 70,
    textAlignVertical: "top",
  },

  cameraFrame: {
    height: 280,
    overflow: "hidden",
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: "#111827",
    position: "relative",
  },

  camera: {
    flex: 1,
  },

  cameraCancel: {
    position: "absolute",
    left: SPACING.sm,
    right: SPACING.sm,
    bottom: SPACING.sm,
    paddingVertical: 10,
    alignItems: "center",
    borderRadius: RADIUS.sm,
    backgroundColor: COLORS.background,
  },

  redemptionSection: {
    gap: SPACING.xs,
    marginTop: SPACING.xs,
  },

  redemptionItem: {
    flexDirection: "row",
    gap: SPACING.sm,
    alignItems: "flex-start",
    padding: SPACING.sm,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    backgroundColor: COLORS.background,
  },

  redemptionItemContent: {
    flex: 1,
    gap: 2,
  },

  redemptionIndicator: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },

  redemptionEligible: {
    backgroundColor: "#DCFCE7",
  },

  redemptionIneligible: {
    backgroundColor: "#FEE2E2",
  },

  redemptionIndicatorText: {
    fontWeight: "800",
    color: COLORS.text,
  },

  redemptionRejection: {
    color: "#B91C1C",
    fontSize: 13,
    fontWeight: "600",
  },

  nameRow: {
    flexDirection: "row",
    gap: 8,
  },

  nameField: {
    flex: 1,
  },

  phoneRow: {
    flexDirection: "row",
    gap: 8,
    alignItems: "stretch",
  },

  searchRow: {
    flexDirection: "row",
    gap: 8,
    alignItems: "center",
  },

  customerRow: {
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    padding: 12,
    backgroundColor: COLORS.background,
  },

  saleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    padding: 12,
    backgroundColor: COLORS.background,
  },

  rowWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },

  chip: {
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: COLORS.background,
  },

  chipOn: {
    borderColor: COLORS.accent,
    backgroundColor: COLORS.accentSoft,
  },

  chipText: {
    fontSize: 13,
    color: COLORS.textMuted,
    fontWeight: "600",
  },

  chipTextOn: {
    color: COLORS.accent,
  },

  modeRow: {
    flexDirection: "row",
    gap: 8,
  },

  modeBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: "center",
    backgroundColor: COLORS.surface,
  },

  modeBtnOn: {
    borderColor: COLORS.accent,
    backgroundColor: COLORS.accentSoft,
  },

  modeText: {
    fontSize: 14,
    fontWeight: "600",
    color: COLORS.textMuted,
  },

  modeTextOn: {
    color: COLORS.accent,
  },

  primaryBtn: {
    backgroundColor: COLORS.accent,
    borderRadius: RADIUS.sm,
    paddingVertical: 12,
    alignItems: "center",
    marginTop: 4,
  },

  primaryBtnInline: {
    backgroundColor: COLORS.accent,
    borderRadius: RADIUS.sm,
    paddingVertical: 10,
    paddingHorizontal: 16,
    alignItems: "center",
    justifyContent: "center",
  },

  secondaryBtn: {
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    paddingVertical: 11,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 4,
  },

  smallNavigationBtn: {
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: "center",
    justifyContent: "center",
  },

  smallDestructiveBtn: {
    borderWidth: 1,
    borderColor: "#FCA5A5",
    borderRadius: RADIUS.sm,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#FEF2F2",
  },

  smallDestructiveBtnText: {
    color: "#B91C1C",
    fontSize: 13,
    fontWeight: "700",
  },

  secondaryBtnText: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: "600",
  },

  otpSection: {
    gap: 8,
  },

  customerSavedBox: {
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    padding: 12,
    backgroundColor: COLORS.background,
    gap: 4,
  },

  paymentDetailsToggle: {
    alignSelf: "flex-start",
    paddingVertical: 4,
  },

  paymentDetailsContent: {
    gap: 4,
    paddingTop: 4,
  },

  primaryBtnText: {
    color: COLORS.background,
    fontSize: 15,
    fontWeight: "700",
  },

  btnDisabled: {
    opacity: 0.45,
  },

  identified: {
    fontSize: 15,
    fontWeight: "700",
    color: COLORS.text,
    marginTop: SPACING.xs,
  },

  benefitRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 8,
  },

  check: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: COLORS.border,
    alignItems: "center",
    justifyContent: "center",
  },

  checkOn: {
    borderColor: COLORS.accent,
    backgroundColor: COLORS.accent,
  },

  checkMark: {
    color: COLORS.background,
    fontSize: 14,
    fontWeight: "700",
  },

  benefitTitle: {
    fontSize: 15,
    fontWeight: "600",
    color: COLORS.text,
  },

  sectionTitle: {
    marginTop: SPACING.xs,
    fontSize: 14,
    fontWeight: "700",
    color: COLORS.text,
  },

  offerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: SPACING.sm,
    borderWidth: 1,
    borderColor: COLORS.accent,
    backgroundColor: "#ECFDF5",
    borderRadius: RADIUS.md,
    padding: SPACING.sm,
  },

  offerBadge: {
    marginTop: 2,
    color: COLORS.accent,
    fontSize: 12,
    fontWeight: "700",
  },

  usedTag: {
    fontSize: 11,
    fontWeight: "700",
    color: COLORS.textMuted,
  },

  redeemBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: SPACING.xs,
  },

  errorText: {
    color: "#B91C1C",
    fontSize: 13,
    fontWeight: "600",
  },

  resultKind: {
    fontSize: 13,
    fontWeight: "800",
    letterSpacing: 0.5,
  },

  resultMsg: {
    fontSize: 15,
    fontWeight: "600",
    color: COLORS.text,
  },

  outcome: {
    fontSize: 13,
    color: COLORS.text,
  },
});
