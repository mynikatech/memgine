import { useEffect, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import { useRouter } from "expo-router";
import { APP_ROUTES } from "@/src/constants/navigation";
import { Ionicons } from "@expo/vector-icons";
import { Badge, Button, Card, Image, Text } from "@/src/ui";
import { useTheme } from "@/src/providers";
import type {
  OrganizationProduct,
  OrganizationCommerceProductMapping,
  OrganizationCommerceProductSnapshot,
} from "@/src/data/api/organization-product-api";

import {
  productDetailsApi,
  type ProductDetailsRead,
  type ProductUsageKind,
} from "@/src/data/api/product-details-api";

type Props = {
  product: OrganizationProduct;
  snapshot?: OrganizationCommerceProductSnapshot | null;
  category: string;
  catalog: string;
  links: OrganizationCommerceProductMapping[];
  verified: boolean;
  loading: boolean;
  error?: string;
  storeName: (id: string) => string;
  catalogName: (link: OrganizationCommerceProductMapping) => string;
  imageUri?: string | null;
  onBack: () => void;
  onRetry: () => void;
  onImage: () => void;
  imageBusy: boolean;
  onRelink?: () => void;
  relinkBusy: boolean;
  relinkError?: string;
  onEdit?: () => void;
  onResolve?: () => void;
  mappingStatus: string;
  onRefreshMapping?: (mappingId: string) => void;
  refreshBusy?: boolean;
  refreshingMappingId?: string;
  refreshSuccess?: string;
  removalBusy?: boolean;
  onRemoveMapping?: (mappingId: string) => void;
};
type IconName = React.ComponentProps<typeof Ionicons>["name"];
const usage: { label: ProductUsageKind; icon: IconName }[] = [
  { label: "Benefits", icon: "gift-outline" },
  { label: "Offers", icon: "pricetag-outline" },
  { label: "Memberships", icon: "people-outline" },
  { label: "Orders", icon: "bag-handle-outline" },
  { label: "Redemptions", icon: "ticket-outline" },
  { label: "Transactions", icon: "receipt-outline" },
];
// Only use existing Org Admin destinations. Orders belongs to the Counter
// workspace and must not be opened implicitly from an Org Admin screen.
function usageDestination(
  kind: ProductUsageKind,
  org: string,
): string | undefined {
  if (!org) return undefined;
  switch (kind) {
    case "Benefits":
      return APP_ROUTES.orgAdmin.benefits(org);
    case "Offers":
      return APP_ROUTES.orgAdmin.offers(org);
    case "Memberships":
      return APP_ROUTES.orgAdmin.memberships(org);
    case "Redemptions":
      return APP_ROUTES.orgAdmin.redemptions(org);
    case "Transactions":
      return APP_ROUTES.orgAdmin.transactions(org);
    case "Orders":
      return undefined;
  }
}
function ProductPicture({ uri, size }: { uri?: string | null; size: number }) {
  const theme = useTheme();
  const [failedUri, setFailedUri] = useState<string | null>(null);
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: theme.radius.md,
        backgroundColor: theme.colors.primarySoft,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
      }}
    >
      {uri && failedUri !== uri ? (
        <Image
          source={{ uri }}
          resizeMode="cover"
          style={{ width: "100%", height: "100%" }}
          onError={() => setFailedUri(uri)}
        />
      ) : (
        <Ionicons
          name="cube-outline"
          size={Math.round(size / 2)}
          color={theme.colors.primary}
        />
      )}
    </View>
  );
}
function price(minor?: number | null, currency?: string | null) {
  return minor == null || !currency
    ? "Price unavailable"
    : `${currency} ${(minor / 100).toFixed(2)}`;
}
function Panel({
  title,
  icon,
  children,
}: {
  title: string;
  icon: IconName;
  children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <Card padding="md" style={{ flex: 1, minWidth: 0, gap: theme.spacing.sm }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: theme.spacing.sm,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          paddingBottom: theme.spacing.sm,
        }}
      >
        <Ionicons name={icon} size={23} color={theme.colors.primary} />
        <Text variant="title">{title}</Text>
      </View>
      {children}
    </Card>
  );
}
export default function ProductDetailsDashboard(p: Props) {
  const theme = useTheme();
  const router = useRouter();
  const { width, height } = useWindowDimensions();
  const wide = width >= 1100;
  const [read, setRead] = useState<{
    key: string;
    data?: ProductDetailsRead;
    error?: boolean;
  } | null>(null);
  const [retry, setRetry] = useState(0);
  const [expandedUsage, setExpandedUsage] = useState<ProductUsageKind | null>(
    null,
  );
  const [showHistory, setShowHistory] = useState(false);
  const [showUsageHelp, setShowUsageHelp] = useState(false);
  const [expandedPrevious, setExpandedPrevious] = useState<string | null>(null);
  const productKey = `${p.product.organizationId}:${p.product.productId}`;
  const linksKey = p.links
    .map((l) => `${l.mappingId}:${l.productId}`)
    .sort()
    .join("|");
  useEffect(() => {
    setExpandedUsage(null);
    setShowHistory(false);
    setExpandedPrevious(null);
    setShowUsageHelp(false);
  }, [productKey]);
  useEffect(() => {
    let cancelled = false;
    setRead(null);
    if (p.loading || !p.product.organizationId || !p.product.productId) return;
    void (async () => {
      try {
        const result = await productDetailsApi.read(
          p.product.organizationId,
          p.product.productId,
        );
        if (!cancelled)
          setRead(
            result.success
              ? { key: productKey, data: result.data }
              : { key: productKey, error: true },
          );
      } catch {
        if (!cancelled) setRead({ key: productKey, error: true });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    productKey,
    p.product.organizationId,
    p.product.productId,
    p.loading,
    linksKey,
    retry,
  ]);
  const currentRead = read?.key === productKey ? read : null;
  const data = currentRead?.data;
  const dataMessage = currentRead?.error
    ? "Details are currently unavailable."
    : "Loading details…";
  const historyItems = data?.history ?? [];
  const storeLinks = p.links.filter((l) => !!l.storeId);
  const stores = [
    ...new Map(
      storeLinks.map((l) => [
        l.storeId!,
        storeLinks.filter((m) => m.storeId === l.storeId),
      ]),
    ).entries(),
  ];
  const activeStoreCount = stores.filter(([, ls]) =>
    ls.some((l) => l.active && l.snapshot?.active === true),
  ).length;
  const availability = p.loading
    ? "Checking store links…"
    : !p.verified
      ? "Store availability not verified"
      : activeStoreCount
        ? `Available in ${activeStoreCount} store${activeStoreCount === 1 ? "" : "s"}`
        : "Not currently available in a linked store";
  const sku = p.snapshot?.externalSku || p.product.sku || "Unavailable";
  const shownPrice = p.snapshot
    ? price(p.snapshot.unitPriceMinorSnapshot, p.snapshot.currencyCode)
    : price(p.product.basePriceMinor, p.product.currencyCode);
  const name = p.snapshot?.productName || p.product.productName;
  const statusKnown = !!p.snapshot || p.product.versionNo > 0;
  const active = p.snapshot ? p.snapshot.active : p.product.active;
  const row = (label: string, value: ReactNode) => (
    <View
      key={label}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: theme.spacing.sm,
        borderBottomWidth: 1,
        borderColor: theme.colors.border,
        paddingVertical: theme.spacing.xs,
      }}
    >
      <View style={{ flex: 1 }}>
        <Text color="textMuted">{label}</Text>
      </View>
      <View style={{ flex: 1.2 }}>
        {typeof value === "string" ? <Text>{value}</Text> : value}
      </View>
    </View>
  );
  const renderHistoryEvent = (event: ProductDetailsRead["history"][number]) => (
    <View
      key={event.id}
      style={{
        flexDirection: "row",
        gap: theme.spacing.sm,
        paddingVertical: theme.spacing.xs,
      }}
    >
      <Ionicons name="ellipse" size={11} color={theme.colors.primary} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text>
          {event.kind === "CREATED"
            ? "Memgine product created"
            : event.kind === "LINKED"
              ? `${event.storeId ? p.storeName(event.storeId) : "Organization"}: Mapping added`
              : event.kind === "REMOVED"
                ? `${event.storeId ? p.storeName(event.storeId) : "Organization"}: Mapping removed`
                : `${event.storeId ? p.storeName(event.storeId) : "Organization"}: ${event.oldName ?? "Previous product"} → ${event.newName}`}
        </Text>
        {event.catalogName ? (
          <Text color="textMuted" variant="bodySmall">
            {event.catalogName}
          </Text>
        ) : null}
        <Text color="textMuted" variant="bodySmall">
          {event.at}
        </Text>
      </View>
    </View>
  );
  return (
    <View style={{ gap: theme.spacing.md }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: theme.spacing.sm,
        }}
      >
        <Button
          label="Back to Products"
          size="sm"
          variant="outline"
          onPress={p.onBack}
        />
        <Text color="textMuted">/ Product Details</Text>
      </View>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: theme.spacing.sm,
        }}
      >
        <Text variant="h1">Product Details</Text>
        {p.onRelink ? (
          <Button
            label={p.relinkBusy ? "Loading…" : "Change Product Link"}
            variant="outline"
            disabled={p.relinkBusy}
            onPress={p.onRelink}
          />
        ) : null}
      </View>
      <Card
        padding="md"
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: theme.spacing.md,
          flexWrap: "wrap",
        }}
      >
        <ProductPicture uri={p.imageUri} size={72} />
        <View style={{ flex: 1, minWidth: 150, gap: theme.spacing.xs }}>
          <Text variant="title">{name}</Text>
          <Text color="textMuted">
            {p.category} · {shownPrice}
          </Text>
          <Text
            color={p.verified && activeStoreCount > 0 ? "success" : "textMuted"}
          >
            {availability}
          </Text>
        </View>
        <Button
          label="Manage image"
          size="sm"
          variant="outline"
          disabled={p.imageBusy}
          onPress={p.onImage}
        />
      </Card>
      {p.refreshSuccess ? (
        <Text color="success" variant="bodySmall">
          {p.refreshSuccess}
        </Text>
      ) : null}
      {p.error || p.relinkError ? (
        <Card padding="sm" style={{ gap: theme.spacing.xs }}>
          <Text color="danger">{p.error || p.relinkError}</Text>
          {p.error ? (
            <Button
              label="Retry details"
              size="sm"
              variant="outline"
              onPress={p.onRetry}
            />
          ) : null}
        </Card>
      ) : null}
      <View
        style={{
          flexDirection: wide ? "row" : "column",
          gap: theme.spacing.md,
          alignItems: "stretch",
        }}
      >
        <Panel title="Product Mapping" icon="git-network-outline">
          <View
            style={{
              alignItems: "center",
              gap: theme.spacing.xs,
              paddingVertical: theme.spacing.sm,
            }}
          >
            <ProductPicture uri={p.imageUri} size={56} />
            <Text variant="bodyStrong">{p.product.productName}</Text>
            <Text color="textMuted">{p.catalog}</Text>
            {stores.length ? (
              <View
                style={{
                  width: 2,
                  height: 18,
                  backgroundColor: theme.colors.primary,
                  marginBottom: -theme.spacing.xs,
                }}
              />
            ) : null}
            {stores.length ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={stores.length > 3}
                style={{ maxWidth: "100%" }}
                contentContainerStyle={{
                  flexGrow: 1,
                  justifyContent: "center",
                }}
              >
                <View
                  style={{ flexDirection: "row", justifyContent: "center" }}
                >
                  {stores.map(([id, ls], index) => (
                    <View
                      key={id}
                      style={{
                        width: Math.max(
                          105,
                          Math.min(
                            220,
                            (width - 100) /
                              (wide ? 2 : 1) /
                              Math.min(stores.length, 3),
                          ),
                        ),
                        alignItems: "center",
                        gap: theme.spacing.xs,
                      }}
                    >
                      <View
                        style={{
                          height: 18,
                          width: "100%",
                          position: "relative",
                        }}
                      >
                        {stores.length > 1 && index > 0 ? (
                          <View
                            style={{
                              position: "absolute",
                              left: 0,
                              right: "50%",
                              top: 0,
                              height: 2,
                              backgroundColor: theme.colors.primary,
                            }}
                          />
                        ) : null}
                        {stores.length > 1 && index < stores.length - 1 ? (
                          <View
                            style={{
                              position: "absolute",
                              left: "50%",
                              right: 0,
                              top: 0,
                              height: 2,
                              backgroundColor: theme.colors.primary,
                            }}
                          />
                        ) : null}
                        <View
                          style={{
                            position: "absolute",
                            left: "50%",
                            top: 0,
                            bottom: 0,
                            width: 2,
                            backgroundColor: theme.colors.primary,
                          }}
                        />
                      </View>
                      <Ionicons
                        name="storefront-outline"
                        size={27}
                        color={theme.colors.primary}
                      />
                      <Text
                        variant="bodyStrong"
                        style={{ textAlign: "center" }}
                      >
                        {p.storeName(id)}
                      </Text>
                      {ls.map((l) => (
                        <View
                          key={l.mappingId}
                          style={{ alignItems: "center", gap: 2 }}
                        >
                          <Text
                            color="textMuted"
                            variant="bodySmall"
                            style={{ textAlign: "center" }}
                          >
                            {p.catalogName(l)}
                          </Text>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 4,
                            }}
                          >
                            <Text>
                              {l.snapshot
                                ? price(
                                    l.snapshot.unitPriceMinorSnapshot,
                                    l.snapshot.currencyCode,
                                  )
                                : "Price unavailable"}
                            </Text>
                            {p.verified && l.active && p.onRefreshMapping ? (
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={`Refresh ${name} from POS at ${p.storeName(id)}, ${p.catalogName(l)}`}
                                disabled={
                                  p.refreshBusy || p.removalBusy || p.loading
                                }
                                onPress={() =>
                                  p.onRefreshMapping?.(l.mappingId)
                                }
                                style={{
                                  minWidth: 32,
                                  minHeight: 40,
                                  alignItems: "center",
                                  justifyContent: "center",
                                }}
                              >
                                {p.refreshingMappingId === l.mappingId ? (
                                  <ActivityIndicator
                                    size="small"
                                    color={theme.colors.primary}
                                  />
                                ) : (
                                  <Ionicons
                                    name="refresh-outline"
                                    size={18}
                                    color={
                                      p.refreshBusy
                                        ? theme.colors.textMuted
                                        : theme.colors.primary
                                    }
                                  />
                                )}
                              </Pressable>
                            ) : null}
                            {p.verified && p.onRemoveMapping ? (
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={`Remove mapping for ${name} at ${p.storeName(id)}, ${p.catalogName(l)}`}
                                disabled={
                                  p.removalBusy ||
                                  p.refreshBusy ||
                                  p.loading ||
                                  p.relinkBusy
                                }
                                onPress={() => p.onRemoveMapping?.(l.mappingId)}
                                style={{
                                  minWidth: 32,
                                  minHeight: 40,
                                  alignItems: "center",
                                  justifyContent: "center",
                                }}
                              >
                                <Ionicons
                                  name="unlink-outline"
                                  size={18}
                                  color={
                                    p.removalBusy
                                      ? theme.colors.textMuted
                                      : theme.colors.primary
                                  }
                                />
                              </Pressable>
                            ) : null}
                          </View>
                          {!l.active ? (
                            <Text color="textMuted" variant="bodySmall">
                              Inactive mapping
                            </Text>
                          ) : l.snapshot?.active !== true ? (
                            <Text color="textMuted" variant="bodySmall">
                              {l.snapshot?.active === false
                                ? "Not available"
                                : "Availability unknown"}
                            </Text>
                          ) : null}
                        </View>
                      ))}
                    </View>
                  ))}
                </View>
              </ScrollView>
            ) : (
              <Text color="textMuted">
                {p.loading
                  ? "Loading linked stores…"
                  : p.verified
                    ? "No linked stores."
                    : "Store links unavailable."}
              </Text>
            )}
          </View>
          {p.verified && stores.length > 0 && p.onRemoveMapping ? (
            <Text color="textMuted" variant="bodySmall">
              Use the unlink icon to remove an individual Store mapping. The
              product and other Store mappings are retained.
            </Text>
          ) : null}
          {!p.loading && !p.verified && stores.length > 0 ? (
            <Text color="warning">
              Current store links could not be confirmed.
            </Text>
          ) : null}

          {p.onResolve ? (
            <Button
              label="Resolve Conflicting External Links"
              variant="outline"
              size="sm"
              onPress={p.onResolve}
            />
          ) : null}
          {!p.onRelink ? (
            <Text color="textMuted" variant="bodySmall">
              To change a link, select a store with a linked product and another
              available catalog.
            </Text>
          ) : null}
        </Panel>
        <Panel title="Used In" icon="layers-outline">
          {usage.map((u) => {
            const item = data?.usage[u.label];
            const open = expandedUsage === u.label;
            const hasRecords = !!item && item.count > 0;
            const destination = usageDestination(
              u.label,
              p.product.organizationId,
            );
            return (
              <View key={u.label}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: theme.spacing.sm,
                    borderBottomWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <Pressable
                    accessibilityRole={
                      destination && hasRecords ? "link" : "button"
                    }
                    accessibilityLabel={
                      destination && hasRecords
                        ? `Open ${u.label} screen`
                        : `View ${u.label} records`
                    }
                    accessibilityState={{ disabled: !hasRecords }}
                    disabled={!hasRecords}
                    onPress={() => {
                      if (destination) router.push(destination as never);
                      else setExpandedUsage(open ? null : u.label);
                    }}
                    style={{
                      flex: 1,
                      minHeight: 40,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: theme.spacing.sm,
                    }}
                  >
                    <Ionicons
                      name={u.icon}
                      size={21}
                      color={theme.colors.primary}
                    />
                    <Text
                      color={destination && hasRecords ? "primary" : "text"}
                      style={
                        destination && hasRecords
                          ? { textDecorationLine: "underline" }
                          : undefined
                      }
                    >
                      {u.label}
                    </Text>
                    {destination && hasRecords ? (
                      <Ionicons
                        name="open-outline"
                        size={14}
                        color={theme.colors.primary}
                      />
                    ) : null}
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`View ${item?.count ?? 0} associated ${u.label.toLowerCase()} records`}
                    accessibilityState={{
                      expanded: open,
                      disabled: !hasRecords,
                    }}
                    disabled={!hasRecords}
                    onPress={() => setExpandedUsage(open ? null : u.label)}
                    style={{
                      minHeight: 40,
                      minWidth: 54,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "flex-end",
                      gap: theme.spacing.xs,
                    }}
                  >
                    <Text
                      variant="bodyStrong"
                      color={item ? "text" : "textMuted"}
                    >
                      {item?.count ?? "—"}
                    </Text>
                    {hasRecords ? (
                      <Ionicons
                        name={open ? "chevron-up" : "chevron-down"}
                        size={18}
                        color={theme.colors.textMuted}
                      />
                    ) : null}
                  </Pressable>
                </View>
                {open && hasRecords && item ? (
                  <View
                    style={{
                      gap: theme.spacing.xs,
                      padding: theme.spacing.sm,
                      backgroundColor: theme.colors.surfaceAlt,
                      borderRadius: theme.radius.md,
                    }}
                  >
                    {item.items.map((record) => (
                      <View
                        key={record.id}
                        style={{ paddingVertical: theme.spacing.xs }}
                      >
                        <Text>{record.label}</Text>
                        {record.detail ? (
                          <Text color="textMuted" variant="bodySmall">
                            {record.detail}
                          </Text>
                        ) : null}
                      </View>
                    ))}
                    {item.count > item.items.length ? (
                      <Text color="textMuted" variant="bodySmall">
                        Showing {item.items.length} of {item.count} records.
                      </Text>
                    ) : null}
                    {destination ? (
                      <View style={{ alignItems: "flex-start" }}>
                        <Button
                          label={`Open ${u.label}`}
                          size="sm"
                          variant="ghost"
                          onPress={() => router.push(destination as never)}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
          {data ? (
            <View style={{ gap: theme.spacing.xs }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="About product usage"
                accessibilityState={{ expanded: showUsageHelp }}
                onPress={() => setShowUsageHelp((v) => !v)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: theme.spacing.xs,
                  alignSelf: "flex-start",
                  paddingVertical: theme.spacing.xs,
                }}
              >
                <Ionicons
                  name="information-circle-outline"
                  size={17}
                  color={theme.colors.primary}
                />
                <Text color="primary" variant="bodySmall">
                  About these counts
                </Text>
              </Pressable>
              {showUsageHelp ? (
                <Text color="textMuted" variant="bodySmall">
                  Includes product associations and recorded activity.
                  Redemptions count completed requests. Some older activity may
                  not be included. Select a count to view related records.
                </Text>
              ) : null}
            </View>
          ) : (
            <>
              <Text color="textMuted" variant="bodySmall">
                {dataMessage}
              </Text>
              {currentRead?.error ? (
                <Button
                  label="Retry"
                  size="sm"
                  variant="outline"
                  onPress={() => setRetry((v) => v + 1)}
                />
              ) : null}
            </>
          )}
        </Panel>
      </View>
      <View
        style={{
          flexDirection: wide ? "row" : "column",
          gap: theme.spacing.md,
          alignItems: "stretch",
        }}
      >
        <Panel title="Product Information" icon="information-circle-outline">
          {row("Category", p.category)}
          {row("Catalog", p.catalog)}
          {row("SKU", sku)}
          {row("Price", shownPrice)}
          {row(
            "Status",
            <Badge
              label={
                statusKnown ? (active ? "Active" : "Inactive") : "Unavailable"
              }
              tone={statusKnown && active ? "success" : "neutral"}
            />,
          )}
          {p.onEdit ? (
            <Button
              label="Edit Product"
              variant="outline"
              size="sm"
              onPress={p.onEdit}
            />
          ) : null}
        </Panel>
        <Panel title="Link History" icon="time-outline">
          {!data ? (
            <Text color="textMuted">{dataMessage}</Text>
          ) : historyItems.length === 0 ? (
            <Text color="textMuted">No product link changes recorded.</Text>
          ) : (
            <>
              {historyItems.slice(0, 2).map(renderHistoryEvent)}
              {historyItems.length > 2 ? (
                <Button
                  label={`View all history (${data.historyCount})`}
                  variant="outline"
                  size="sm"
                  onPress={() => setShowHistory(true)}
                />
              ) : null}
            </>
          )}
        </Panel>
      </View>
      <Panel title="Previously Linked Memgine Products" icon="layers-outline">
        {!data ? (
          <Text color="textMuted">{dataMessage}</Text>
        ) : data.previous.length === 0 ? (
          <Text color="textMuted">
            No other Memgine products were previously linked.
          </Text>
        ) : (
          data.previous.map((item) => (
            <View
              key={item.id}
              style={{
                gap: theme.spacing.xs,
                borderBottomWidth: 1,
                borderColor: theme.colors.border,
                paddingVertical: theme.spacing.xs,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: theme.spacing.sm,
                }}
              >
                <Ionicons
                  name="cube-outline"
                  size={25}
                  color={theme.colors.primary}
                />
                <View style={{ flex: 1 }}>
                  <Text variant="bodyStrong">{item.name}</Text>
                  <Text color="textMuted">
                    {item.catalog || "Catalog unavailable"} · Retained
                  </Text>
                </View>
                <Button
                  label={expandedPrevious === item.id ? "Hide" : "View"}
                  size="sm"
                  variant="outline"
                  onPress={() =>
                    setExpandedPrevious(
                      expandedPrevious === item.id ? null : item.id,
                    )
                  }
                />
              </View>
              {expandedPrevious === item.id ? (
                <View
                  style={{
                    gap: theme.spacing.xs,
                    padding: theme.spacing.sm,
                    backgroundColor: theme.colors.surfaceAlt,
                  }}
                >
                  {row("SKU", item.sku || "Unavailable")}
                  {row(
                    "Status",
                    <Badge
                      label={item.active ? "Active" : "Inactive"}
                      tone={item.active ? "success" : "neutral"}
                    />,
                  )}
                </View>
              ) : null}
            </View>
          ))
        )}
        {data && data.previousCount > data.previous.length ? (
          <Text color="textMuted">
            Showing {data.previous.length} of {data.previousCount} retained
            products.
          </Text>
        ) : null}
      </Panel>
      <Modal
        visible={showHistory && !!data}
        transparent
        animationType="fade"
        onRequestClose={() => setShowHistory(false)}
      >
        <View
          style={{
            flex: 1,
            backgroundColor: "rgba(0,0,0,0.45)",
            justifyContent: "center",
            alignItems: "center",
            padding: theme.spacing.md,
          }}
        >
          <View
            accessibilityViewIsModal
            style={{ width: "100%", maxWidth: 640, maxHeight: height * 0.85 }}
          >
            <Card padding="md" style={{ gap: theme.spacing.sm }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: theme.spacing.sm,
                }}
              >
                <View style={{ flex: 1 }}>
                  <Text variant="title">Link History</Text>
                  <Text color="textMuted" variant="bodySmall">
                    {p.product.productName} · {data?.historyCount ?? 0} events
                  </Text>
                </View>
                <Button
                  label="Close"
                  size="sm"
                  variant="outline"
                  onPress={() => setShowHistory(false)}
                />
              </View>
              <ScrollView
                style={{ maxHeight: Math.max(80, height * 0.6) }}
                contentContainerStyle={{ gap: theme.spacing.xs }}
              >
                {historyItems.map(renderHistoryEvent)}
              </ScrollView>
              {data && data.historyCount > historyItems.length ? (
                <Text color="textMuted" variant="bodySmall">
                  Showing latest {historyItems.length} of {data.historyCount}{" "}
                  events.
                </Text>
              ) : null}
            </Card>
          </View>
        </View>
      </Modal>
    </View>
  );
}
