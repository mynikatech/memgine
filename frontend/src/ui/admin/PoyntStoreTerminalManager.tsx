import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { ReferenceDataItem, Store } from "@/src/core";
import {
  organizationPoyntOperationalApi,
  organizationPoyntPaymentApi,
  type OrganizationPoyntPaymentSummary,
  type OrganizationPoyntTerminalBinding,
  type PoyntOperationalStore,
  type PoyntOperationalTerminal,
  type PoyntStoreCatalogConfiguration,
} from "@/src/data/api/platform-poynt-payment-api";
import { useTheme } from "@/src/providers";
import { Button, Input, Modal, ReferenceSelect, Text } from "@/src/ui";
type Props = {
  organizationId: string;
  summary: OrganizationPoyntPaymentSummary;
  stores: Store[];
  integrationTypeId: string;
  integrationTypes: ReferenceDataItem[];
  onClose: () => void;
};
type PoyntPolicies = {
  storeDiscovery: boolean;
  terminalDiscovery: boolean;
  manualStore: boolean;
  manualTerminal: boolean;
  verificationRequired: boolean;
};
const policyValue = (
  policies: Record<string, Record<string, boolean>> | undefined,
  key: string,
) => policies?.POYNT?.[key] === true;
export function PoyntStoreTerminalManager({
  organizationId,
  summary,
  stores,
  integrationTypeId,
  integrationTypes,
  onClose,
}: Props) {
  const theme = useTheme();
  const integrationActive =
    summary.integrationStatus.trim().toUpperCase() === "ACTIVE";
  const [terminalFilter, setTerminalFilter] = useState<
    "Active" | "Inactive" | "All"
  >("Active");
  const canReactivate =
    integrationActive && summary.connectionStatus === "VERIFIED";
  const [reactivateTarget, setReactivateTarget] =
    useState<OrganizationPoyntTerminalBinding | null>(null);
  const [deactivateTarget, setDeactivateTarget] = useState<{
    bindingId: string;
    name: string;
  } | null>(null);
  const [deactivating, setDeactivating] = useState(false);
  const deactivationInFlight = useRef(false);
  const [deactivationError, setDeactivationError] = useState<string | null>(
    null,
  );
  const requestVersion = useRef(0);
  const [configurations, setConfigurations] = useState<
    PoyntStoreCatalogConfiguration[]
  >([]);
  const [poyntStores, setPoyntStores] = useState<PoyntOperationalStore[]>([]);
  const [terminals, setTerminals] = useState<PoyntOperationalTerminal[]>([]);
  const [selectedStoreId, setSelectedStoreId] = useState("");
  const [selectedPoyntStoreId, setSelectedPoyntStoreId] = useState("");
  const [selectedTerminalId, setSelectedTerminalId] = useState("");
  const [terminalRefreshVersion, setTerminalRefreshVersion] = useState(0);
  const [showAssignment, setShowAssignment] = useState(false);
  const [showConfigurationDetails, setShowConfigurationDetails] =
    useState(false);
  const [manualStore, setManualStore] = useState(false);
  const [manualTerminal, setManualTerminal] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingTerminals, setLoadingTerminals] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [assignmentError, setAssignmentError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const policies = useMemo<PoyntPolicies | null>(() => {
    const item = integrationTypes.find((type) => type.id === integrationTypeId);
    const configured = item?.providerConfigurationPolicies;
    if (!configured) return null;
    return {
      storeDiscovery: policyValue(configured, "STORE_DISCOVERY_SUPPORTED"),
      terminalDiscovery: policyValue(
        configured,
        "TERMINAL_DISCOVERY_SUPPORTED",
      ),
      manualStore: policyValue(configured, "MANUAL_STORE_ENTRY_ALLOWED"),
      manualTerminal: policyValue(configured, "MANUAL_TERMINAL_ENTRY_ALLOWED"),
      verificationRequired: policyValue(
        configured,
        "PROVIDER_VERIFICATION_REQUIRED",
      ),
    };
  }, [integrationTypeId, integrationTypes]);
  const selectedConfiguration = configurations.find(
    (configuration) => configuration.storeId === selectedStoreId,
  );
  const selectedTerminal = terminals.find(
    (terminal) => terminal.id === selectedTerminalId,
  );
  const activeTerminalAssignments = useMemo(
    () =>
      new Map(
        configurations.flatMap((configuration) =>
          configuration.terminalBindings
            .filter((binding) => binding.active)
            .map(
              (binding) =>
                [
                  binding.poyntTerminalId,
                  {
                    storeId: configuration.storeId,
                    storeName: configuration.storeName,
                  },
                ] as const,
            ),
        ),
      ),
    [configurations],
  );
  const isConfigured = !!selectedConfiguration?.effectiveCatalogId;
  const activeBindings =
    selectedConfiguration?.terminalBindings.filter(
      (binding) => binding.active,
    ) ?? [];
  const inactiveBindings =
    selectedConfiguration?.terminalBindings.filter(
      (binding) => !binding.active,
    ) ?? [];
  const visibleBindings =
    terminalFilter === "Active"
      ? activeBindings
      : terminalFilter === "Inactive"
        ? inactiveBindings
        : [...activeBindings, ...inactiveBindings];
  const needsCompletion = !isConfigured && activeBindings.length > 0;
  const legacyPoyntStoreId =
    needsCompletion &&
    activeBindings.every(
      (binding) => binding.poyntStoreId === activeBindings[0].poyntStoreId,
    )
      ? activeBindings[0].poyntStoreId
      : "";
  const isAddingTerminal = isConfigured;
  const terminalUnavailableReason = (
    terminal: PoyntOperationalTerminal,
  ): string | undefined => {
    if (!terminal.configurationEligible) {
      return (
        terminal.ineligibilityReason ?? "This terminal cannot be configured."
      );
    }
    const assignment = activeTerminalAssignments.get(terminal.id);
    if (!assignment) return undefined;
    if (isAddingTerminal) {
      return `Already assigned to ${assignment.storeName}.`;
    }
    if (assignment.storeId !== selectedStoreId) {
      return `Already assigned to ${assignment.storeName}.`;
    }
    return undefined;
  };
  const selectedTerminalUnavailableReason = selectedTerminal
    ? terminalUnavailableReason(selectedTerminal)
    : undefined;
  const catalogMismatch =
    !!selectedConfiguration?.effectiveCatalogId &&
    !!selectedTerminal?.catalogId &&
    selectedConfiguration.effectiveCatalogId !== selectedTerminal.catalogId;
  const canSave =
    integrationActive &&
    !deactivating &&
    !!policies?.verificationRequired &&
    !!selectedStoreId &&
    !!selectedPoyntStoreId.trim() &&
    !!selectedTerminalId.trim() &&
    !catalogMismatch &&
    !selectedTerminalUnavailableReason &&
    (manualTerminal || !!selectedTerminal) &&
    !saving;
  const resetAssignment = () => {
    setAssignmentError(null);
    setSelectedPoyntStoreId(
      selectedConfiguration?.poyntStoreId || legacyPoyntStoreId,
    );
    setSelectedTerminalId("");
    setTerminals([]);
    setManualStore(false);
    setManualTerminal(false);
    setMessage(null);
  };
  const loadConfigurations = async () => {
    if (!integrationActive) {
      // Local binding lookup only; retiring terminals must not depend on live Poynt discovery.
      const result = await organizationPoyntPaymentApi.terminals(
        organizationId,
        summary.integrationConfigurationId,
      );
      if (!result.success) throw new Error(result.error.message);
      const localConfigurations: PoyntStoreCatalogConfiguration[] = stores.map(
        (store) => ({
          storeId: store.id,
          storeName: store.name,
          configurationStatus: "INACTIVE",
          terminalBindings: result.data.filter(
            (binding) => binding.storeId === store.id,
          ),
        }),
      );
      setConfigurations(localConfigurations);
      return localConfigurations;
    }
    const result = await organizationPoyntOperationalApi.configurations(
      organizationId,
      summary.integrationConfigurationId,
    );
    if (!result.success) throw new Error(result.error.message);
    const bindings = await organizationPoyntPaymentApi.terminals(
      organizationId,
      summary.integrationConfigurationId,
    );
    if (!bindings.success) throw new Error(bindings.error.message);
    const merged = result.data.map((configuration) => ({
      ...configuration,
      terminalBindings: bindings.data.filter(
        (binding) => binding.storeId === configuration.storeId,
      ),
    }));
    for (const store of stores) {
      if (!merged.some((configuration) => configuration.storeId === store.id)) {
        merged.push({
          storeId: store.id,
          storeName: store.name,
          configurationStatus: "NOT_CONFIGURED",
          terminalBindings: bindings.data.filter(
            (binding) => binding.storeId === store.id,
          ),
        });
      }
    }
    setConfigurations(merged);
    return merged;
  };
  const loadStores = async () => {
    if (!integrationActive || !policies?.storeDiscovery) return;
    const result = await organizationPoyntOperationalApi.stores(
      organizationId,
      summary.integrationConfigurationId,
    );
    if (!result.success) throw new Error(result.error.message);
    setPoyntStores(result.data);
  };
  const refreshInitial = async () => {
    const version = ++requestVersion.current;
    setLoading(true);
    setError(null);
    try {
      const [configurations] = await Promise.all([
        loadConfigurations(),
        loadStores(),
      ]);
      if (version !== requestVersion.current) return;
      if (!selectedStoreId && configurations.length === 1) {
        setSelectedStoreId(configurations[0].storeId);
      }
    } catch (loadError) {
      if (version === requestVersion.current) {
        setError(
          loadError instanceof Error
            ? loadError.message
            : "Unable to load Poynt configuration.",
        );
      }
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  };
  useEffect(() => {
    if (integrationActive && !policies) {
      setLoading(false);
      setError("Poynt configuration policy is unavailable.");
      return;
    }
    void refreshInitial();
    return () => {
      requestVersion.current += 1;
    };
    // The modal receives a stable integration and reference-data snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    organizationId,
    summary.integrationConfigurationId,
    policies,
    integrationActive,
  ]);
  useEffect(() => {
    resetAssignment();
    // selectedConfiguration derives from the selected store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedStoreId]);
  useEffect(() => {
    if (!showAssignment && selectedConfiguration?.poyntStoreId) {
      setSelectedPoyntStoreId(selectedConfiguration.poyntStoreId);
    }
  }, [selectedConfiguration?.poyntStoreId, showAssignment]);
  useEffect(() => {
    if (
      !integrationActive ||
      !showAssignment ||
      !selectedPoyntStoreId ||
      manualTerminal ||
      !policies?.terminalDiscovery
    ) {
      setTerminals([]);
      return;
    }
    const version = ++requestVersion.current;
    setLoadingTerminals(true);
    setError(null);
    setSelectedTerminalId("");
    void organizationPoyntOperationalApi
      .terminals(
        organizationId,
        summary.integrationConfigurationId,
        selectedPoyntStoreId,
      )
      .then((result) => {
        if (version !== requestVersion.current) return;
        if (!result.success) throw new Error(result.error.message);
        setTerminals(result.data);
        if (needsCompletion) {
          const existing = activeBindings.find(
            (binding) =>
              binding.poyntStoreId === selectedPoyntStoreId &&
              result.data.some(
                (terminal) =>
                  terminal.id === binding.poyntTerminalId &&
                  terminal.configurationEligible,
              ),
          );
          if (existing) setSelectedTerminalId(existing.poyntTerminalId);
        }
      })
      .catch((loadError: unknown) => {
        if (version === requestVersion.current) {
          setError(
            loadError instanceof Error
              ? loadError.message
              : "Unable to load Poynt terminals.",
          );
        }
      })
      .finally(() => {
        if (version === requestVersion.current) setLoadingTerminals(false);
      });
  }, [
    manualTerminal,
    integrationActive,
    showAssignment,
    organizationId,
    policies?.terminalDiscovery,
    selectedPoyntStoreId,
    summary.integrationConfigurationId,
    terminalRefreshVersion,
  ]);
  const selectMemgineStore = (storeId: string) => {
    if (saving || deactivationInFlight.current) return;
    setTerminalFilter("Active");
    setSelectedStoreId(storeId);
    setShowAssignment(false);
    setShowConfigurationDetails(false);
    setError(null);
  };
  useEffect(() => {
    setAssignmentError(null);
  }, [selectedStoreId, selectedPoyntStoreId, selectedTerminalId, terminalRefreshVersion]);
  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    setAssignmentError(null);
    setMessage(null);
    try {
      const result = await organizationPoyntOperationalApi.saveAssignment(
        organizationId,
        summary.integrationConfigurationId,
        {
          storeId: selectedStoreId,
          poyntStoreId: selectedPoyntStoreId.trim(),
          terminalId: selectedTerminalId.trim(),
        },
      );
      if (!result.success) {
        const genericFailure = /^(INTERNAL_SERVER_ERROR|DATABASE_ERROR|HTTP_5\d\d)$/.test(result.error.code);
        setAssignmentError(
          genericFailure
            ? "Unable to confirm the terminal assignment. Refresh terminal maintenance before trying again."
            : result.error.message || "Unable to save the terminal assignment.",
        );
        return;
      }
      setShowAssignment(false);
      setSelectedTerminalId("");
      setTerminalRefreshVersion((version) => version + 1);
      setMessage(
        needsCompletion
          ? "Store setup completed."
          : "Terminal assignment saved.",
      );
      try {
        await loadConfigurations();
      } catch {
        setError("Terminal assignment saved, but the list could not be refreshed. Close and reopen terminal maintenance.");
      }
    } catch {
      setAssignmentError("Unable to confirm the terminal assignment. Refresh terminal maintenance before trying again.");
    } finally {
      setSaving(false);
    }
  };
  const deactivate = (bindingId: string, name: string) => {
    if (saving || deactivationInFlight.current) return;
    setDeactivationError(null);
    setDeactivateTarget({ bindingId, name });
  };
  const confirmDeactivate = async () => {
    if (!deactivateTarget || deactivationInFlight.current || saving) return;
    deactivationInFlight.current = true;
    setDeactivating(true);
    setDeactivationError(null);
    setError(null);
    setMessage(null);
    try {
      const result = await organizationPoyntPaymentApi.deactivateTerminal(
        organizationId,
        summary.integrationConfigurationId,
        deactivateTarget.bindingId,
      );
      if (!result.success) throw new Error(result.error.message);
      // Immediately remove the confirmed binding from the operational list.
      setConfigurations((old) =>
        old.map((c) => ({
          ...c,
          terminalBindings: c.terminalBindings.map((b) =>
            b.bindingId === deactivateTarget.bindingId
              ? { ...b, active: false }
              : b,
          ),
        })),
      );
      setDeactivateTarget(null);
      setMessage(`${deactivateTarget.name} deactivated.`);
      try {
        await loadConfigurations();
        if (integrationActive) setTerminalRefreshVersion((v) => v + 1);
      } catch {
        setError(
          "Terminal deactivated, but refreshing the list failed. Close and reopen terminal maintenance.",
        );
      }
    } catch (err) {
      setDeactivationError(
        err instanceof Error
          ? err.message
          : "Unable to deactivate the terminal. Refresh before retrying if the outcome is uncertain.",
      );
    } finally {
      deactivationInFlight.current = false;
      setDeactivating(false);
    }
  };
  const reactivate = (binding: OrganizationPoyntTerminalBinding) => {
    if (
      !canReactivate ||
      binding.active ||
      saving ||
      deactivationInFlight.current
    )
      return;
    setDeactivationError(null);
    setReactivateTarget(binding);
  };
  const confirmReactivate = async () => {
    const target = reactivateTarget;
    if (!target || !canReactivate || saving || deactivationInFlight.current)
      return;
    deactivationInFlight.current = true;
    setDeactivating(true);
    setDeactivationError(null);
    setError(null);
    setMessage(null);
    try {
      // Reuse the original binding, never create a second POS device.
      const summaries =
        await organizationPoyntPaymentApi.summaries(organizationId);
      if (!summaries.success) throw new Error(summaries.error.message);
      const current = summaries.data.find(
        (item) =>
          item.integrationConfigurationId ===
          summary.integrationConfigurationId,
      );
      if (
        !current ||
        current.integrationStatus.trim().toUpperCase() !== "ACTIVE" ||
        current.connectionStatus !== "VERIFIED"
      ) {
        throw new Error(
          "The integration must be active and verified. Refresh integration settings.",
        );
      }
      const bindings = await organizationPoyntPaymentApi.terminals(
        organizationId,
        summary.integrationConfigurationId,
      );
      if (!bindings.success) throw new Error(bindings.error.message);
      const original = bindings.data.find(
        (binding) => binding.bindingId === target.bindingId,
      );
      if (
        !original ||
        original.active ||
        original.posDeviceId !== target.posDeviceId ||
        original.storeId !== target.storeId ||
        original.poyntTerminalId !== target.poyntTerminalId ||
        original.poyntStoreId !== target.poyntStoreId ||
        original.poyntBusinessId !== target.poyntBusinessId
      ) {
        throw new Error(
          "The terminal binding has changed. Close and reopen terminal maintenance.",
        );
      }
      if (
        current.providerBusinessId !== original.poyntBusinessId ||
        (current.providerStoreId &&
          current.providerStoreId !== original.poyntStoreId)
      ) {
        throw new Error(
          "The original terminal no longer matches the configured merchant or provider store.",
        );
      }
      if (
        bindings.data.some(
          (binding) =>
            binding.active &&
            binding.poyntTerminalId === original.poyntTerminalId,
        )
      ) {
        throw new Error(
          "This terminal already has an active binding. Refresh terminal maintenance.",
        );
      }
      const result = await organizationPoyntPaymentApi.updateTerminal(
        organizationId,
        summary.integrationConfigurationId,
        original.bindingId,
        {
          storeId: original.storeId,
          deviceName: original.deviceName,
          poyntStoreId: original.poyntStoreId,
          poyntTerminalId: original.poyntTerminalId,
          active: true,
        },
      );
      if (!result.success) throw new Error(result.error.message);
      if (
        !result.data.active ||
        result.data.bindingId !== original.bindingId ||
        result.data.posDeviceId !== original.posDeviceId
      ) {
        throw new Error(
          "Reactivation could not be confirmed. Close and reopen terminal maintenance before retrying.",
        );
      }
      setConfigurations((old) =>
        old.map((c) => ({
          ...c,
          terminalBindings: c.terminalBindings.map((b) =>
            b.bindingId === original.bindingId ? result.data : b,
          ),
        })),
      );
      setReactivateTarget(null);
      setTerminalFilter("Active");
      setMessage(`${original.deviceName} reactivated.`);
      try {
        await loadConfigurations();
        setTerminalRefreshVersion((v) => v + 1);
      } catch {
        setError(
          "Terminal reactivated, but refreshing the list failed. Close and reopen terminal maintenance.",
        );
      }
    } catch (err) {
      setDeactivationError(
        err instanceof Error
          ? err.message
          : "Unable to reactivate the terminal. Refresh before retrying if the outcome is uncertain.",
      );
    } finally {
      deactivationInFlight.current = false;
      setDeactivating(false);
    }
  };
  const openAssignment = () => {
    if (!integrationActive || deactivating) return;
    resetAssignment();
    setShowAssignment(true);
    setShowConfigurationDetails(false);
  };

  const storeName = (id?: string | null) =>
    poyntStores.find((store) => store.id === id)?.name ||
    id ||
    "Not configured";
  return (
    <View style={[styles.container, { gap: theme.spacing.md }]}>
      <View style={{ gap: theme.spacing.xs }}>
        <Text variant="body" color="text">
          {summary.integrationName} / Poynt
        </Text>
        <Text variant="bodySmall" color="textMuted">
          {integrationActive
            ? "Select a Memgine Store first. Poynt assignment is verified before it is saved."
            : "Inactive integration — legacy terminal cleanup only. New assignments are unavailable."}
        </Text>
      </View>
      <ReferenceSelect
        label="Memgine Store"
        required
        value={selectedStoreId}
        items={stores}
        getItemId={(store) => store.id}
        renderItemLabel={(store) => `${store.name} (${store.storeCode})`}
        onChange={selectMemgineStore}
        disabled={saving}
        placeholder="Select a Memgine Store"
      />
      {loading ? (
        <Text variant="body" color="textMuted">
          Loading configuration…
        </Text>
      ) : null}
      {error ? (
        <Text variant="bodySmall" color="danger">
          {error}
        </Text>
      ) : null}
      {message ? (
        <Text variant="bodySmall" color="success">
          {message}
        </Text>
      ) : null}
      {selectedStoreId ? (
        <View
          style={[
            styles.panel,
            { borderColor: theme.colors.border, gap: theme.spacing.md },
          ]}
        >
          <View style={styles.inlineActions}>
            <Text variant="h2" color="text">
              Store Configuration
            </Text>
            <Text
              variant="bodySmall"
              color={
                integrationActive && isConfigured ? "success" : "textMuted"
              }
            >
              {!integrationActive
                ? "Inactive integration"
                : isConfigured
                  ? "✓ Configured"
                  : needsCompletion
                    ? "Existing assignment · Setup incomplete"
                    : "Not configured"}
            </Text>
          </View>

          {!integrationActive ? (
            <Text variant="bodySmall" color="textMuted">
              {activeBindings.length
                ? "Legacy terminal bindings remain registered. Deactivate them after resolving outstanding payments."
                : "No active legacy terminal bindings for this Store."}
            </Text>
          ) : isConfigured || needsCompletion ? (
            <View style={styles.summaryColumns}>
              <View style={styles.summaryColumn}>
                <Text variant="caption" color="textMuted">
                  Poynt Store
                </Text>
                <Text variant="body" color="text">
                  {storeName(
                    selectedConfiguration?.poyntStoreId || legacyPoyntStoreId,
                  )}
                </Text>
              </View>
              <View style={styles.summaryColumn}>
                <Text variant="caption" color="textMuted">
                  Product Catalog
                </Text>
                <Text variant="body" color="text">
                  {isConfigured
                    ? selectedConfiguration?.effectiveCatalogName ||
                      "Catalog name not supplied by Poynt"
                    : "Pending verification"}
                </Text>
              </View>
            </View>
          ) : (
            <Text variant="bodySmall" color="textMuted">
              No Poynt Store or terminal has been configured for this Memgine
              Store.
            </Text>
          )}

          {integrationActive && needsCompletion ? (
            <Text variant="bodySmall" color="textMuted">
              An existing terminal is assigned. Complete setup to verify its
              Poynt Store and catalog without creating a duplicate terminal
              binding.
            </Text>
          ) : null}

          {!loading ? (
            <View style={{ gap: theme.spacing.sm }}>
              <Text variant="body" color="text">
                Terminals ({visibleBindings.length})
              </Text>
              <View style={styles.summaryActions}>
                {(["Active", "Inactive", "All"] as const).map((filter) => (
                  <Pressable
                    key={filter}
                    disabled={deactivating || saving}
                    onPress={() => setTerminalFilter(filter)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: terminalFilter === filter }}
                    style={[
                      styles.filterAction,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor:
                          terminalFilter === filter
                            ? theme.colors.primary
                            : theme.colors.surfaceAlt,
                      },
                    ]}
                  >
                    <Text
                      variant="bodySmall"
                      color={terminalFilter === filter ? "background" : "text"}
                    >
                      {filter} (
                      {filter === "Active"
                        ? activeBindings.length
                        : filter === "Inactive"
                          ? inactiveBindings.length
                          : activeBindings.length + inactiveBindings.length}
                      )
                    </Text>
                  </Pressable>
                ))}
              </View>
              {visibleBindings.length === 0 ? (
                <Text variant="bodySmall" color="textMuted">
                  No{" "}
                  {terminalFilter === "All"
                    ? "registered"
                    : terminalFilter.toLowerCase()}{" "}
                  terminals for this Store.
                </Text>
              ) : null}
              {visibleBindings.map((binding) => (
                <View
                  key={binding.bindingId}
                  style={[
                    styles.terminalRow,
                    { borderColor: theme.colors.border },
                  ]}
                >
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text variant="body" color="text">
                      {binding.deviceName}
                    </Text>
                    <Text variant="bodySmall" color="textMuted">
                      {binding.active
                        ? integrationActive
                          ? "Active"
                          : "Legacy binding · inactive integration"
                        : "Deactivated"}{" "}
                      · {storeName(binding.poyntStoreId)}
                    </Text>
                    <Text variant="caption" color="textMuted">
                      Device ID: {binding.poyntTerminalId}
                    </Text>
                  </View>
                  {binding.active ? (
                    <Pressable
                      disabled={deactivating || saving}
                      onPress={() =>
                        deactivate(binding.bindingId, binding.deviceName)
                      }
                    >
                      <Text variant="bodySmall" color="danger">
                        Deactivate
                      </Text>
                    </Pressable>
                  ) : canReactivate ? (
                    <Pressable
                      disabled={deactivating || saving}
                      onPress={() => reactivate(binding)}
                    >
                      <Text variant="bodySmall" color="primary">
                        Reactivate
                      </Text>
                    </Pressable>
                  ) : (
                    <Text variant="caption" color="textMuted">
                      View only
                    </Text>
                  )}
                </View>
              ))}
            </View>
          ) : null}

          {integrationActive && isConfigured && !showAssignment ? (
            <View style={styles.summaryActions}>
              <Pressable
                onPress={() => {
                  setShowAssignment(false);
                  setShowConfigurationDetails((visible) => !visible);
                }}
                style={[
                  styles.secondaryAction,
                  { borderColor: theme.colors.border },
                ]}
              >
                <Text variant="body" color="text">
                  {showConfigurationDetails
                    ? "Hide Details"
                    : "Configuration Details"}
                </Text>
              </Pressable>
              <Pressable
                onPress={openAssignment}
                style={[
                  styles.secondaryAction,
                  { borderColor: theme.colors.border },
                ]}
              >
                <Text variant="body" color="text">
                  + Add Terminal
                </Text>
              </Pressable>
            </View>
          ) : integrationActive && !isConfigured && !showAssignment ? (
            <Pressable
              onPress={openAssignment}
              style={[styles.action, { backgroundColor: theme.colors.primary }]}
            >
              <Text variant="body" color="background">
                {needsCompletion ? "Complete Setup" : "Add Configuration"}
              </Text>
            </Pressable>
          ) : null}

          {showConfigurationDetails && isConfigured ? (
            <View
              style={[
                styles.catalog,
                { backgroundColor: theme.colors.surfaceAlt },
              ]}
            >
              <Text variant="bodySmall" color="textMuted">
                The Poynt Store and effective catalog cannot currently be
                changed for a configured Store. Add compatible terminals or
                deactivate an existing terminal. No changes are made from this
                details view.
              </Text>
              <Text variant="caption" color="textMuted">
                Catalog ID: {selectedConfiguration?.effectiveCatalogId}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {integrationActive && showAssignment ? (
        <View
          style={[
            styles.panel,
            { borderColor: theme.colors.border, gap: theme.spacing.md },
          ]}
        >
          <View style={styles.inlineActions}>
            <Text variant="h2" color="text">
              {isAddingTerminal
                ? "Add Terminal"
                : needsCompletion
                  ? "Complete Configuration"
                  : "Configure Poynt Store"}
            </Text>
            <Pressable
              onPress={() =>
                void loadStores().catch((refreshError: unknown) =>
                  setError(
                    refreshError instanceof Error
                      ? refreshError.message
                      : "Unable to refresh Poynt Stores.",
                  ),
                )
              }
            >
              <Text variant="bodySmall" color="primary">
                Refresh Stores
              </Text>
            </Pressable>
          </View>
          {selectedConfiguration?.poyntStoreId ? (
            <Text variant="bodySmall" color="textMuted">
              Poynt Store: {storeName(selectedConfiguration.poyntStoreId)}.
              Store selection is locked for this configured Memgine Store.
            </Text>
          ) : manualStore ? (
            <Input
              label="Poynt Store ID"
              value={selectedPoyntStoreId}
              onChangeText={setSelectedPoyntStoreId}
            />
          ) : (
            <ReferenceSelect
              label="Poynt Store"
              required
              value={selectedPoyntStoreId}
              items={poyntStores}
              getItemId={(store) => store.id}
              renderItemLabel={(store) => store.name || store.id}
              onChange={setSelectedPoyntStoreId}
              disabled={saving || !policies?.storeDiscovery}
              placeholder="Select a Poynt Store"
            />
          )}
          {!selectedConfiguration?.poyntStoreId && policies?.manualStore ? (
            <Pressable onPress={() => setManualStore((current) => !current)}>
              <Text variant="bodySmall" color="primary">
                {manualStore ? "Use discovered Stores" : "Enter Store Manually"}
              </Text>
            </Pressable>
          ) : null}
          <View style={styles.inlineActions}>
            <Text variant="body" color="text">
              Available Terminal
            </Text>
            <Pressable
              disabled={saving || !selectedPoyntStoreId || loadingTerminals}
              onPress={() =>
                setTerminalRefreshVersion((version) => version + 1)
              }
            >
              <Text
                variant="bodySmall"
                color={selectedPoyntStoreId ? "primary" : "textMuted"}
              >
                Refresh
              </Text>
            </Pressable>
          </View>
          {manualTerminal ? (
            <Input
              label="Poynt Terminal / Device ID"
              value={selectedTerminalId}
              onChangeText={setSelectedTerminalId}
            />
          ) : (
            <ReferenceSelect
              label="Available Terminal"
              required
              value={selectedTerminalId}
              items={terminals}
              getItemId={(terminal) => terminal.id}
              renderItemLabel={(terminal) =>
                `${terminal.name || "Unnamed terminal"} (${terminal.id})`
              }
              isItemDisabled={(terminal) =>
                !!terminalUnavailableReason(terminal)
              }
              renderItemDisabledReason={terminalUnavailableReason}
              onChange={setSelectedTerminalId}
              disabled={saving || !selectedPoyntStoreId || loadingTerminals}
              placeholder={
                loadingTerminals ? "Loading terminals…" : "Select a terminal"
              }
            />
          )}
          {policies?.manualTerminal ? (
            <Pressable onPress={() => setManualTerminal((current) => !current)}>
              <Text variant="bodySmall" color="primary">
                {manualTerminal
                  ? "Use discovered terminals"
                  : "Enter Terminal Manually"}
              </Text>
            </Pressable>
          ) : null}
          <View
            style={[
              styles.catalog,
              { backgroundColor: theme.colors.surfaceAlt },
            ]}
          >
            <Text variant="bodySmall" color="textMuted">
              Assigned Product Catalog
            </Text>
            <Text variant="body" color="text">
              {selectedTerminal
                ? selectedTerminal.catalogName ||
                  "Catalog name not supplied by Poynt"
                : "Select a terminal to view its assigned catalog."}
            </Text>
            {selectedTerminal?.catalogId ? (
              <Text variant="caption" color="textMuted">
                Catalog ID: {selectedTerminal.catalogId}
              </Text>
            ) : null}
            {selectedTerminalUnavailableReason ? (
              <Text variant="bodySmall" color="danger">
                {selectedTerminalUnavailableReason}
              </Text>
            ) : null}
            {catalogMismatch ? (
              <Text variant="bodySmall" color="danger">
                This terminal uses a different catalog than the Store’s
                effective catalog.
              </Text>
            ) : null}
          </View>
          {assignmentError ? (
            <View
              accessibilityRole="alert"
              style={[styles.catalog, { borderWidth: 1, borderColor: theme.colors.border }]}
            >
              <Text variant="body" color="danger">Unable to assign terminal</Text>
              <Text variant="bodySmall" color="danger">{assignmentError}</Text>
            </View>
          ) : null}
          <Pressable
            disabled={!canSave}
            onPress={() => void save()}
            style={({ pressed }) => [
              styles.action,
              {
                backgroundColor: theme.colors.primary,
                opacity: canSave ? (pressed ? 0.8 : 1) : 0.5,
              },
            ]}
          >
            <Text variant="body" color="background">
              {saving
                ? "Saving…"
                : needsCompletion
                  ? "Complete Setup"
                  : "Save Assignment"}
            </Text>
          </Pressable>
          <Pressable
            disabled={saving}
            onPress={() => {
              setShowAssignment(false);
              resetAssignment();
            }}
            style={styles.cancel}
          >
            <Text variant="body" color="text">
              Cancel
            </Text>
          </Pressable>
        </View>
      ) : null}
      <Modal
        visible={deactivateTarget !== null}
        onClose={() => {
          if (!deactivationInFlight.current) setDeactivateTarget(null);
        }}
        title="Deactivate terminal"
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text variant="body">Deactivate {deactivateTarget?.name}?</Text>
          <Text variant="bodySmall" color="textMuted">
            This revokes the Memgine terminal binding. The physical Poynt
            terminal and historical transactions are unchanged. Resolve any
            outstanding payments first.
          </Text>
          {integrationActive && activeBindings.length === 1 ? (
            <Text color="danger">
              This is the last configured active terminal for this Store in this
              integration.
            </Text>
          ) : null}
          {deactivationError ? (
            <Text color="danger">{deactivationError}</Text>
          ) : null}
          <Button
            label="Cancel"
            variant="outline"
            disabled={deactivating}
            onPress={() => setDeactivateTarget(null)}
          />
          <Button
            label={deactivating ? "Deactivating…" : "Deactivate"}
            disabled={deactivating}
            onPress={() => void confirmDeactivate()}
          />
        </View>
      </Modal>
      <Modal
        visible={reactivateTarget !== null}
        onClose={() => {
          if (!deactivationInFlight.current) setReactivateTarget(null);
        }}
        title="Reactivate terminal"
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text variant="body">Reactivate {reactivateTarget?.deviceName}?</Text>
          <Text variant="bodySmall" color="textMuted">
            Restore the original Memgine terminal binding and POS device for
            this Store. Historical transactions are unchanged. Confirm that this
            terminal is still intended for operational use.
          </Text>
          {deactivationError ? (
            <Text color="danger">{deactivationError}</Text>
          ) : null}
          <Button
            label="Cancel"
            variant="outline"
            disabled={deactivating}
            onPress={() => setReactivateTarget(null)}
          />
          <Button
            label={deactivating ? "Reactivating…" : "Reactivate"}
            disabled={deactivating || !canReactivate}
            onPress={() => void confirmReactivate()}
          />
        </View>
      </Modal>
      <Pressable
        disabled={deactivating || saving}
        onPress={onClose}
        style={styles.cancel}
      >
        <Text variant="body" color="text">
          Close
        </Text>
      </Pressable>
    </View>
  );
}
const styles = StyleSheet.create({
  container: { paddingBottom: 4 },
  panel: { borderWidth: 1, borderRadius: 10, padding: 14, gap: 8 },
  terminalRow: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  action: {
    minHeight: 44,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 14,
  },
  cancel: {
    minHeight: 44,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#D1D5DB",
  },
  inlineActions: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 12,
  },
  catalog: { borderRadius: 8, padding: 12, gap: 4 },
  summaryColumns: { flexDirection: "row", flexWrap: "wrap", gap: 16 },
  summaryColumn: { flexGrow: 1, flexBasis: 180, gap: 5 },
  summaryActions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  filterAction: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    minHeight: 36,
    justifyContent: "center",
  },
  secondaryAction: {
    flexGrow: 1,
    flexBasis: 170,
    minHeight: 44,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
  },
});
