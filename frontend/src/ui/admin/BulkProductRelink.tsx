import { useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import {
  Button,
  Checkbox,
  Input,
  Modal,
  ReferenceSelect,
  Text,
} from "@/src/ui";
import { useTheme } from "@/src/providers";
import type {
  OrganizationProduct,
  OrganizationCommerceProductMapping,
} from "@/src/data/api/organization-product-api";
import {
  commerceManualRelinkApi,
  type BulkRelinkScope,
  type BulkRelinkPreview,
  type BulkRelinkConfirm,
} from "@/src/data/api/commerce-manual-relink-api";

import { ProductMatchingReview } from "./ProductMatchingReview";
import {
  MatchingRow,
  MatchingFilters,
  MatchingList,
} from "./ProductMatchingScreen";
import {
  ProductMatchComparison,
  ProductMappingPreview,
} from "./ProductMatchComparison";
import {
  normalizeMatchValue as normalize,
  classifyProductMatch,
} from "./product-link-matching";

type Mapping = OrganizationCommerceProductMapping;
type Props = {
  focusMappingId?: string;
  sourceCatalogId: string;
  eligibleCatalogIds: string[];
  scope: Omit<BulkRelinkScope, "targetCatalogId">;
  storeName: string;
  sourceCatalogName: string;
  mappings: Mapping[];
  allMappings: Mapping[];
  products: OrganizationProduct[];
  operationalStoreIds: Map<string, Set<string>>;
  operationalIds: Set<string>;
  operationalMappingIds: Set<string>;
  storeNames: Record<string, string>;
  catalogNames: Record<string, string>;
  width: number;
  height: number;
  onClose: () => void;
  onComplete: (count: number) => void;
};
const cats = (m: Mapping) =>
  (m.snapshot?.externalCategories ?? [])
    .map((c) => c.categoryName?.trim() ?? "")
    .filter(Boolean);
const sku = (m: Mapping) => m.snapshot?.externalSku || m.externalSku || "";
const displayPrice = (minor?: number | null, currency?: string | null) =>
  minor == null ? "—" : `${currency ?? ""} ${(minor / 100).toFixed(2)}`;
export default function BulkProductRelink(p: Props) {
  const theme = useTheme();
  const individualRelink = Boolean(p.focusMappingId);
  const ALL_CATALOGS = "__ALL_CATALOGS__";
  const [target, setTarget] = useState(individualRelink ? ALL_CATALOGS : "");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [filter, setFilter] = useState("ALL");
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState(p.focusMappingId || "");
  const [manual, setManual] = useState(false);
  const [manualQuery, setManualQuery] = useState("");
  const [help, setHelp] = useState(false);
  const [review, setReview] = useState<BulkRelinkPreview | null>(null);
  const [reason, setReason] = useState("");
  const [approved, setApproved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState<BulkRelinkConfirm | null>(null);
  const inFlight = useRef(false);
  const source = useMemo(
    () =>
      p.mappings.filter(
        (m) =>
          (!p.focusMappingId || m.mappingId === p.focusMappingId) &&
          m.active &&
          m.productId &&
          m.storeId === p.scope.storeId &&
          m.integrationConfigurationId === p.scope.integrationConfigurationId &&
          m.externalCatalogId === p.scope.externalCatalogId,
      ),
    [p.mappings, p.scope, p.focusMappingId],
  );
  const byId = useMemo(
    () => new Map(p.products.map((x) => [x.productId, x])),
    [p.products],
  );
  const targets = useMemo(
    () =>
      p.products.filter(
        (x) =>
          x.active &&
          x.organizationId === p.scope.organizationId &&
          x.productCatalogId,
      ),
    [p.products, p.scope],
  );
  const catalogIds = useMemo(
    () =>
      [
        ...new Set(
          p.eligibleCatalogIds.filter(
            (id) => individualRelink || id !== p.sourceCatalogId,
          ),
        ),
      ].sort((a, b) =>
        (p.catalogNames[a] ?? a).localeCompare(p.catalogNames[b] ?? b),
      ),
    [p.eligibleCatalogIds, p.sourceCatalogId, p.catalogNames, individualRelink],
  );
  const effectiveTarget =
    individualRelink && catalogIds.length && target === ALL_CATALOGS
      ? ALL_CATALOGS
      : catalogIds.includes(target)
        ? target
        : "";
  const catalogOptions = [
    ...(individualRelink && catalogIds.length
      ? [{ id: ALL_CATALOGS, label: "All Catalogs" }]
      : []),
    ...catalogIds.map((id) => ({
      id,
      label:
        p.catalogNames[id] ??
        targets.find((x) => x.productCatalogId === id)?.catalogName ??
        "Catalog",
    })),
  ];
  const candidates = useMemo(
    () =>
      targets.filter(
        (x) =>
          x.productCatalogId &&
          catalogIds.includes(x.productCatalogId) &&
          (effectiveTarget === ALL_CATALOGS ||
            x.productCatalogId === effectiveTarget),
      ),
    [targets, effectiveTarget, catalogIds],
  );
  const productCatalogName = (x: OrganizationProduct | undefined) =>
    x?.catalogName ??
    p.catalogNames[x?.productCatalogId ?? ""] ??
    "Catalog unavailable";
  const linksByProduct = useMemo(() => {
    const out = new Map<string, Mapping[]>();
    for (const m of p.allMappings) {
      if (
        !m.active ||
        !m.productId ||
        m.snapshot?.active === false ||
        !m.storeId ||
        !p.operationalMappingIds.has(m.mappingId)
      )
        continue;
      const a = out.get(m.productId) ?? [];
      a.push(m);
      out.set(m.productId, a);
    }
    return out;
  }, [p.allMappings, p.operationalMappingIds]);
  const productName = (m: Mapping) =>
    m.snapshot?.productName ||
    byId.get(m.productId ?? "")?.productName ||
    "Unnamed product";
  const rows = useMemo(() => {
    const initial = source.map((m) => {
      const alreadyLinked =
        !individualRelink &&
        !!effectiveTarget &&
        byId.get(m.productId ?? "")?.productCatalogId === effectiveTarget;
      const matches = (alreadyLinked ? [] : candidates)
        .filter(
          (x) =>
            x.productId !== m.productId &&
            p.operationalIds.has(x.productId),
        )
        .flatMap((x) => {
          const links = linksByProduct.get(x.productId) ?? [];
          const evidence = classifyProductMatch(
            {
              name: productName(m),
              sku: sku(m),
              shortCode: m.snapshot?.shortCode,
              categories: cats(m),
              hasVariant: !!m.externalVariantId,
              active: m.snapshot?.active !== false,
            },
            {
              names: [
                x.productName,
                ...links.map((l) => l.snapshot?.productName ?? ""),
              ],
              skus: [x.sku ?? "", ...links.map(sku)],
              shortCodes: [x.shortCode ?? "", ...links.map(l => l.snapshot?.shortCode ?? "")],
              categories: [x.categoryName ?? "", ...links.flatMap(cats)],
              hasVariant: links.some((l) => !!l.externalVariantId),
              alreadyLinkedInSourceStore: links.some(
                (l) => l.storeId === m.storeId,
              ),
            },
          );
          return evidence.relevant ? [{ product: x, ...evidence, links }] : [];
        });
      const suggested =
        matches.length === 1 && matches[0].reliable ? matches[0].product : null;
      return { m, matches, suggested, alreadyLinked };
    });
    // Do not bulk-select two source records that propose the same target.
    const counts = new Map<string, number>();
    for (const r of initial)
      if (r.suggested)
        counts.set(
          r.suggested.productId,
          (counts.get(r.suggested.productId) ?? 0) + 1,
        );
    return initial.map((r) => {
      const collision =
        !!r.suggested && (counts.get(r.suggested.productId) ?? 0) > 1;
      return { ...r, collision, suggested: collision ? null : r.suggested };
    });
  }, [
    source,
    candidates,
    linksByProduct,
    p.operationalIds,
    byId,
    effectiveTarget,
    individualRelink,
  ]);
  const categories = [...new Set(source.flatMap(cats))].sort();
  const sourceCatalogName = p.sourceCatalogName;
  const linkedStores = (id: string) =>
    [...(p.operationalStoreIds.get(id) ?? [])]
      .map((x) => p.storeNames[x] ?? "Store")
      .join(", ");
  const visible = rows
    .filter(
      ({ m, matches, suggested, alreadyLinked }) =>
        (!query ||
          normalize(
            `${productName(m)} ${sku(m)} ${cats(m).join(" ")}`,
          ).includes(normalize(query))) &&
        (!category || cats(m).includes(category)) &&
        (filter === "ALL" ||
          (filter === "SELECTED" && !!selected[m.mappingId]) ||
          (filter === "UNIQUE" && !!suggested) ||
          (filter === "REVIEW" && matches.length > 0 && !suggested) ||
          (filter === "LINKED" && alreadyLinked) ||
          (filter === "SHARED" &&
            (p.operationalStoreIds.get(m.productId ?? "")?.size ?? 0) > 1) ||
          (filter === "NONE" &&
            !matches.length &&
            !!effectiveTarget &&
            !alreadyLinked)),
    )
    .sort((a, b) => productName(a.m).localeCompare(productName(b.m)));
  const selection = Object.entries(selected);
  const hidden = selection.filter(
    ([id]) => !visible.some((r) => r.m.mappingId === id),
  ).length;
  const apiTargetCatalogId =
    effectiveTarget === ALL_CATALOGS
      ? selection.length === 1
        ? (byId.get(selection[0][1])?.productCatalogId ?? "")
        : ""
      : effectiveTarget;
  const choose = (id: string, product: string) => {
    if (inFlight.current || retry || !effectiveTarget) return;
    if (
      product &&
      (!candidates.some((x) => x.productId === product) ||
        source.find((m) => m.mappingId === id)?.productId === product)
    )
      return;
    setSelected((old) => {
      const next = { ...old };
      if (product) next[id] = product;
      else delete next[id];
      return next;
    });
    setReview(null);
    setApproved(false);
  };
  const close = () => {
    if (inFlight.current || busy || retry) return;
    if (review) {
      setReview(null);
      setApproved(false);
      return;
    }
    p.onClose();
  };
  const getPreview = async () => {
    if (
      inFlight.current ||
      !apiTargetCatalogId ||
      !selection.length ||
      selection.length > 500
    )
      return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await commerceManualRelinkApi.bulkPreview({
        ...p.scope,
        targetCatalogId: apiTargetCatalogId,
        entries: selection.map(([mappingId, targetProductId]) => ({
          mappingId,
          targetProductId,
        })),
      });
      if (!result.success)
        throw new Error(result.error?.message || "Unable to review links.");
      setReview(result.data);
      setApproved(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to review links.");
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  };
  const confirm = async () => {
    if (
      inFlight.current ||
      (!retry &&
        (!review ||
          !apiTargetCatalogId ||
          !approved ||
          !reason.trim() ||
          reason.length > 500))
    )
      return;
    const payload: BulkRelinkConfirm = retry ?? {
      ...p.scope,
      targetCatalogId: apiTargetCatalogId,
      entries: review!.rows.map((r) => ({
        mappingId: r.mappingId,
        targetProductId: r.targetProductId,
        expectedMappingVersionNo: r.expectedMappingVersionNo,
        expectedTargetProductVersionNo: r.targetProductVersionNo,
        benefitCount: r.benefitCount,
        offerCount: r.offerCount,
      })),
      reason: reason.trim(),
      idempotencyKey: `relink-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      approved: true,
    };
    inFlight.current = true;
    setBusy(true);
    setError("");
    setRetry(payload);
    try {
      const r = await commerceManualRelinkApi.bulkConfirm(payload);
      if (!r.success) {
        setError(
          r.error?.message ||
            "Could not confirm the result. Retry the same batch.",
        );
        return;
      }
      setRetry(null);
      p.onComplete(r.data.changedCount);
    } catch {
      setError(
        "Result uncertain. Retry the same batch to avoid duplicate changes.",
      );
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  };
  const rowStyle = {
    flexDirection: "row" as const,
    flexWrap: "wrap" as const,
    gap: theme.spacing.xs,
    alignItems: "center" as const,
  };
  const open = (id: string) => {
    setExpanded((old) => (old === id ? "" : id));
    setManual(false);
    setManualQuery("");
  };
  return (
    <Modal
      visible
      onClose={close}
      title={
        review
          ? "Review Product Link Changes"
          : p.focusMappingId
            ? "Change Product Link"
            : "Bulk Relink Products"
      }
      maxWidth={p.width}
      scrollable={false}
    >
      <View
        style={{
          maxHeight: p.height * 0.85,
          flexShrink: 1,
          minHeight: 0,
          gap: theme.spacing.sm,
        }}
      >
        <Text variant="bodyStrong">
          Source store: {p.storeName} · Source catalog: {sourceCatalogName}
        </Text>
        {error ? <Text color="danger">{error}</Text> : null}
        {busy && !review ? (
          <Text color="textMuted">Preparing product link review…</Text>
        ) : review ? (
          <ProductMatchingReview
            height={p.height}
            footer={
              <>
                {!retry && !busy ? (
                  <>
                    <Input
                      label="Reason for changing links"
                      required
                      value={reason}
                      onChangeText={setReason}
                      placeholder="Share common products across stores"
                    />
                    <Checkbox
                      value={approved}
                      onValueChange={setApproved}
                      label="I approve all selected link changes."
                    />
                  </>
                ) : retry ? (
                  <Text color="danger">
                    Retry uses the same approved request. If the server rejects
                    it as stale, reload Products and review again; do not submit
                    a different batch before checking the result.
                  </Text>
                ) : null}
                <View style={rowStyle}>
                  <Button
                    label="Back"
                    variant="outline"
                    disabled={busy || !!retry}
                    onPress={() => {
                      setReview(null);
                      setApproved(false);
                    }}
                  />
                  <Button
                    label={
                      busy
                        ? "Saving…"
                        : retry
                          ? "Retry same batch"
                          : `Confirm ${review.count} Link ${review.count === 1 ? "Change" : "Changes"}`
                    }
                    disabled={
                      busy ||
                      (!retry &&
                        (!approved || !reason.trim() || reason.length > 500))
                    }
                    onPress={() => void confirm()}
                  />
                  {retry && !busy ? (
                    <Button
                      label="Close and refresh"
                      variant="outline"
                      onPress={() => p.onClose()}
                    />
                  ) : null}
                </View>
              </>
            }
          >
            <Text variant="bodyStrong">
              {review.count} {review.count === 1 ? "link" : "links"} to change ·{" "}
              {source.length - review.count} not selected
            </Text>
            <Text>
              Original products and historical records will be retained.
            </Text>
            {review.rows.map((r) => (
              <View
                key={r.mappingId}
                style={{
                  padding: theme.spacing.sm,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  borderRadius: theme.radius.md,
                  gap: theme.spacing.xs,
                }}
              >
                <Text variant="bodyStrong">
                  {r.currentProductName} → {r.targetProductName}
                </Text>
                <Text color="textMuted">
                  {p.catalogNames[
                    byId.get(r.currentProductId)?.productCatalogId ?? ""
                  ] ?? "Current product"}{" "}
                  → {productCatalogName(byId.get(r.targetProductId))}
                </Text>
                <Text color="textMuted">
                  {linkedStores(r.currentProductId) ||
                    "Store links unavailable"}{" "}
                  →{" "}
                  {[
                    ...new Set([
                      p.storeName,
                      ...(linkedStores(r.targetProductId)
                        ? linkedStores(r.targetProductId).split(", ")
                        : []),
                    ]),
                  ].join(", ")}
                </Text>
                {r.benefitCount || r.offerCount ? (
                  <Text color="danger">
                    Previous product has {r.benefitCount} benefit link(s) and{" "}
                    {r.offerCount} offer link(s). These are not moved
                    automatically.
                  </Text>
                ) : null}
                {r.pendingCatalogPreviewCount > 0 ? (
                  <Text color="textMuted">
                    Existing sync previews may need refreshing.
                  </Text>
                ) : null}
              </View>
            ))}
          </ProductMatchingReview>
        ) : (
          <>
            <Text variant="bodyStrong">
              {source.length} mapped ·{" "}
              {effectiveTarget ? rows.filter((r) => r.suggested).length : "—"}{" "}
              suggested · {selection.length} selected
            </Text>
            <Text variant="bodyStrong">
              {individualRelink
                ? "Find the correct product across eligible catalogs, or filter by catalog."
                : "Select the target catalog to which you want to link products."}
            </Text>
            {catalogOptions.length ? (
              <ReferenceSelect
                label="Target catalog"
                required
                value={effectiveTarget}
                items={catalogOptions}
                getItemId={(item) => item.id}
                renderItemLabel={(item) => item.label}
                placeholder="Select target catalog"
                onChange={(id) => {
                  setTarget(id);
                  setSelected({});
                  setExpanded(p.focusMappingId || "");
                  setManual(false);
                  setManualQuery("");
                  setQuery("");
                  setCategory("");
                  setFilter("ALL");
                  setError("");
                  setApproved(false);
                }}
              />
            ) : (
              <Text color="textMuted">
                {individualRelink
                  ? "No eligible active catalog is available."
                  : "No other eligible active catalog is available."}
              </Text>
            )}
            {!effectiveTarget ? (
              <Text variant="bodyStrong">
                {catalogOptions.length
                  ? "Select a target catalog to display product matching results."
                  : individualRelink
                    ? "No eligible catalog is available."
                    : "Product links cannot be changed without another catalog."}
              </Text>
            ) : null}
            {effectiveTarget ? (
              <>
                <Input
                  value={query}
                  onChangeText={setQuery}
                  placeholder="Search product name, category or SKU"
                />
                <MatchingFilters
                  options={[
                    ["ALL", "All"],
                    ["SELECTED", "Selected"],
                    ["UNIQUE", "Unique matches"],
                    ["REVIEW", "Review required"],
                    ["NONE", "No alternative match"],
                    ["LINKED", "Already linked"],
                    ["SHARED", "Already shared"],
                  ].map(([value, label]) => ({ value, label }))}
                  value={filter}
                  onChange={setFilter}
                />
                <MatchingFilters
                  options={[
                    { value: "", label: "All categories" },
                    ...categories.map((c) => ({ value: c, label: c })),
                  ]}
                  value={category}
                  onChange={setCategory}
                />
                <View style={rowStyle}>
                  <Button
                    label="Select filtered unique matches"
                    size="sm"
                    variant="outline"
                    disabled={
                      !effectiveTarget || !visible.some((r) => r.suggested)
                    }
                    onPress={() =>
                      setSelected((old) => ({
                        ...old,
                        ...Object.fromEntries(
                          visible
                            .filter((r) => r.suggested && !old[r.m.mappingId])
                            .map((r) => [
                              r.m.mappingId,
                              r.suggested!.productId,
                            ]),
                        ),
                      }))
                    }
                  />
                  <Button
                    label="Clear selections"
                    size="sm"
                    variant="outline"
                    onPress={() => setSelected({})}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="About suggested matches"
                    onPress={() => setHelp(!help)}
                  >
                    <Text color="primary">ⓘ</Text>
                  </Pressable>
                </View>
                {help ? (
                  <Text color="textMuted">
                    Suggestions compare name, SKU and category. Conflicts and
                    multiple matches need your review. Different store prices
                    are allowed.
                  </Text>
                ) : null}
                {hidden > 0 ? (
                  <>
                    <Text color="danger">
                      {hidden} selected products are outside the current
                      filters.
                    </Text>
                    <View style={rowStyle}>
                      <Button
                        size="sm"
                        variant="outline"
                        label="Show all selected"
                        onPress={() => {
                          setQuery("");
                          setCategory("");
                          setFilter("SELECTED");
                        }}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        label="Clear hidden selections"
                        onPress={() =>
                          setSelected((old) =>
                            Object.fromEntries(
                              Object.entries(old).filter(([id]) =>
                                visible.some((r) => r.m.mappingId === id),
                              ),
                            ),
                          )
                        }
                      />
                    </View>
                  </>
                ) : null}
                <MatchingList>
                  {effectiveTarget
                    ? visible.map(
                        ({
                          m,
                          matches,
                          suggested,
                          collision,
                          alreadyLinked,
                        }) => {
                          const chosen = byId.get(selected[m.mappingId] ?? "");
                          const candidate = chosen ?? suggested;
                          const show = expanded === m.mappingId;
                          const current = byId.get(m.productId ?? "");
                          const searchTerm = normalize(manualQuery);
                          const available = manual
                            ? individualRelink && !searchTerm
                              ? []
                              : candidates
                                  .filter((x) => {
                                    if (x.productId === m.productId)
                                      return false;
                                    const links =
                                      linksByProduct.get(x.productId) ?? [];
                                    return normalize(
                                      [
                                        x.productName,
                                        x.sku ?? "",
                                        x.shortCode ?? "",
                                        ...(individualRelink
                                          ? links.map(
                                              (l) =>
                                                l.snapshot?.productName ?? "",
                                            )
                                          : []),
                                        ...links.map(sku),
                                      ].join(" "),
                                    ).includes(searchTerm);
                                  })
                                  .slice(0, 100)
                            : matches.map((x) => x.product);
                          const displayed = [
                            ...new Map(
                              [...available, ...(chosen ? [chosen] : [])].map(
                                (x) => [x.productId, x],
                              ),
                            ).values(),
                          ];
                          const side = {
                            name: productName(m),
                            sku: sku(m) || "Unavailable",
                            shortCode: m.snapshot?.shortCode ?? "",
                            category:
                              cats(m).join(", ") || "Category unavailable",
                            price: displayPrice(
                              m.snapshot?.unitPriceMinorSnapshot,
                              m.snapshot?.currencyCode,
                            ),
                            store: p.storeName,
                            catalog: sourceCatalogName,
                          };
                          return (
                            <MatchingRow
                              key={m.mappingId}
                              name={side.name}
                              detail={`${side.sku} · ${side.category} · ${side.price}`}
                              source={`${side.store} · ${side.catalog}`}
                              selected={!!chosen}
                              expanded={show}
                              onExpand={() => open(m.mappingId)}
                              onSelect={() => {
                                if (chosen) choose(m.mappingId, "");
                                else if (suggested)
                                  choose(m.mappingId, suggested.productId);
                                else if (!show) open(m.mappingId);
                              }}
                              current={
                                <>
                                  <Text color="textMuted" variant="bodySmall">
                                    Current link
                                  </Text>
                                  <Text>
                                    {current?.productName ?? "Linked product"}
                                  </Text>
                                  <Text color="textMuted" variant="bodySmall">
                                    {current?.catalogName ??
                                      p.catalogNames[
                                        current?.productCatalogId ?? ""
                                      ] ??
                                      "Catalog unavailable"}
                                  </Text>
                                  <Text color="textMuted" variant="bodySmall">
                                    {linkedStores(m.productId ?? "") ||
                                      "Store links unavailable"}
                                  </Text>
                                </>
                              }
                              status={
                                chosen
                                  ? `Link to: ${chosen.productName}`
                                  : alreadyLinked
                                    ? "Already linked — No change required"
                                    : suggested
                                      ? "1 suggested match"
                                      : matches.length
                                        ? `${matches.length} match(es) · Review required`
                                        : "No alternative match"
                              }
                              suggestion={
                                candidate
                                  ? `${productCatalogName(candidate)} · ${linkedStores(candidate.productId) || "No operational store link"}`
                                  : alreadyLinked
                                    ? linkedStores(m.productId ?? "")
                                    : "Keep existing link"
                              }
                            >
                              {collision ? (
                                <Text color="danger">
                                  More than one source product suggests this
                                  same target. Choose links individually.
                                </Text>
                              ) : null}
                              <View style={rowStyle}>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  label={
                                    manual
                                      ? "Show suggestions"
                                      : "Search another product"
                                  }
                                  onPress={() => {
                                    setManual(!manual);
                                    setManualQuery("");
                                  }}
                                />
                                <Button
                                  size="sm"
                                  variant="outline"
                                  label="Keep existing"
                                  onPress={() => choose(m.mappingId, "")}
                                />
                              </View>
                              {manual ? (
                                <Input
                                  value={manualQuery}
                                  onChangeText={setManualQuery}
                                  placeholder="Search by name or SKU"
                                />
                              ) : null}
                              {individualRelink && manual && !searchTerm ? (
                                <Text color="textMuted">
                                  Enter a product name or SKU to search.
                                </Text>
                              ) : null}
                              {individualRelink &&
                              manual &&
                              searchTerm &&
                              !available.length ? (
                                <Text color="textMuted">
                                  No matching eligible products.
                                </Text>
                              ) : null}
                              {displayed.map((x) => {
                                const ls =
                                  linksByProduct.get(x.productId) ?? [];
                                const match = matches.find(
                                  (v) => v.product.productId === x.productId,
                                );
                                return (
                                  <View
                                    key={x.productId}
                                    style={{
                                      padding: theme.spacing.sm,
                                      borderWidth: 1,
                                      borderColor: theme.colors.border,
                                      borderRadius: theme.radius.sm,
                                      gap: theme.spacing.xs,
                                    }}
                                  >
                                    {individualRelink ? (
                                      <>
                                        <Text variant="bodyStrong">
                                          {x.productName}
                                          {x.sku ? ` · ${x.sku}` : ""}
                                        </Text>
                                        <Text color="textMuted">
                                          Memgine catalog:{" "}
                                          {productCatalogName(x)}
                                        </Text>
                                      </>
                                    ) : null}
                                    {ls.length ? (
                                      ls.map((l) => (
                                        <ProductMatchComparison
                                          key={l.mappingId}
                                          source={side}
                                          target={{
                                            name:
                                              l.snapshot?.productName ||
                                              x.productName,
                                            sku: sku(l) || "Unavailable",
                                            shortCode: l.snapshot?.shortCode ?? x.shortCode ?? "",
                                            category:
                                              cats(l).join(", ") ||
                                              "Category unavailable",
                                            price: displayPrice(
                                              l.snapshot
                                                ?.unitPriceMinorSnapshot,
                                              l.snapshot?.currencyCode,
                                            ),
                                            store:
                                              p.storeNames[l.storeId ?? ""] ??
                                              "Store",
                                            catalog: productCatalogName(x),
                                          }}
                                        />
                                      ))
                                    ) : (
                                      <ProductMatchComparison
                                        source={side}
                                        target={{
                                          name: x.productName,
                                          sku: x.sku || "Unavailable",
                                          shortCode: x.shortCode ?? "",
                                          category:
                                            x.categoryName ||
                                            "Category unavailable",
                                          price: displayPrice(
                                            x.basePriceMinor,
                                            x.currencyCode,
                                          ),
                                          store: "No operational store link",
                                          catalog: productCatalogName(x),
                                        }}
                                      />
                                    )}
                                    {match ? (
                                      <Text
                                        color={
                                          match.reliable ? "primary" : "danger"
                                        }
                                      >
                                        {match.exactName
                                          ? "Same name"
                                          : "Name differs"}
                                        {match.sameSku
                                          ? " · Same SKU"
                                          : match.skuConflict
                                            ? " · SKU differs"
                                            : ""}
                                        {match.categoryConflict
                                          ? " · Category differs"
                                          : ""}
                                        {match.variantNeedsReview
                                          ? " · Verify variant"
                                          : ""}
                                        {match.nameConflict && match.exactName
                                          ? " · Other linked names differ"
                                          : ""}
                                        {match.storeCollision
                                          ? " · Already linked at this store"
                                          : ""}
                                      </Text>
                                    ) : (
                                      <Text color="textMuted">
                                        Manually selected candidate — verify
                                        product and variant.
                                      </Text>
                                    )}
                                    <Button
                                      size="sm"
                                      variant={
                                        chosen?.productId === x.productId
                                          ? "primary"
                                          : "outline"
                                      }
                                      label={
                                        chosen?.productId === x.productId
                                          ? "Selected"
                                          : "Use this product"
                                      }
                                      onPress={() =>
                                        choose(m.mappingId, x.productId)
                                      }
                                    />
                                  </View>
                                );
                              })}
                              {candidate ? (
                                <ProductMappingPreview
                                  key={candidate.productId}
                                  source={side}
                                  target={{
                                    name: candidate.productName,
                                    sku: candidate.sku || "",
                                    shortCode: candidate.shortCode ?? "",
                                    category: candidate.categoryName || "",
                                    price: "",
                                    store:
                                      linkedStores(candidate.productId) ||
                                      "No operational store link",
                                    catalog: productCatalogName(candidate),
                                  }}
                                  current={current?.productName}
                                />
                              ) : null}
                            </MatchingRow>
                          );
                        },
                      )
                    : null}
                  {effectiveTarget && !visible.length ? (
                    <Text color="textMuted">
                      No products match the current filters.
                    </Text>
                  ) : null}
                </MatchingList>
                <Button
                  label={
                    busy
                      ? "Preparing review…"
                      : `Review ${selection.length} Selected Links`
                  }
                  disabled={
                    busy ||
                    !selection.length ||
                    selection.length > 500 ||
                    !apiTargetCatalogId
                  }
                  onPress={() => void getPreview()}
                />
              </>
            ) : null}
          </>
        )}
      </View>
    </Modal>
  );
}
