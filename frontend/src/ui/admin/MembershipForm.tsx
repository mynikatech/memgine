import {
  formatSavingsAmount,
  formatSavingsMoney,
  readSavingsOverride,
} from "@/src/core/domain/savings-display";
import { useEffect, useMemo, useState } from "react";
import { Alert, Pressable, StyleSheet, View } from "react-native";
import { DateInput } from "../DateInput";
import type {
  Benefit,
  MembershipProduct,
  ReferenceDataItem,
  Status,
  SubscriptionPlan,
} from "@/src/core";
import { CorporateMembershipCodeSection } from "./CorporateMembershipCodeSection";
import { useTheme } from "@/src/providers";

import { Input } from "../Input";
import { ReferenceSelect } from "../ReferenceSelect";
import { Text } from "../Text";
import { TextArea } from "../TextArea";

type MembershipFormProps = {
  product: MembershipProduct;
  isNewProduct?: boolean;
  readOnly?: boolean;
  benefits: Benefit[];
  productCategories: ReferenceDataItem[];
  productTypes: ReferenceDataItem[];
  productStatuses: Status[];
  subscriptionPlanStatuses: Status[];
  currencies: ReferenceDataItem[];
  preferredCurrencyCode: string;
  onSave: (product: MembershipProduct) => Promise<void>;
  onCancel: () => void;
};

type PlanDraft = SubscriptionPlan;

// Temporarily disable adding additional plans until customer plan selection is released.
const ALLOW_ADDITIONAL_SUBSCRIPTION_PLANS: boolean = false;

function isActiveStatus(status: Status | undefined): boolean {
  return (
    status?.statusCode?.trim().toUpperCase() === "ACTIVE" ||
    status?.statusName?.trim().toLowerCase() === "active"
  );
}

function isInactiveStatus(status: Status | undefined): boolean {
  return (
    status?.statusCode?.trim().toUpperCase() === "INACTIVE" ||
    status?.statusName?.trim().toLowerCase() === "inactive"
  );
}

export function MembershipForm({
  product,
  isNewProduct = false,
  readOnly = false,
  benefits,
  productCategories,
  productTypes,
  productStatuses,
  subscriptionPlanStatuses,
  currencies,
  preferredCurrencyCode,
  onSave,
  onCancel,
}: MembershipFormProps) {
  const theme = useTheme();

  const [draft, setDraft] = useState<MembershipProduct>(product);
  const [saving, setSaving] = useState(false);
  const [validationAttempted, setValidationAttempted] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [priceInputs, setPriceInputs] = useState<Record<string, string>>({});
  const [savingsInputs, setSavingsInputs] = useState<Record<string, string>>(
    {},
  );

  useEffect(() => {
    setDraft(product);
    setValidationAttempted(false);
    setSaveError(null);
    setSavingsInputs({});
    setPriceInputs(
      Object.fromEntries(
        product.plans.map((plan) => [
          plan.id,
          (plan.price.amountMinor / 100).toFixed(2),
        ]),
      ),
    );
  }, [product]);

  const existingPlanIds = useMemo(
    () => new Set(product.plans.map((plan) => plan.id)),
    [product.plans],
  );

  const update = <K extends keyof MembershipProduct>(
    field: K,
    value: MembershipProduct[K],
  ) => {
    setDraft((current) => ({ ...current, [field]: value }));
  };

  const inactivePlanStatus = subscriptionPlanStatuses.find(isInactiveStatus);
  const membershipInactive = isInactiveStatus(
    productStatuses.find((status) => status.id === draft.productStatusId),
  );

  const updateProductStatus = (statusId: string) => {
    const inactive = isInactiveStatus(productStatuses.find((status) => status.id === statusId));
    setDraft((current) => ({
      ...current,
      productStatusId: statusId,
      plans: inactive && inactivePlanStatus
        ? current.plans.map((plan) => plan.isDeleted ? plan : {
            ...plan, subscriptionPlanStatusId: inactivePlanStatus.id,
          })
        : current.plans,
    }));
  };

  const activeBenefits = useMemo(
    () => benefits.filter((item) => !item.isDeleted),
    [benefits],
  );

  const toggleBenefit = (benefitId: string) => {
    setDraft((current) => ({
      ...current,
      benefitIds: current.benefitIds.includes(benefitId)
        ? current.benefitIds.filter((id) => id !== benefitId)
        : [...current.benefitIds, benefitId],
    }));
  };

  const generateSubscriptionPlanCode = (
    membershipProductCode: string,
    existingPlans: PlanDraft[],
  ): string => {
    const prefix = `${membershipProductCode.trim().slice(0, 55)}-PLAN`;

    const usedCodes = new Set(
      existingPlans
        .map((plan) => plan.subscriptionPlanCode.trim().toUpperCase())
        .filter(Boolean),
    );

    let sequence = 1;
    let code: string;

    do {
      code = `${prefix}-${String(sequence).padStart(3, "0")}`;
      sequence += 1;
    } while (usedCodes.has(code.toUpperCase()));

    return code;
  };

  const createPlan = (): PlanDraft => {
    const now = new Date().toISOString();
    const defaultPlanStatus = membershipInactive
      ? inactivePlanStatus
      : subscriptionPlanStatuses.find(isActiveStatus);
    const defaultCurrency = currencies.find(
      (item) => item.code?.toUpperCase() === preferredCurrencyCode,
    );

    return {
      id: `membership-plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      membershipProductId: draft.id,
      subscriptionPlanCode: generateSubscriptionPlanCode(
        draft.membershipProductCode,
        draft.plans,
      ),
      subscriptionPlanName: "",
      description: "",
      subscriptionPeriod: 1,
      subscriptionPeriodUnit: "MONTH",
      price: {
        amountMinor: 0,
        currency: defaultCurrency?.code ?? "CAD",
      },
      currencyId: defaultCurrency?.id ?? "",
      subscriptionPlanStatusId: defaultPlanStatus?.id ?? "",
      effectiveDate: draft.effectiveDate,
      expiryDate: undefined,
      createdAt: now,
      createdBy: "user-system",
      updatedAt: now,
      updatedBy: "user-system",
      isDeleted: false,
      versionNo: 1,
    };
  };

  const addPlan = () => {
    if (!ALLOW_ADDITIONAL_SUBSCRIPTION_PLANS || readOnly || saving) return;
    setDraft((current) => ({
      ...current,
      plans: [...current.plans, createPlan()],
    }));
  };

  const updatePlan = <K extends keyof SubscriptionPlan>(
    planId: string,
    field: K,
    value: SubscriptionPlan[K],
  ) => {
    setDraft((current) => ({
      ...current,
      plans: current.plans.map((plan) =>
        plan.id === planId ? { ...plan, [field]: value } : plan,
      ),
    }));
  };

  const removePlan = (planId: string) => {
    if (draft.plans.length <= 1) {
      Alert.alert(
        "Subscription Plan Required",
        "A membership must have at least one subscription plan.",
      );
      return;
    }

    setDraft((current) => ({
      ...current,
      plans: current.plans.filter((plan) => plan.id !== planId),
    }));
  };

  const validate = (): Record<string, string> => {
    const errors: Record<string, string> = {};

    if (!draft.membershipProductCode.trim()) {
      errors.membershipProductCode = "Membership Product Code is required.";
    }
    if (!draft.membershipProductName.trim()) {
      errors.membershipProductName = "Membership Product Name is required.";
    }
    if (!draft.productCategoryId) {
      errors.productCategoryId = "Select a Product Category.";
    }
    if (!draft.productTypeId) {
      errors.productTypeId = "Select a Product Type.";
    }
    if (!draft.productStatusId) {
      errors.productStatusId = "Product Status is required.";
    }
    if (!draft.effectiveDate) {
      errors.effectiveDate = "Effective Date is required.";
    }
    if (draft.expiryDate && draft.expiryDate < draft.effectiveDate) {
      errors.expiryDate = "Expiry Date cannot be before Effective Date.";
    }
    if (draft.benefitIds.length === 0) {
      errors.benefitIds = "Select at least one benefit.";
    }

    const corporate =
      productTypes.find((item) => item.id === draft.productTypeId)?.code ===
      "CORPORATE";
    if (corporate && isNewProduct && !/^[0-9]{6}$/.test(draft.corporateAccessCode ?? "")) {
      errors.corporateAccessCode = "Generate a six-digit Corporate access code.";
    }

    const activePlans = draft.plans.filter((plan) => !plan.isDeleted);
    if (activePlans.length === 0) {
      errors.plans = "At least one subscription plan is required.";
    }

    for (const plan of activePlans) {
      const key = `plan.${plan.id}`;
      if (!plan.subscriptionPlanCode.trim()) {
        errors[`${key}.code`] = "Plan Code is required.";
      }
      if (!plan.subscriptionPlanName.trim()) {
        errors[`${key}.name`] = "Plan Name is required.";
      }
      if (!Number.isInteger(plan.subscriptionPeriod) || plan.subscriptionPeriod <= 0) {
        errors[`${key}.period`] = "Enter a whole number greater than zero.";
      }
      if (!plan.subscriptionPeriodUnit.trim()) {
        errors[`${key}.periodUnit`] = "Select a Period Unit.";
      }
      if (!plan.currencyId) {
        errors[`${key}.currency`] = "Select a Currency.";
      }
      if (!plan.subscriptionPlanStatusId) {
        errors[`${key}.status`] = "Plan Status is required.";
      } else if (membershipInactive && plan.subscriptionPlanStatusId !== inactivePlanStatus?.id) {
        errors[`${key}.status`] = "Subscription plans must be inactive while their membership is inactive.";
      }
      if (!plan.effectiveDate) {
        errors[`${key}.effectiveDate`] = "Effective Date is required.";
      }
      if (plan.expiryDate && plan.expiryDate < plan.effectiveDate) {
        errors[`${key}.expiryDate`] = "Expiry Date cannot be before Effective Date.";
      }
      if (parseOverride(plan) === undefined) {
        errors[`${key}.savings`] =
          "Enter a nonnegative savings override in the plan currency with the correct decimal precision.";
      }
      const priceText = priceInputs[plan.id] ?? (plan.price.amountMinor / 100).toFixed(2);
      const amount = Number(priceText);
      if (!priceText.trim()) {
        errors[`${key}.price`] = "Price is required.";
      } else if (!Number.isFinite(amount) || amount < 0) {
        errors[`${key}.price`] = "Price must be zero or greater.";
      }
    }
    return errors;
  };

  const overrideInput = (plan: PlanDraft) => {
    const saved =
      plan.potentialSavingsOverride !== undefined
        ? plan.potentialSavingsOverride
        : plan.potentialSavings?.overrideAmountMinor != null
          ? {
              ...plan.potentialSavings,
              amountMinor: plan.potentialSavings.overrideAmountMinor,
            }
          : null;
    return savingsInputs[plan.id] ?? formatSavingsAmount(saved) ?? "";
  };

  const parseOverride = (plan: PlanDraft) =>
    readSavingsOverride(overrideInput(plan), plan.price.currency, {
      calculated: plan.potentialSavings,
    });

  const handleSave = async () => {
    if (saving || readOnly) {
      return;
    }
    setValidationAttempted(true);
    setSaveError(null);
    if (Object.keys(validate()).length > 0) {
      return;
    }

    setSaving(true);

    try {
      const now = new Date().toISOString();

      const normalized: MembershipProduct = {
        ...draft,
        membershipProductCode: draft.membershipProductCode.trim(),
        membershipProductName: draft.membershipProductName.trim(),
        displayName: draft.displayName?.trim() || draft.membershipProductName.trim(),
        description: draft.description?.trim() || undefined,
        updatedAt: now,
        updatedBy: "user-system",
        benefitIds: Array.from(new Set(draft.benefitIds)),
        plans: draft.plans.map((plan) => {
          const priceText = priceInputs[plan.id] ?? (plan.price.amountMinor / 100).toFixed(2);
          const amountMinor = Math.round(Number(priceText) * 100);

          return {
            ...plan,
            membershipProductId: draft.id,
            potentialSavingsOverride: parseOverride(plan) ?? null,
            subscriptionPlanCode: plan.subscriptionPlanCode.trim(),
            subscriptionPlanName: plan.subscriptionPlanName.trim(),
            description: plan.description?.trim() || undefined,
            price: {
              ...plan.price,
              amountMinor,
            },
            updatedAt: now,
            updatedBy: "user-system",
          };
        }),
      };

      await onSave(normalized);
    } catch (error) {
      setSaveError(
        error instanceof Error
          ? error.message
          : "Unable to save membership draft.",
      );
    } finally {
      setSaving(false);
    }
  };

  const errors: Record<string, string> =
    validationAttempted && !readOnly ? validate() : {};
  const hasValidationErrors = Object.keys(errors).length > 0;

  const selectedBenefit = (benefitId: string) =>
    draft.benefitIds.includes(benefitId);

  return (
    <View style={styles.container}>
      <Text variant="title" color="text">
        Membership Product
      </Text>

      <Text variant="bodySmall" color="textMuted">
        Configure the membership product, benefits and subscription plans
        offered by this business.
      </Text>

      <View style={styles.section}>
        <Text variant="body" color="text">
          Product Information
        </Text>

        <Input
          label="Membership Product Code"
          required
          value={draft.membershipProductCode}
          error={errors.membershipProductCode}
          editable={false}
          onChangeText={() => undefined}
        />

        <Input
          label="Membership Product Name"
          required
          value={draft.membershipProductName}
          error={errors.membershipProductName}
          onChangeText={(value) => update("membershipProductName", value)}
          placeholder="e.g. Sunrise Gold Membership"
          editable={!readOnly}
        />

        <Input
          label="Display Name"
          value={draft.displayName ?? ""}
          onChangeText={(value) =>
            update("displayName", value)
          }
          placeholder={draft.membershipProductName.trim() || "Customer-facing name"}
          editable={!readOnly}
        />
        <Text variant="caption" color="textMuted">
          Customer-facing name. Defaults to Membership Product Name if left blank.
        </Text>

        <ReferenceSelect
          label="Product Category"
          required
          items={productCategories}
          value={draft.productCategoryId}
          error={errors.productCategoryId}
          onChange={(value) => update("productCategoryId", value)}
          disabled={readOnly}
        />

        <ReferenceSelect
          label="Product Type"
          required
          items={productTypes}
          value={draft.productTypeId}
          error={errors.productTypeId}
          onChange={(value) =>
            setDraft((current) => ({
              ...current,
              productTypeId: value,
              corporateAccessCode: undefined,
            }))
          }
          disabled={readOnly}
        />
        {productTypes.find((item) => item.id === draft.productTypeId)?.code ===
        "CORPORATE" ? (
          <CorporateMembershipCodeSection
            organizationId={draft.organizationId}
            productId={draft.id}
            isNewProduct={isNewProduct}
            readOnly={readOnly}
            pendingCode={draft.corporateAccessCode}
            onCodeChange={(code) => update("corporateAccessCode", code)}
          />
        ) : null}

        {errors.corporateAccessCode ? (
          <Text variant="caption" color="danger">{errors.corporateAccessCode}</Text>
        ) : null}

        <TextArea
          label="Description"
          value={draft.description ?? ""}
          onChangeText={(value) =>
            update("description", value.trim() ? value : undefined)
          }
          placeholder="Describe this membership..."
          editable={!readOnly}
        />

        <ReferenceSelect
          label="Product Status"
          required
          items={productStatuses}
          value={draft.productStatusId}
          error={errors.productStatusId}
          onChange={updateProductStatus}
          disabled={isNewProduct || readOnly}
        />
        {membershipInactive ? (
          <Text variant="caption" color="textMuted">
            All subscription plans are inactive while this membership is inactive.
            Reactivating the membership does not reactivate its plans automatically.
          </Text>
        ) : null}

        <DateInput
          label="Effective Date"
          required
          value={draft.effectiveDate}
          error={errors.effectiveDate}
          disabled={readOnly}
          onChange={(value) => update("effectiveDate", value ?? "")}
        />

        <DateInput
          label="Expiry Date"
          value={draft.expiryDate}
          error={errors.expiryDate}
          disabled={readOnly}
          minimumDate={draft.effectiveDate}
          onChange={(value) => update("expiryDate", value)}
        />
      </View>

      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <View style={styles.sectionHeaderText}>
            <Text variant="body" color="text">
              Benefits *
            </Text>
            <Text variant="bodySmall" color="textMuted">
              Select the active benefits included with this membership.
            </Text>
          </View>

          <Text variant="bodySmall" color="textMuted">
            {
              draft.benefitIds.filter((id) =>
                activeBenefits.some((benefit) => benefit.id === id),
              ).length
            }{" "}
            selected
          </Text>
        </View>

        {errors.benefitIds ? (
          <Text variant="caption" color="danger">{errors.benefitIds}</Text>
        ) : null}

        {activeBenefits.length === 0 ? (
          <View style={styles.emptyBox}>
            <Text variant="bodySmall" color="textMuted">
              No active benefits are configured for this business yet.
            </Text>
          </View>
        ) : (
          <View style={styles.benefitList}>
            {activeBenefits.map((benefit) => {
              const selected = selectedBenefit(benefit.id);

              return (
                <Pressable
                  key={benefit.id}
                  onPress={() => toggleBenefit(benefit.id)}
                  disabled={saving || readOnly}
                  style={[
                    styles.benefitItem,
                    {
                      borderColor: selected
                        ? theme.colors.primary
                        : theme.colors.border,
                      backgroundColor: selected
                        ? theme.colors.surface
                        : theme.colors.background,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.checkbox,
                      {
                        borderColor: selected
                          ? theme.colors.primary
                          : theme.colors.border,
                        backgroundColor: selected
                          ? theme.colors.primary
                          : "transparent",
                      },
                    ]}
                  >
                    {selected ? (
                      <Text variant="bodySmall" color="background">
                        ✓
                      </Text>
                    ) : null}
                  </View>

                  <View style={styles.benefitText}>
                    <Text variant="body" color="text">
                      {benefit.displayName ?? benefit.benefitName}
                    </Text>
                    <Text variant="bodySmall" color="textMuted">
                      {benefit.description ?? benefit.benefitCode}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        )}
      </View>

      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <View style={styles.sectionHeaderText}>
            <Text variant="body" color="text">
              Subscription Plans *
            </Text>
            <Text variant="bodySmall" color="textMuted">
              At least one subscription plan is required.
            </Text>
          </View>

          {!readOnly && ALLOW_ADDITIONAL_SUBSCRIPTION_PLANS ? (
            <Pressable
              onPress={addPlan}
              disabled={saving}
              style={({ pressed }) => [
                styles.addPlanButton,
                { opacity: pressed || saving ? 0.7 : 1 },
              ]}
            >
              <Text variant="body" color="background">
                + Add Plan
              </Text>
            </Pressable>
          ) : null}
        </View>

        {errors.plans ? (
          <Text variant="caption" color="danger">{errors.plans}</Text>
        ) : null}

        {draft.plans.map((plan, index) => (
          <View
            key={plan.id}
            style={[
              styles.planCard,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.background,
              },
            ]}
          >
            <View style={styles.planHeader}>
              <View style={styles.planHeaderText}>
                <Text variant="body" color="text">
                  Plan {index + 1}
                </Text>
                <Text variant="bodySmall" color="textMuted">
                  {plan.subscriptionPlanName || "New subscription plan"}
                </Text>
              </View>

              {!readOnly && draft.plans.length > 1 ? (
                <Pressable
                  onPress={() => removePlan(plan.id)}
                  disabled={saving}
                >
                  <Text variant="bodySmall" color="danger">
                    Remove
                  </Text>
                </Pressable>
              ) : null}
            </View>

            <Input
              label="Subscription Plan Code"
              required
              value={plan.subscriptionPlanCode}
              error={errors[`plan.${plan.id}.code`]}
              editable={false}
              onChangeText={() => undefined}
            />

            <Input
              label="Subscription Plan Name"
              required
              value={plan.subscriptionPlanName}
              error={errors[`plan.${plan.id}.name`]}
              onChangeText={(value) =>
                updatePlan(plan.id, "subscriptionPlanName", value)
              }
              placeholder="e.g. Monthly"
              editable={!readOnly}
            />

            <TextArea
              label="Description"
              value={plan.description ?? ""}
              onChangeText={(value) =>
                updatePlan(
                  plan.id,
                  "description",
                  value.trim() ? value : undefined,
                )
              }
              placeholder="Describe this plan..."
              editable={!readOnly}
            />

            <View style={styles.row}>
              <View style={styles.half}>
                <Input
                  label="Subscription Period"
                  required
                  value={String(plan.subscriptionPeriod)}
                  error={errors[`plan.${plan.id}.period`]}
                  onChangeText={(value) => {
                    const parsed = Number(value.replace(/[^0-9]/g, ""));
                    updatePlan(
                      plan.id,
                      "subscriptionPeriod",
                      Number.isFinite(parsed) ? parsed : 0,
                    );
                  }}
                  keyboardType="numeric"
                  editable={!readOnly}
                />
              </View>

              <View style={styles.half}>
                <ReferenceSelect
                  label="Period Unit"
                  required
                  items={[
                    { id: "DAY", name: "Day" },
                    { id: "MONTH", name: "Month" },
                    { id: "YEAR", name: "Year" },
                  ]}
                  value={plan.subscriptionPeriodUnit}
                  error={errors[`plan.${plan.id}.periodUnit`]}
                  onChange={(value) =>
                    updatePlan(plan.id, "subscriptionPeriodUnit", value)
                  }
                  disabled={readOnly}
                />
              </View>
            </View>

            <View style={styles.row}>
              <View style={styles.half}>
                <Input
                  label="Price"
                  error={errors[`plan.${plan.id}.price`]}
                  required
                  value={
                    priceInputs[plan.id] ??
                    (plan.price.amountMinor / 100).toFixed(2)
                  }
                  onChangeText={(value) => {
                    const cleaned = value.replace(/[^0-9.]/g, "");
                    const parts = cleaned.split(".");
                    const normalized =
                      parts.length > 2
                        ? `${parts[0]}.${parts.slice(1).join("")}`
                        : cleaned;
                    const finalValue = normalized.includes(".")
                      ? `${normalized.split(".")[0]}.${normalized
                          .split(".")[1]
                          .slice(0, 2)}`
                      : normalized;

                    setPriceInputs((current) => ({
                      ...current,
                      [plan.id]: finalValue,
                    }));
                  }}
                  keyboardType="decimal-pad"
                  editable={!readOnly}
                />
              </View>

              <View style={styles.half}>
                <ReferenceSelect
                  label="Currency"
                  required
                  items={currencies}
                  value={plan.currencyId}
                  error={errors[`plan.${plan.id}.currency`]}
                  onChange={(value) => {
                    const currency = currencies.find(
                      (item) => item.id === value,
                    );

                    if (currency && currency.code !== plan.price.currency) {
                      setSavingsInputs((current) => ({
                        ...current,
                        [plan.id]: "",
                      }));
                    }
                    updatePlan(plan.id, "currencyId", value);
                    updatePlan(plan.id, "price", {
                      ...plan.price,
                      currency: currency?.code ?? plan.price.currency,
                    });
                  }}
                  disabled={readOnly}
                />
              </View>
            </View>

            <Input
              label={`Potential savings override (${plan.price.currency})`}
              placeholder="Optional"
              value={overrideInput(plan)}
              error={errors[`plan.${plan.id}.savings`]}
              onChangeText={(value) =>
                setSavingsInputs((current) => ({
                  ...current,
                  [plan.id]: value,
                }))
              }
              keyboardType="decimal-pad"
              editable={!readOnly}
            />
            {plan.potentialSavings && (
              <Text variant="caption" color="textSecondary">
                Calculated:{" "}
                {formatSavingsMoney({
                  ...plan.potentialSavings,
                  amountMinor:
                    plan.potentialSavings.calculatedAmountMinor ??
                    (plan.potentialSavings.source === "OVERRIDE"
                      ? Number.NaN
                      : plan.potentialSavings.amountMinor),
                }) ?? "Unavailable"}
                {!plan.potentialSavings.complete
                  ? " · Calculation incomplete"
                  : ""}
              </Text>
            )}

            <ReferenceSelect
              label="Plan Status"
              required
              items={subscriptionPlanStatuses}
              value={plan.subscriptionPlanStatusId}
              error={errors[`plan.${plan.id}.status`]}
              onChange={(value) =>
                updatePlan(plan.id, "subscriptionPlanStatusId", value)
              }
              disabled={
                readOnly || membershipInactive || isNewProduct || !existingPlanIds.has(plan.id)
              }
            />
            <DateInput
              label="Effective Date"
              required
              value={plan.effectiveDate}
              error={errors[`plan.${plan.id}.effectiveDate`]}
              disabled={readOnly}
              onChange={(value) =>
                updatePlan(plan.id, "effectiveDate", value ?? "")
              }
            />

            <DateInput
              label="Expiry Date"
              value={plan.expiryDate}
              error={errors[`plan.${plan.id}.expiryDate`]}
              disabled={readOnly}
              minimumDate={plan.effectiveDate}
              onChange={(value) => updatePlan(plan.id, "expiryDate", value)}
            />
          </View>
        ))}
      </View>

      {!readOnly && hasValidationErrors ? (
        <View accessibilityRole="alert" style={{ gap: 4 }}>
          <Text variant="bodySmall" color="danger">
            Please correct the following fields before saving:
          </Text>
          {Object.entries(errors).map(([key, message]) => {
            const planIndex = draft.plans.findIndex((plan) => key.startsWith(`plan.${plan.id}.`));
            return (
              <Text key={key} variant="caption" color="danger">
                • {planIndex >= 0 ? `Plan ${planIndex + 1}: ` : ""}{message}
              </Text>
            );
          })}
        </View>
      ) : null}
      {!readOnly && saveError ? (
        <View accessibilityRole="alert">
          <Text variant="bodySmall" color="danger">{saveError}</Text>
        </View>
      ) : null}

      {!readOnly ? (
        <View style={styles.actions}>
          <Pressable
            onPress={onCancel}
            disabled={saving}
            style={({ pressed }) => [
              styles.cancelButton,
              { opacity: pressed || saving ? 0.7 : 1 },
            ]}
          >
            <Text variant="body" color="text">
              Cancel
            </Text>
          </Pressable>

          <Pressable
            onPress={handleSave}
            disabled={saving}
            style={({ pressed }) => [
              styles.saveButton,
              { opacity: pressed || saving ? 0.7 : 1 },
            ]}
          >
            <Text variant="body" color="background">
              {saving ? "Saving..." : "Save"}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 20, paddingBottom: 24 },
  section: { gap: 14 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  sectionHeaderText: { flex: 1, gap: 4 },
  row: { flexDirection: "row", gap: 12 },
  half: { flex: 1 },
  benefitList: { gap: 10 },
  benefitItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderWidth: 1,
    borderRadius: 10,
    padding: 14,
  },
  checkbox: {
    width: 22,
    height: 22,
    borderWidth: 1,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  benefitText: { flex: 1, gap: 3 },
  emptyBox: { padding: 16, borderWidth: 1, borderRadius: 10 },
  addPlanButton: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#0F766E",
  },
  planCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 16,
    gap: 14,
  },
  planHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  planHeaderText: { flex: 1, gap: 3 },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 12,
    marginTop: 4,
  },
  cancelButton: {
    minHeight: 44,
    paddingHorizontal: 18,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#D1D5DB",
  },
  saveButton: {
    minHeight: 44,
    paddingHorizontal: 20,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#0F766E",
  },
});
