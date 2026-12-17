import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  Platform,
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
} from "react-native";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import * as XLSX from "xlsx";
import {
  Button,
  Checkbox,
  Input,
  Modal,
  ReferenceSelect,
  Text,
} from "@/src/ui";
import { useBusiness, useTheme } from "@/src/providers";
import { getEntityStatusSnapshot } from "@/src/core/services/entity-status-snapshot";
import type { IntegrationConfiguration, Store } from "@/src/core";
import { apis } from "@/src/data/data-registry";
import { APP_ROUTES } from "@/src/constants/navigation";
import { Ionicons } from "@expo/vector-icons";
import {
  MatchingRow,
  MatchingFilters,
  MatchingList,
} from "@/src/ui/admin/ProductMatchingScreen";
import {
  ProductMatchComparison,
  ProductMappingPreview,
} from "@/src/ui/admin/ProductMatchComparison";
import { ProductMatchingReview } from "@/src/ui/admin/ProductMatchingReview";
import ProductDetailsDashboard from "@/src/ui/admin/ProductDetailsDashboard";
import BulkProductRelink from "@/src/ui/admin/BulkProductRelink";
import CatalogLifecyclePanel from "@/src/ui/admin/CatalogLifecyclePanel";
import { classifyProductMatch } from "@/src/ui/admin/product-link-matching";
import { reviewedCatalogApply } from "@/src/data/api/commerce-manual-relink-api";

import {
  pickBrandingAsset,
  type PickedBrandingAsset,
} from "@/src/core/brandingAssetPicker";

import { brandingAssetApi } from "@/src/data/api/branding-asset-api";

import { resolveAssetUrl } from "@/src/data/api/asset-url";

import type { OrganizationProductImage } from "@/src/data/api/organization-product-api";
import {
  organizationProductApi,
  type OrganizationProduct,
  type OrganizationProductCatalog,
  type OrganizationCommerceProductMapping,
  type ProductImportPreview,
  type ProductImportRow,
  type CommerceCatalogSyncPreview,
  type CommerceCatalogSyncPreviewRow,
  type CommerceCatalogCategoryCorrespondence,
  type CommerceCatalogSyncExternalCategory,
} from "@/src/data/api/organization-product-api";
import { catalogScopedProductsApi } from "@/src/data/api/catalog-scoped-products-api";
import { CommerceStoreCatalogSourceApi } from "@/src/data/api/commerce-store-catalog-source-api";
import { organizationPoyntOperationalApi } from "@/src/data/api/platform-poynt-payment-api";
type ProductSection = "PRODUCTS" | "MAPPINGS" | "SYNCHRONIZATION";

type MappingRemovalTarget = {
  organizationId: string;
  mappingId: string;
  productId: string;
  productName: string;
  storeId: string;
  integrationId: string;
  externalCatalogId: string;
  productCatalogId: string;
  externalProductId: string;
  externalVariantId: string | null;
  previewId?: string;
  sourceMissing?: boolean;
};

type CatalogMaintenanceContext = {
  key: string;
  storeId: string;
  integrationConfigurationId?: string | null;
  integrationName?: string | null;
  provider?: string | null;
  externalCatalogId?: string | null;
  externalCatalogName?: string | null;
  productCatalogId?: string | null;
  catalogName?: string | null;
  available: boolean;
  canSynchronize: boolean;
  reason?: string;
};

type ProductMappingHealth = {
  label:
    | "Linked to Business System"
    | "Not linked"
    | "Needs attention"
    | "Not applicable";
  detail?: string;
  scope?: "STORE" | "ORGANIZATION";
  effectiveMappings?: OrganizationCommerceProductMapping[];
};

// Keep legacy product actions available in code for future manual catalog workflows.
const showLegacyProductActions = false;

const emptyProduct = {
  productCode: "",
  productName: "",
  description: "",
  sku: "",
  basePriceMinor: "",
  currencyCode: "CAD",
  externalProductId: "",
};
const emptyCatalog = {
  catalogName: "",
  source: "MANUAL" as "MANUAL" | "INTEGRATION",
  integrationConfigurationId: "",
  externalCatalogId: "",
  active: true,
};
const productImportTemplateFileName = "Memgine_Product_Import_Template.xlsx";
const productImportHeaders = [
  "Memgine Product ID",
  "External Product ID",
  "Product Code",
  "Product Name",
  "SKU",
  "UPC",
  "Description",
  "Category External ID",
  "Category Name",
  "Base Price",
  "Currency",
  "Active",
];
const productImportColumnWidths = [
  24, 24, 20, 30, 20, 20, 36, 26, 24, 14, 12, 12,
];
function string(value: unknown): string {
  return value == null ? "" : String(value).trim();
}
// StoreApi normalizes storeStatusId to the underlying reference Status ID.
// Unknown or disabled statuses are not operational.
function isActiveProductStore(store: Store): boolean {
  if (store.isDeleted) return false;
  try {
    return getEntityStatusSnapshot().statuses.some(
      (status) =>
        status.id === store.storeStatusId &&
        status.isActive &&
        status.statusName.trim().toLowerCase() === "active",
    );
  } catch {
    return false;
  }
}

function moneyToMinor(value: unknown): number {
  const amount = Number(String(value ?? "").replace(/[$,]/g, ""));
  return Number.isFinite(amount) ? Math.round(amount * 100) : NaN;
}

export default function OrgAdminProducts() {
  const { organizationId: routeOrganizationId } = useLocalSearchParams<{
    organizationId: string;
  }>();
  const { organization } = useBusiness();
  const org = routeOrganizationId ?? organization?.id ?? "";
  const router = useRouter();
  const theme = useTheme();
  const { height: viewportHeight, width: viewportWidth } =
    useWindowDimensions();
  const syncModalWidth =
    Platform.OS === "web"
      ? Math.min(1400, Math.floor(viewportWidth * 0.92))
      : viewportWidth;
  const [catalogs, setCatalogs] = useState<OrganizationProductCatalog[]>([]);
  const [integrations, setIntegrations] = useState<IntegrationConfiguration[]>(
    [],
  );
  const [stores, setStores] = useState<Store[]>([]);

  const [selectedStoreId, setSelectedStoreId] = useState("");
  const [maintenanceContexts, setMaintenanceContexts] = useState<
    CatalogMaintenanceContext[]
  >([]);
  const [selectedMaintenanceContextKey, setSelectedMaintenanceContextKey] =
    useState("");
  const [selectedManualCatalogId, setSelectedManualCatalogId] = useState("");
  const [runtimeCatalogIntegrationId, setRuntimeCatalogIntegrationId] =
    useState<string | null>(null);
  const [runtimeExternalCatalogId, setRuntimeExternalCatalogId] = useState<
    string | null
  >(null);
  const [runtimeCatalogName, setRuntimeCatalogName] = useState<string | null>(
    null,
  );
  const [maintenanceLoading, setMaintenanceLoading] = useState(false);
  const [maintenanceError, setMaintenanceError] = useState<string>();
  const [activeSection, setActiveSection] =
    useState<ProductSection>("PRODUCTS");
  // Selected catalog only: no organization-wide Product preload.
  const [products, setProducts] = useState<OrganizationProduct[]>([]);
  const [previewCandidates, setPreviewCandidates] = useState<
    OrganizationProduct[]
  >([]);
  const [previewCandidatesLoading, setPreviewCandidatesLoading] =
    useState(false);
  const [previewCandidateSearch, setPreviewCandidateSearch] = useState("");
  const [previewCandidatesError, setPreviewCandidatesError] =
    useState<string>();
  const [productsRefreshToken, setProductsRefreshToken] = useState(0);
  const [productImages, setProductImages] = useState<
    Record<string, OrganizationProductImage>
  >({});

  const [productImagesLoading, setProductImagesLoading] = useState(true);

  const [productImagesError, setProductImagesError] = useState<string>();

  const [imageProduct, setImageProduct] = useState<OrganizationProduct | null>(
    null,
  );

  const [editingProductImage, setEditingProductImage] =
    useState<OrganizationProductImage | null>(null);

  const [pendingProductImage, setPendingProductImage] =
    useState<PickedBrandingAsset>();

  const [removeProductImage, setRemoveProductImage] = useState(false);

  const [productImageBusy, setProductImageBusy] = useState(false);

  const [productImageError, setProductImageError] = useState<string>();
  const [scopedProducts, setScopedProducts] = useState<OrganizationProduct[]>(
    [],
  );
  const [scopedProductsLoading, setScopedProductsLoading] = useState(false);
  const [mappings, setMappings] = useState<
    OrganizationCommerceProductMapping[]
  >([]);
  const [error, setError] = useState<string>();
  const [successMessage, setSuccessMessage] = useState<string>();
  const [refreshingProductId, setRefreshingProductId] = useState<string>();
  const [refreshingMappingId, setRefreshingMappingId] = useState<string>();
  const refreshInFlight = useRef(false);
  const [mappingRemoval, setMappingRemoval] =
    useState<MappingRemovalTarget | null>(null);
  const [mappingRemovalBusy, setMappingRemovalBusy] = useState(false);
  const [mappingRemovalError, setMappingRemovalError] = useState<string>();
  const removalInFlight = useRef(false);
  const refreshOrg = useRef(org);
  refreshOrg.current = org;
  useEffect(() => {
    setMappingRemoval(null);
    setMappingRemovalError(undefined);
  }, [org]);
  const [loading, setLoading] = useState(true);
  const [product, setProduct] = useState<any>(emptyProduct);
  const [editing, setEditing] = useState<OrganizationProduct | null>(null);
  const [catalogId, setCatalogId] = useState("");
  const [showProduct, setShowProduct] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showCatalog, setShowCatalog] = useState(false);
  const [catalogEditing, setCatalogEditing] =
    useState<OrganizationProductCatalog | null>(null);
  const [catalogSetupContext, setCatalogSetupContext] =
    useState<CatalogMaintenanceContext | null>(null);
  const [catalogManualOnly, setCatalogManualOnly] = useState(false);
  const [catalog, setCatalog] = useState<any>(emptyCatalog);
  const [savingCatalog, setSavingCatalog] = useState(false);
  const [mappingProduct, setMappingProduct] =
    useState<OrganizationProduct | null>(null);
  const [selectedMappingId, setSelectedMappingId] = useState("");
  const [productSearch, setProductSearch] = useState("");
  const [mappingSearch, setMappingSearch] = useState("");
  const [mappingFilter, setMappingFilter] = useState("ALL");
  const [mappingDashboard, setMappingDashboard] = useState<{
    products: OrganizationProduct[];
    links: OrganizationCommerceProductMapping[];
    scopeKey: string;
  } | null>(null);
  const [mappingDashboardError, setMappingDashboardError] = useState(false);
  const [syncExpandedRow, setSyncExpandedRow] = useState("");
  const [syncReview, setSyncReview] = useState(false);
  const [syncHelp, setSyncHelp] = useState(false);
  const [bulkRelinkLoading, setBulkRelinkLoading] = useState(false);
  const bulkRelinkInFlight = useRef(false);
  const [bulkRelinkContext, setBulkRelinkContext] = useState<{
    scope: {
      organizationId: string;
      storeId: string;
      integrationConfigurationId: string;
      externalCatalogId: string;
    };
    focusMappingId?: string;
    sourceCatalogId: string;
    eligibleCatalogIds: string[];
    products: OrganizationProduct[];
    sourceMappings: OrganizationCommerceProductMapping[];
    allMappings: OrganizationCommerceProductMapping[];
    operationalIds: Set<string>;
    operationalMappingIds: Set<string>;
    operationalStoreIds: Map<string, Set<string>>;
  } | null>(null);

  const [detailProduct, setDetailProduct] =
    useState<OrganizationProduct | null>(null);
  const [detailMappingId, setDetailMappingId] = useState<string | undefined>();
  const [detailData, setDetailData] = useState<{
    product?: OrganizationProduct;
    links: OrganizationCommerceProductMapping[];
    verified: boolean;
    error?: string;
  } | null>(null);
  const detailRequest = useRef(0);
  const [expandedMappingDetailsId, setExpandedMappingDetailsId] = useState<
    string | null
  >(null);
  const [showCatalogTechnicalDetails, setShowCatalogTechnicalDetails] =
    useState(false);
  const [showMappingFixTechnicalDetails, setShowMappingFixTechnicalDetails] =
    useState(false);
  const [expandedCategoryTechnicalId, setExpandedCategoryTechnicalId] =
    useState<string | null>(null);
  const [showPreviewTechnicalDetails, setShowPreviewTechnicalDetails] =
    useState(false);
  const [resolvingMapping, setResolvingMapping] = useState(false);
  const [importRows, setImportRows] = useState<ProductImportRow[]>([]);
  const [preview, setPreview] = useState<ProductImportPreview[]>([]);
  const [fileName, setFileName] = useState("");
  const [showPosSync, setShowPosSync] = useState(false);
  const [selectedSyncIntegrationId, setSelectedSyncIntegrationId] =
    useState("");
  const [selectedSyncStoreId, setSelectedSyncStoreId] = useState<string | null>(
    null,
  );
  const [posPreview, setPosPreview] =
    useState<CommerceCatalogSyncPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [showApplyConfirmation, setShowApplyConfirmation] = useState(false);
  const [showReviewChanges, setShowReviewChanges] = useState(false);
  const [previewDetailsRow, setPreviewDetailsRow] =
    useState<CommerceCatalogSyncPreviewRow | null>(null);
  const [applyingPreview, setApplyingPreview] = useState(false);
  const [applyUncertain, setApplyUncertain] = useState(false);
  const [previewExpired, setPreviewExpired] = useState(false);
  const [previewSearch, setPreviewSearch] = useState("");
  const [previewAction, setPreviewAction] = useState("CHANGES");
  const previewListRef = useRef<ScrollView>(null);
  const [previewListScrolled, setPreviewListScrolled] = useState(false);
  const [resolvingPreviewRow, setResolvingPreviewRow] =
    useState<CommerceCatalogSyncPreviewRow | null>(null);
  const [selectedCanonicalProductId, setSelectedCanonicalProductId] =
    useState("");
  const [savingResolution, setSavingResolution] = useState(false);
  // W230-D: suggestions are never applied until reviewed and explicitly approved.
  const [showBulkMatching, setShowBulkMatching] = useState(false);
  const [bulkCandidates, setBulkCandidates] = useState<OrganizationProduct[]>(
    [],
  );
  const [bulkCandidatesLoading, setBulkCandidatesLoading] = useState(false);
  const [bulkIncludeLegacy, setBulkIncludeLegacy] = useState(false);
  const [bulkCandidatesReady, setBulkCandidatesReady] = useState(false);
  const [previewIncludeLegacy, setPreviewIncludeLegacy] = useState(false);
  const [bulkEvidenceMappings, setBulkEvidenceMappings] = useState<
    OrganizationCommerceProductMapping[]
  >([]);
  const [bulkOperationalProductIds, setBulkOperationalProductIds] = useState<
    Set<string>
  >(new Set());
  const [bulkOperationalStoreIds, setBulkOperationalStoreIds] = useState<
    Map<string, Set<string>>
  >(new Map());
  const [previewOperationalProductIds, setPreviewOperationalProductIds] =
    useState<Set<string>>(new Set());
  const [bulkError, setBulkError] = useState<string>();
  const [bulkSelections, setBulkSelections] = useState<Record<string, string>>(
    {},
  );
  const [bulkSaving, setBulkSaving] = useState(false);
  const [bulkSearch, setBulkSearch] = useState("");
  const [bulkFilter, setBulkFilter] = useState("ALL");
  const [bulkCategory, setBulkCategory] = useState("");
  const [bulkCreateIds, setBulkCreateIds] = useState<string[]>([]);
  const [bulkTargetSearch, setBulkTargetSearch] = useState<
    Record<string, string>
  >({});
  const [bulkOpenTarget, setBulkOpenTarget] = useState("");
  const [bulkRetryLocked, setBulkRetryLocked] = useState(false);
  const [bulkRecoveryConfirmed, setBulkRecoveryConfirmed] = useState(false);
  const bulkBatch = useRef<{
    org: string;
    previewId: string;
    rowIds: string[];
    key: string;
    createRowIds: string[];
  } | null>(null);
  const bulkInFlight = useRef(false);
  const [bulkReviewConfirmed, setBulkReviewConfirmed] = useState(false);
  const [previewLinkNotice, setPreviewLinkNotice] = useState<string>();
  const [partialSelections, setPartialSelections] = useState<string[]>([]);
  const [partialSaving, setPartialSaving] = useState(false);
  const [showPartialConfirmation, setShowPartialConfirmation] = useState(false);
  const [partialError, setPartialError] = useState<string>();
  const partialIdempotencyKey = useRef<string | null>(null);

  const [showCategoryCorrespondences, setShowCategoryCorrespondences] =
    useState(false);
  const [categoryCorrespondences, setCategoryCorrespondences] = useState<
    CommerceCatalogCategoryCorrespondence[]
  >([]);
  const [availableExternalCategories, setAvailableExternalCategories] =
    useState<CommerceCatalogSyncExternalCategory[]>([]);
  const [selectedExternalCategory, setSelectedExternalCategory] =
    useState<CommerceCatalogSyncExternalCategory | null>(null);
  const [selectedCanonicalCategoryId, setSelectedCanonicalCategoryId] =
    useState("");
  const [savingCategoryCorrespondence, setSavingCategoryCorrespondence] =
    useState(false);
  const [correspondenceToDeactivate, setCorrespondenceToDeactivate] =
    useState<CommerceCatalogCategoryCorrespondence | null>(null);
  const applyIdempotencyKey = useRef<string | null>(null);
  const maintenanceRequestVersion = useRef(0);
  const maintenanceStoreId = useRef("");
  const maintenanceContextKey = useRef("");
  const catalogSourceApi = useMemo(
    () => new CommerceStoreCatalogSourceApi(),
    [],
  );
  const load = useCallback(async () => {
    if (!org) return;
    setLoading(true);
    const [c, i, m, storeResult] = await Promise.all([
      organizationProductApi.catalogs(org),
      apis.integrationConfiguration.list(org),
      organizationProductApi.mappings(org),
      apis.store.list(org),
    ]);
    if (!c.success) setError(c.error?.message);
    else {
      setCatalogs(c.data);
    }
    if (!i.success) setError(i.error?.message);
    else setIntegrations(i.data);
    if (!m.success) setError(m.error?.message);
    else setMappings(m.data);
    if (!storeResult.success) setError(storeResult.error?.message);
    else {
      // Retain inactive store names for historical evidence, but never select one
      // as the default operational maintenance store.
      const retainedStores = storeResult.data.filter(
        (store) => !store.isDeleted,
      );
      const activeStores = retainedStores.filter(isActiveProductStore);
      setStores(retainedStores);
      setSelectedStoreId((current) =>
        activeStores.some((store) => store.id === current)
          ? current
          : activeStores[0]?.id || "",
      );
    }
    setProductsRefreshToken((current) => current + 1);
    setLoading(false);
  }, [org]);
  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  useEffect(() => {
    if (!org || !selectedStoreId) {
      setMaintenanceContexts([]);
      setSelectedMaintenanceContextKey("");
      setSelectedManualCatalogId("");
      maintenanceStoreId.current = "";
      maintenanceContextKey.current = "";
      setRuntimeCatalogIntegrationId(null);
      setRuntimeExternalCatalogId(null);
      setRuntimeCatalogName(null);
      return;
    }

    const requestVersion = ++maintenanceRequestVersion.current;
    const storeChanged = maintenanceStoreId.current !== selectedStoreId;
    maintenanceStoreId.current = selectedStoreId;
    setMaintenanceLoading(true);
    setMaintenanceError(undefined);
    if (storeChanged) {
      setSuccessMessage(undefined);
      setMaintenanceContexts([]);
      setSelectedMaintenanceContextKey("");
      setSelectedManualCatalogId("");
      maintenanceContextKey.current = "";
      setCatalogId("");
      setRuntimeCatalogIntegrationId(null);
      setRuntimeExternalCatalogId(null);
      setRuntimeCatalogName(null);
      setPosPreview(null);
      setShowPosSync(false);
      setShowCategoryCorrespondences(false);
      setCategoryCorrespondences([]);
      setAvailableExternalCategories([]);
      setSelectedExternalCategory(null);
      setSelectedCanonicalCategoryId("");
      setResolvingPreviewRow(null);
      setShowApplyConfirmation(false);
      applyIdempotencyKey.current = null;
    }

    void (async () => {
      const poyntIntegrations = integrations.filter(
        (integration) =>
          !integration.isDeleted &&
          integration.integrationStatusId === "status-active" &&
          integration.provider.trim().toUpperCase() === "POYNT",
      );
      const [runtimeResult, configurationResults] = await Promise.all([
        catalogSourceApi.get(org, selectedStoreId),
        Promise.all(
          poyntIntegrations.map(async (integration) => ({
            integration,
            result: await organizationPoyntOperationalApi.configurations(
              org,
              integration.id,
            ),
          })),
        ),
      ]);

      if (requestVersion !== maintenanceRequestVersion.current) return;

      if (runtimeResult.success) {
        setRuntimeCatalogIntegrationId(
          runtimeResult.data.source?.integrationConfigurationId ?? null,
        );
        setRuntimeExternalCatalogId(
          runtimeResult.data.source?.catalogId ?? null,
        );
        setRuntimeCatalogName(
          runtimeResult.data.source?.catalogName ??
            runtimeResult.data.source?.catalogId ??
            null,
        );
      } else {
        setMaintenanceError(
          runtimeResult.error?.message ??
            "Unable to load the Store runtime catalog selection.",
        );
      }

      const contexts = new Map<string, CatalogMaintenanceContext>();
      for (const { integration, result } of configurationResults) {
        // Only the assigned active integration supplies this Store's operational catalog.
        if (
          !runtimeResult.success ||
          runtimeResult.data.source?.integrationConfigurationId !==
            integration.id
        )
          continue;
        if (!result.success) {
          continue;
        }
        const configuration = result.data.find(
          (item) => item.storeId === selectedStoreId,
        );
        if (!configuration) continue;
        const externalCatalogId =
          configuration.effectiveCatalogId?.trim() || null;
        if (
          !externalCatalogId ||
          externalCatalogId !== runtimeResult.data.source?.catalogId
        )
          continue;
        const pairKey = `${integration.id}:${externalCatalogId}`;
        const linkedCatalogs = externalCatalogId
          ? catalogs.filter(
              (catalog) =>
                catalog.integrationConfigurationId === integration.id &&
                catalog.externalCatalogId === externalCatalogId,
            )
          : [];
        const linkedCatalog =
          linkedCatalogs.length === 1 ? linkedCatalogs[0] : undefined;
        const reason = !externalCatalogId
          ? "This Store configuration has no verified external catalog ID."
          : linkedCatalogs.length > 1
            ? "More than one Memgine catalog has this integration and external catalog identity."
            : !linkedCatalog
              ? "No Memgine catalog is linked to this verified external catalog."
              : undefined;
        contexts.set(`configured:${pairKey}`, {
          key: `configured:${pairKey}`,
          storeId: selectedStoreId,
          integrationConfigurationId: integration.id,
          integrationName: integration.integrationName,
          provider: integration.provider,
          externalCatalogId,
          externalCatalogName: configuration.effectiveCatalogName,
          productCatalogId: linkedCatalog?.productCatalogId,
          catalogName: linkedCatalog?.catalogName,
          available: Boolean(linkedCatalog?.active),
          canSynchronize: Boolean(linkedCatalog?.active && externalCatalogId),
          reason,
        });
      }

      const resolvedContexts = [...contexts.values()].sort((left, right) =>
        `${left.integrationName ?? left.catalogName ?? ""}`.localeCompare(
          `${right.integrationName ?? right.catalogName ?? ""}`,
        ),
      );
      const runtimeSource = runtimeResult.success
        ? runtimeResult.data.source
        : null;
      if (
        runtimeSource &&
        !resolvedContexts.some(
          (context) =>
            context.integrationConfigurationId ===
              runtimeSource.integrationConfigurationId &&
            context.externalCatalogId === runtimeSource.catalogId,
        )
      ) {
        setMaintenanceError(
          "The runtime catalog source has no matching persisted Store catalog configuration. Review Integrations → Manage Store Terminals.",
        );
      }
      setMaintenanceContexts(resolvedContexts);
      const retainedContext = resolvedContexts.find(
        (context) => context.key === maintenanceContextKey.current,
      );
      if (retainedContext) {
        setCatalogId(retainedContext.productCatalogId ?? "");
      } else if (
        resolvedContexts.length === 1 &&
        resolvedContexts[0].available
      ) {
        setSelectedMaintenanceContextKey(resolvedContexts[0].key);
        maintenanceContextKey.current = resolvedContexts[0].key;
        setCatalogId(resolvedContexts[0].productCatalogId ?? "");
      } else {
        setSelectedMaintenanceContextKey("");
        maintenanceContextKey.current = "";
        setCatalogId("");
      }
      setMaintenanceLoading(false);
    })().catch((loadError: unknown) => {
      if (requestVersion !== maintenanceRequestVersion.current) return;
      setMaintenanceError(
        loadError instanceof Error
          ? loadError.message
          : "Unable to load Store catalog maintenance contexts.",
      );
      setMaintenanceLoading(false);
    });
  }, [catalogSourceApi, catalogs, integrations, org, selectedStoreId]);

  const selectedMaintenanceContext = maintenanceContexts.find(
    (context) => context.key === selectedMaintenanceContextKey,
  );
  const hasConfiguredCatalogContext = Boolean(
    selectedMaintenanceContext?.available &&
    selectedMaintenanceContext.externalCatalogId,
  );
  const activeCatalog = catalogs.find((c) => c.productCatalogId === catalogId);
  const manualCatalogs = useMemo(
    () => catalogs.filter((catalog) => !catalog.integrationConfigurationId),
    [catalogs],
  );
  const hasManualCatalogContext = Boolean(
    selectedManualCatalogId &&
    activeCatalog?.productCatalogId === selectedManualCatalogId &&
    !activeCatalog.integrationConfigurationId,
  );
  const hasProductMaintenanceContext =
    hasConfiguredCatalogContext || hasManualCatalogContext;
  const canSetUpStoreCatalog = Boolean(
    selectedMaintenanceContext &&
    !selectedMaintenanceContext.available &&
    selectedMaintenanceContext.integrationConfigurationId &&
    selectedMaintenanceContext.externalCatalogId &&
    !catalogs.some(
      (catalog) =>
        catalog.integrationConfigurationId ===
          selectedMaintenanceContext.integrationConfigurationId &&
        catalog.externalCatalogId ===
          selectedMaintenanceContext.externalCatalogId,
    ),
  );

  const applyMaintenanceContext = (contextKey: string) => {
    const context = maintenanceContexts.find((item) => item.key === contextKey);
    if (!context) return;
    setShowCatalogTechnicalDetails(false);
    setSelectedMaintenanceContextKey(contextKey);
    setSelectedManualCatalogId("");
    maintenanceContextKey.current = contextKey;
    setCatalogId(context.productCatalogId ?? "");
    setPosPreview(null);
    setShowPosSync(false);
    setShowCategoryCorrespondences(false);
    setCategoryCorrespondences([]);
    setAvailableExternalCategories([]);
    setSelectedExternalCategory(null);
    setSelectedCanonicalCategoryId("");
    setResolvingPreviewRow(null);
    setShowApplyConfirmation(false);
    applyIdempotencyKey.current = null;
  };

  const selectMaintenanceContext = (contextKey: string) => {
    if (contextKey === selectedMaintenanceContextKey) return;
    if (posPreview || showPosSync) {
      Alert.alert(
        "Discard synchronization work?",
        "Changing catalog maintenance context discards the current preview and any unresolved rows. Persisted products and mappings are unchanged.",
        [
          { text: "Keep current context", style: "cancel" },
          {
            text: "Discard and switch",
            style: "destructive",
            onPress: () => applyMaintenanceContext(contextKey),
          },
        ],
      );
      return;
    }
    applyMaintenanceContext(contextKey);
  };

  const selectManualCatalog = (manualCatalogId: string) => {
    if (!manualCatalogId) {
      setSelectedManualCatalogId("");
      setCatalogId("");
      return;
    }
    const catalog = manualCatalogs.find(
      (item) => item.productCatalogId === manualCatalogId,
    );
    if (!catalog) return;
    const switchCatalog = () => {
      setSelectedManualCatalogId(manualCatalogId);
      setSelectedMaintenanceContextKey("");
      maintenanceContextKey.current = "";
      setCatalogId(manualCatalogId);
      setPosPreview(null);
      setShowPosSync(false);
      setShowCategoryCorrespondences(false);
      setCategoryCorrespondences([]);
      setAvailableExternalCategories([]);
      setSelectedExternalCategory(null);
      setSelectedCanonicalCategoryId("");
      setResolvingPreviewRow(null);
      setShowApplyConfirmation(false);
      applyIdempotencyKey.current = null;
    };
    if (posPreview || showPosSync) {
      Alert.alert(
        "Discard synchronization work?",
        "Manual catalogs are organization-scoped and cannot use the current Store synchronization preview.",
        [
          { text: "Keep current context", style: "cancel" },
          {
            text: "Discard and switch",
            style: "destructive",
            onPress: switchCatalog,
          },
        ],
      );
      return;
    }
    switchCatalog();
  };

  const selectStore = (storeId: string) => {
    if (storeId === selectedStoreId) return;
    const switchStore = () => {
      maintenanceRequestVersion.current += 1;
      setShowCatalogTechnicalDetails(false);
      setExpandedMappingDetailsId(null);
      setSelectedStoreId(storeId);
      setMaintenanceContexts([]);
      setSelectedMaintenanceContextKey("");
      setSelectedManualCatalogId("");
      maintenanceContextKey.current = "";
      setCatalogId("");
      setRuntimeCatalogIntegrationId(null);
      setRuntimeExternalCatalogId(null);
      setRuntimeCatalogName(null);
      setPosPreview(null);
      setShowPosSync(false);
      setShowCategoryCorrespondences(false);
      setCategoryCorrespondences([]);
      setAvailableExternalCategories([]);
      setSelectedExternalCategory(null);
      setSelectedCanonicalCategoryId("");
      setResolvingPreviewRow(null);
      setShowApplyConfirmation(false);
      applyIdempotencyKey.current = null;
    };
    if (posPreview || showPosSync) {
      Alert.alert(
        "Discard synchronization work?",
        "Changing Stores discards the current preview and any unresolved rows. Persisted products and mappings are unchanged.",
        [
          { text: "Keep current Store", style: "cancel" },
          {
            text: "Discard and switch",
            style: "destructive",
            onPress: switchStore,
          },
        ],
      );
      return;
    }
    switchStore();
  };

  // Manual catalogs use the catalog-scoped maintenance query. Configured Store
  // catalogs instead derive their visible Products from external mappings below.

  useEffect(() => {
    let cancelled = false;
    setScopedProducts([]);
    setProducts([]);
    if (!org || !catalogId) {
      setScopedProductsLoading(false);
      return;
    }
    setScopedProductsLoading(true);
    void catalogScopedProductsApi
      .list(org, catalogId)
      .then((response) => {
        if (cancelled) return;
        if (response.success) {
          setScopedProducts(response.data);
          setProducts(response.data);
        } else {
          setError(
            response.error?.message ||
              "Unable to load this catalog's Products.",
          );
        }
      })
      .catch(() => {
        if (!cancelled) setError("Unable to load this catalog's Products.");
      })
      .finally(() => {
        if (!cancelled) setScopedProductsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [org, catalogId, productsRefreshToken]);
  // W222 adds externalCatalogId to mapping API responses, but the current
  // OrganizationCommerceProductMapping TypeScript declaration has not yet
  // declared it. Read the optional field without altering existing API types.
  // Missing IDs must never be replaced by the selected Store's catalog ID.
  const mappingExternalCatalogId = (
    mapping: OrganizationCommerceProductMapping,
  ): string | null =>
    (
      mapping as OrganizationCommerceProductMapping & {
        externalCatalogId?: string | null;
      }
    ).externalCatalogId?.trim() || null;

  // Mapping ownership is scoped by its Store/integration, NOT by the catalog
  // containing its Memgine Product. A relink may intentionally target a
  // Memgine Product from another catalog in the same organization.
  const catalogMappings = useMemo(
    () =>
      mappings.filter(
        (mapping) =>
          Boolean(selectedStoreId) &&
          mapping.storeId === selectedStoreId &&
          Boolean(selectedMaintenanceContext?.integrationConfigurationId) &&
          mapping.integrationConfigurationId ===
            selectedMaintenanceContext?.integrationConfigurationId &&
          mappingExternalCatalogId(mapping) ===
            selectedMaintenanceContext?.externalCatalogId,
      ),
    [
      mappings,
      selectedStoreId,
      selectedMaintenanceContext?.integrationConfigurationId,
      selectedMaintenanceContext?.externalCatalogId,
    ],
  );
  // Memgine Product identity belongs to the organization, NOT the Store's
  // catalog. Show each distinct linked Memgine ID for this Store even when
  // product.product_catalog_id points to a different historical catalog.
  const storeProducts = useMemo<OrganizationProduct[]>(() => {
    const byId = new Map<string, OrganizationProduct>();
    for (const mapping of catalogMappings) {
      if (!mapping.active || !mapping.productId) continue;
      const snapshot = mapping.snapshot;
      if (!byId.has(mapping.productId)) {
        byId.set(mapping.productId, {
          productId: mapping.productId,
          organizationId: org,
          productCode: "",
          productName:
            snapshot?.productName?.trim() ||
            mapping.externalSku ||
            mapping.externalProductId,
          active: true,
          versionNo: 0,
          // Deliberately no productCatalogId: it is not ownership or visibility.
        });
      }
    }
    return [...byId.values()].sort((a, b) =>
      a.productName.localeCompare(b.productName),
    );
  }, [catalogMappings, org]);
  const catalogProducts = hasConfiguredCatalogContext
    ? storeProducts
    : scopedProducts;
  // Search only the existing Store/catalog scope; do not fetch additional products.
  useEffect(() => {
    setProductSearch("");
  }, [org, selectedStoreId, catalogId, selectedMaintenanceContextKey]);
  const productSearchIndex = useMemo(() => {
    const index = new Map<string, string[]>();
    const add = (id: string, values: (string | null | undefined)[]) => {
      const fields = index.get(id) ?? [];
      fields.push(
        ...values
          .filter((value): value is string => !!value)
          .map((value) => value.trim().toLocaleLowerCase()),
      );
      index.set(id, fields);
    };
    for (const p of catalogProducts) {
      add(p.productId, [
        p.productName,
        p.sku,
        p.productCode,
        p.categoryName,
        !hasConfiguredCatalogContext && !p.categoryName
          ? "Uncategorized"
          : undefined,
      ]);
    }
    for (const p of scopedProducts) {
      if (index.has(p.productId)) {
        add(p.productId, [p.productName, p.sku, p.productCode, p.categoryName]);
      }
    }
    if (hasConfiguredCatalogContext) {
      const linksByProduct = new Map<
        string,
        OrganizationCommerceProductMapping[]
      >();
      for (const m of catalogMappings) {
        if (!m.active || !m.productId || !index.has(m.productId)) continue;
        const links = linksByProduct.get(m.productId) ?? [];
        links.push(m);
        linksByProduct.set(m.productId, links);
        const snapshot = m.snapshot;
        add(m.productId, [
          snapshot?.productName,
          snapshot?.externalSku,
          m.externalSku,
          ...(snapshot?.externalCategories ?? []).map(
            (c) => c.categoryName?.trim() || c.externalCategoryId,
          ),
        ]);
      }
      for (const p of catalogProducts) {
        const links = linksByProduct.get(p.productId) ?? [];
        const snapshot = links.length === 1 ? links[0].snapshot : null;
        add(p.productId, [
          !snapshot
            ? p.categoryName || "Uncategorized"
            : !snapshot.categoryMetadataAvailable
              ? "Category unavailable"
              : snapshot.externalCategories?.length
                ? undefined
                : "Uncategorized",
        ]);
      }
    }
    return index;
  }, [
    catalogProducts,
    scopedProducts,
    catalogMappings,
    hasConfiguredCatalogContext,
  ]);
  const filteredProducts = useMemo(() => {
    const term = productSearch.trim().toLocaleLowerCase();
    if (!term) return catalogProducts;
    return catalogProducts.filter((p) =>
      productSearchIndex
        .get(p.productId)
        ?.some((value) => value.includes(term)),
    );
  }, [catalogProducts, productSearch, productSearchIndex]);
  // Retrieve image metadata only for the selected Store/catalog's canonical IDs.
  const productImageIdsKey = useMemo(
    () =>
      [...new Set(catalogProducts.map((p) => p.productId))].sort().join(","),
    [catalogProducts],
  );
  useEffect(() => {
    let cancelled = false;
    setProductImagesError(undefined);
    if (!org || !productImageIdsKey) {
      setProductImages({});
      setProductImagesLoading(false);
      return;
    }
    setProductImagesLoading(true);
    const ids = productImageIdsKey.split(",");
    // Bound query-string length for large Store catalogs.
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += 40) {
      chunks.push(ids.slice(i, i + 40));
    }
    void (async () => {
      const next: Record<string, OrganizationProductImage> = {};
      for (const chunk of chunks) {
        if (cancelled) return;
        const response = await organizationProductApi.productImages(org, chunk);
        if (cancelled) return;
        if (!response.success) {
          throw new Error(
            response.error?.message || "Unable to load product images.",
          );
        }
        for (const item of response.data) next[item.productId] = item;
      }
      if (!cancelled) setProductImages(next);
    })()
      .catch((err: unknown) => {
        if (!cancelled) {
          setProductImages({});
          setProductImagesError(
            err instanceof Error
              ? err.message
              : "Unable to load product images.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setProductImagesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [org, productImageIdsKey, productsRefreshToken]);

  const openProductImage = async (p: OrganizationProduct) => {
    if (!org || productImageBusy) return;
    setImageProduct(p);
    setEditingProductImage(null);
    setPendingProductImage(undefined);
    setRemoveProductImage(false);
    setProductImageError(undefined);
    setProductImageBusy(true);
    try {
      const response = await organizationProductApi.productImage(
        org,
        p.productId,
      );
      if (!response.success)
        throw new Error(
          response.error?.message || "Unable to load product image.",
        );
      setEditingProductImage(response.data);
      setProductImages((current) => ({
        ...current,
        [p.productId]: response.data,
      }));
    } catch (err) {
      setProductImageError(
        err instanceof Error ? err.message : "Unable to load product image.",
      );
    } finally {
      setProductImageBusy(false);
    }
  };

  const closeProductImage = () => {
    if (productImageBusy) return;
    setImageProduct(null);
    setEditingProductImage(null);
    setPendingProductImage(undefined);
    setRemoveProductImage(false);
    setProductImageError(undefined);
  };

  const selectProductImage = async () => {
    if (productImageBusy || !editingProductImage) return;
    setProductImageBusy(true);
    setProductImageError(undefined);
    try {
      const selected = await pickBrandingAsset({ assetType: "productImage" });
      if (selected) {
        setPendingProductImage(selected);
        setRemoveProductImage(false);
      }
    } catch (err) {
      setProductImageError(
        err instanceof Error ? err.message : "Unable to select product image.",
      );
    } finally {
      setProductImageBusy(false);
    }
  };

  const saveProductImage = async () => {
    if (
      !org ||
      !imageProduct ||
      !editingProductImage ||
      productImageBusy ||
      (!pendingProductImage && !removeProductImage)
    )
      return;
    setProductImageBusy(true);
    setProductImageError(undefined);
    try {
      const imageUrl = removeProductImage
        ? null
        : pendingProductImage
          ? (
              await brandingAssetApi.upload(
                org,
                "productImage",
                pendingProductImage,
              )
            ).path
          : (editingProductImage.imageUrl ?? null);
      const response = await organizationProductApi.saveProductImage(
        org,
        imageProduct.productId,
        {
          imageUrl,
          versionNo: editingProductImage.versionNo,
        },
      );
      if (!response.success)
        throw new Error(
          response.error?.message || "Unable to save product image.",
        );
      const saved = response.data;
      setProductImages((current) => ({ ...current, [saved.productId]: saved }));
      // Refresh the version used by ordinary manual-product editing as well.
      setProducts((current) =>
        current.map((p) =>
          p.productId === saved.productId
            ? { ...p, versionNo: saved.versionNo }
            : p,
        ),
      );
      setScopedProducts((current) =>
        current.map((p) =>
          p.productId === saved.productId
            ? { ...p, versionNo: saved.versionNo }
            : p,
        ),
      );
      setImageProduct(null);
      setEditingProductImage(null);
      setPendingProductImage(undefined);
      setRemoveProductImage(false);
      setSuccessMessage(
        imageUrl
          ? "Product image saved successfully."
          : "Product image removed successfully.",
      );
    } catch (err) {
      setProductImageError(
        err instanceof Error ? err.message : "Unable to save product image.",
      );
    } finally {
      setProductImageBusy(false);
    }
  };

  const productImagePreviewUri = removeProductImage
    ? undefined
    : (pendingProductImage?.uri ??
      resolveAssetUrl(editingProductImage?.imageUrl));

  const productNameById = useMemo(
    () =>
      new Map(
        products
          .filter((product) => product.organizationId === org)
          .map((product) => [product.productId, product]),
      ),
    [products, org],
  );
  // Resolve the external Poynt catalog, not the Memgine Product's catalog.
  const externalCatalogLabel = (
    mapping: OrganizationCommerceProductMapping,
  ): string => {
    const externalCatalogId = mappingExternalCatalogId(mapping);
    if (!externalCatalogId) return "Catalog not specified";
    const linked = catalogs.find(
      (item) =>
        item.integrationConfigurationId ===
          mapping.integrationConfigurationId &&
        item.externalCatalogId === externalCatalogId,
    );
    if (
      selectedMaintenanceContext?.integrationConfigurationId ===
        mapping.integrationConfigurationId &&
      selectedMaintenanceContext?.externalCatalogId === externalCatalogId &&
      selectedMaintenanceContext.externalCatalogName?.trim()
    )
      return selectedMaintenanceContext.externalCatalogName.trim();
    return linked?.catalogName?.trim() || "Catalog name unavailable";
  };
  const dashboardReady =
    mappingDashboard?.scopeKey ===
    `${org}:${selectedStoreId}:${selectedMaintenanceContext?.key ?? ""}:${productsRefreshToken}`;
  const dashboardProducts = useMemo(
    () =>
      new Map(
        (dashboardReady ? mappingDashboard!.products : products).map((p) => [
          p.productId,
          p,
        ]),
      ),
    [dashboardReady, mappingDashboard, products],
  );
  const dashboardEvidence = useMemo(() => {
    const result = new Map<
      string,
      {
        shared: boolean;
        matches: OrganizationProduct[];
        suggested: OrganizationProduct | null;
      }
    >();
    if (!dashboardReady || !mappingDashboard) return result;
    const eligibleMappingIds = new Set(
      mappingDashboard.links.map((link) => link.mappingId),
    );
    const byProduct = new Map<string, OrganizationCommerceProductMapping[]>();
    for (const l of mappingDashboard.links)
      if (l.productId) {
        const list = byProduct.get(l.productId) || [];
        list.push(l);
        byProduct.set(l.productId, list);
      }
    const activeCatalogIds = new Set(
      catalogs
        .filter(
          (c) =>
            c.active &&
            c.integrationConfigurationId ===
              selectedMaintenanceContext?.integrationConfigurationId &&
            c.productCatalogId !== selectedMaintenanceContext?.productCatalogId,
        )
        .map((c) => c.productCatalogId),
    );
    const candidates = mappingDashboard.products.filter(
      (p) =>
        p.active &&
        p.organizationId === org &&
        p.productCatalogId &&
        activeCatalogIds.has(p.productCatalogId) &&
        byProduct.has(p.productId),
    );
    for (const m of catalogMappings) {
      if (!eligibleMappingIds.has(m.mappingId) || !m.productId) continue;
      const shared =
        new Set((byProduct.get(m.productId) || []).map((l) => l.storeId)).size >
        1;
      const matches = candidates
        .filter((p) => p.productId !== m.productId)
        .map((product) => {
          const links = byProduct.get(product.productId) || [];
          const e = classifyProductMatch(
            {
              name:
                m.snapshot?.productName ||
                dashboardProducts.get(m.productId!)?.productName ||
                "",
              sku: m.snapshot?.externalSku || m.externalSku,
              shortCode: m.snapshot?.shortCode,
              categories: (m.snapshot?.externalCategories || []).map(
                (c) => c.categoryName || "",
              ),
              hasVariant: !!m.externalVariantId,
              active: m.snapshot?.active !== false,
            },
            {
              names: [
                product.productName,
                ...links.map((l) => l.snapshot?.productName || ""),
              ],
              skus: [
                product.sku || "",
                ...links.map(
                  (l) => l.snapshot?.externalSku || l.externalSku || "",
                ),
              ],
              shortCodes: [
                product.shortCode || "",
                ...links.map((l) => l.snapshot?.shortCode || ""),
              ],
              categories: [
                product.categoryName || "",
                ...links.flatMap((l) =>
                  (l.snapshot?.externalCategories || []).map(
                    (c) => c.categoryName || "",
                  ),
                ),
              ],
              hasVariant: links.some((l) => !!l.externalVariantId),
              alreadyLinkedInSourceStore: links.some(
                (l) => l.storeId === m.storeId,
              ),
            },
          );
          return { product, e };
        })
        .filter((x) => x.e.relevant);
      result.set(m.mappingId, {
        shared,
        matches: matches.map((x) => x.product),
        suggested:
          matches.length === 1 && matches[0].e.reliable
            ? matches[0].product
            : null,
      });
    }
    return result;
  }, [
    dashboardReady,
    mappingDashboard,
    catalogs,
    selectedMaintenanceContext?.integrationConfigurationId,
    selectedMaintenanceContext?.productCatalogId,
    org,
    catalogMappings,
    dashboardProducts,
  ]);
  const filteredCatalogMappings = useMemo(() => {
    const term = mappingSearch.trim().toLocaleLowerCase();
    return catalogMappings
      .filter((mapping) => {
        const product = mapping.productId
          ? dashboardProducts.get(mapping.productId)
          : undefined;
        const evidence = dashboardEvidence.get(mapping.mappingId);
        if (
          mappingFilter !== "ALL" &&
          (!evidence ||
            (mappingFilter === "SHARED" && !evidence.shared) ||
            (mappingFilter === "POTENTIAL" && !evidence.matches.length) ||
            (mappingFilter === "STORE" && evidence.shared))
        )
          return false;
        return (
          !term ||
          [
            mapping.snapshot?.productName,
            product?.productName,
            product?.categoryName,
            product?.sku,
            product?.productCode,
            mapping.externalSku,
            mapping.externalProductId,
            externalCatalogLabel(mapping),
            mapping.mappingId,
            mapping.productId,
            mapping.storeId,
          ].some((value) => value?.toLocaleLowerCase().includes(term))
        );
      })
      .sort((a, b) => {
        const pa = a.productId ? productNameById.get(a.productId) : undefined;
        const pb = b.productId ? productNameById.get(b.productId) : undefined;
        return (
          (
            a.snapshot?.productName ||
            pa?.productName ||
            a.externalSku ||
            a.externalProductId
          ).localeCompare(
            b.snapshot?.productName ||
              pb?.productName ||
              b.externalSku ||
              b.externalProductId,
            undefined,
            { sensitivity: "base" },
          ) ||
          (a.externalSku ?? "").localeCompare(b.externalSku ?? "") ||
          a.mappingId.localeCompare(b.mappingId)
        );
      });
  }, [
    catalogMappings,
    mappingSearch,
    mappingFilter,
    dashboardProducts,
    dashboardEvidence,
    productNameById,
    catalogs,
    selectedMaintenanceContext,
  ]);
  const partialEligible = useMemo(
    () =>
      posPreview?.rows.filter(
        (r) =>
          r.action === "MATCHED" &&
          r.eligibleForApply &&
          Boolean(r.canonicalProductId) &&
          !r.mappingId,
      ) ?? [],
    [posPreview],
  );
  const eligiblePartialIds = useMemo(
    () => new Set(partialEligible.map((r) => r.rowId)),
    [partialEligible],
  );
  const selectedPartialCount = partialSelections.filter((id) =>
    eligiblePartialIds.has(id),
  ).length;
  const partialSelectedRows = partialEligible.filter((row) =>
    partialSelections.includes(row.rowId),
  );
  const selectedNewCount = partialSelectedRows.filter(
    (row) => row.action === "NEW",
  ).length;
  const selectedLinkedCount = partialSelectedRows.filter(
    (row) => row.action === "MATCHED",
  ).length;
  const syncSelectedLinks = async () => {
    if (
      removalInFlight.current ||
      mappingRemoval ||
      !posPreview ||
      partialSaving ||
      selectedPartialCount === 0
    )
      return;
    const rowIds = partialSelections.filter((id) => eligiblePartialIds.has(id));
    const key =
      partialIdempotencyKey.current ||
      `partial-sync-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    partialIdempotencyKey.current = key;
    setPartialSaving(true);
    setPartialError(undefined);
    try {
      const result = await organizationProductApi.partialApplyPosCatalogSync(
        org,
        posPreview.previewId,
        {
          approved: true,
          idempotencyKey: key,
          rowIds,
        },
      );
      if (!result.success) {
        setPartialError(
          result.error?.message ??
            "Partial synchronization was not confirmed. Retry with the same batch; do not generate a new preview until verified.",
        );
        return;
      }
      setPosPreview(null);
      setPartialSelections([]);
      partialIdempotencyKey.current = null;
      setPreviewLinkNotice(undefined);
      setSuccessMessage(
        `Partial synchronization complete: ${result.data.createdCount} new Memgine Products created and ${result.data.mappedCount} mappings synchronized. Generate a fresh preview to continue.`,
      );
      await load();
    } catch {
      setPartialError(
        "Partial synchronization outcome is uncertain. Retry the same selected batch; do not start a fresh synchronization yet.",
      );
    } finally {
      setPartialSaving(false);
    }
  };
  const blockingPreviewRows =
    posPreview?.rows.filter(
      (row) => row.action === "CONFLICT" || row.action === "INVALID",
    ) ?? [];
  const filteredPreviewRows = useMemo(() => {
    if (!posPreview) return [] as CommerceCatalogSyncPreviewRow[];
    const search = previewSearch.trim().toLowerCase();
    const rows = posPreview.rows.filter((row) => {
      const actionMatches =
        previewAction === "ALL" ||
        (previewAction === "CHANGES" &&
          row.action !== "MATCHED" &&
          row.action !== "UNCHANGED") ||
        row.action === previewAction;
      const textMatches =
        !search ||
        [
          row.productName,
          row.externalSku,
          row.externalProductId,
          row.externalVariantId,
          row.canonicalProductId,
          row.reason,
        ].some((value) => value?.toLowerCase().includes(search));
      return actionMatches && textMatches;
    });
    if (previewAction !== "ALL" && previewAction !== "CHANGES") return rows;
    const priority = (action: CommerceCatalogSyncPreviewRow["action"]) =>
      action === "CONFLICT" ? 0 : action === "INVALID" ? 1 : 2;
    return rows.sort(
      (left, right) => priority(left.action) - priority(right.action),
    );
  }, [posPreview, previewAction, previewSearch]);
  const summaryValue = (action: string) =>
    posPreview &&
    Object.prototype.hasOwnProperty.call(posPreview.summary, action)
      ? posPreview.summary[action]
      : "—";
  const loadOperationalCandidateIds = async (
    items: OrganizationProduct[],
    mappingRows: OrganizationCommerceProductMapping[],
    integrationId?: string,
  ) => {
    // Matching always supplies a selected integration. Maintenance views may
    // combine results, with each request still scoped to one integration.
    const scopes = integrationId
      ? [integrationId]
      : [
          ...new Set(
            mappingRows.map((mapping) => mapping.integrationConfigurationId),
          ),
        ];
    const results = await Promise.all(
      scopes.map((scope) =>
        organizationProductApi.operationalMappingIds(org, scope),
      ),
    );
    const operationalMappingIds = new Set<string>();
    for (const result of results) {
      if (!result.success) throw new Error(result.error.message);
      for (const id of result.data) operationalMappingIds.add(id);
    }
    const operationalIds = new Set<string>();
    const operationalStoreIds = new Map<string, Set<string>>();
    for (const mapping of mappingRows) {
      if (
        !operationalMappingIds.has(mapping.mappingId) ||
        !mapping.productId ||
        !mapping.storeId
      )
        continue;
      operationalIds.add(mapping.productId);
      const productStores =
        operationalStoreIds.get(mapping.productId) ?? new Set<string>();
      productStores.add(mapping.storeId);
      operationalStoreIds.set(mapping.productId, productStores);
    }
    const manualCatalogIds = new Set(
      catalogs
        .filter(
          (catalog) => catalog.active && !catalog.integrationConfigurationId,
        )
        .map((catalog) => catalog.productCatalogId),
    );
    for (const item of items) {
      if (
        item.active &&
        item.productCatalogId &&
        manualCatalogIds.has(item.productCatalogId)
      )
        operationalIds.add(item.productId);
    }
    return { operationalIds, operationalStoreIds, operationalMappingIds };
  };
  const refreshPosProduct = async (
    item: OrganizationProduct,
    mappingId?: string,
  ) => {
    if (
      !org ||
      refreshInFlight.current ||
      removalInFlight.current ||
      mappingRemoval
    )
      return;
    const requestOrg = org;
    refreshInFlight.current = true;
    setRefreshingProductId(item.productId);
    setRefreshingMappingId(mappingId);
    setError(undefined);
    setSuccessMessage(undefined);
    let refreshed = 0;
    const failures: string[] = [];
    try {
      // Read current links and verify the operational catalog of every store.
      const result = await organizationProductApi.mappings(requestOrg);
      if (!result.success)
        throw new Error(
          result.error?.message || "Unable to load product mappings.",
        );
      const { operationalMappingIds } = await loadOperationalCandidateIds(
        [item],
        result.data,
      );
      const targets = result.data.filter(
        (m) =>
          m.active &&
          m.productId === item.productId &&
          operationalMappingIds.has(m.mappingId) &&
          (!mappingId || m.mappingId === mappingId),
      );
      if (!targets.length)
        throw new Error(
          "No verified active POS mapping is available to refresh.",
        );
      for (const target of targets) {
        if (refreshOrg.current !== requestOrg) break;
        try {
          const response = await organizationProductApi.refreshMapping(
            requestOrg,
            target.mappingId,
          );
          if (!response.success)
            throw new Error(response.error?.message || "POS refresh failed.");
          const snapshot = response.data;
          if (!snapshot)
            throw new Error("POS did not return a product snapshot.");
          refreshed += 1;
          if (refreshOrg.current !== requestOrg) break;
          const update = (links: OrganizationCommerceProductMapping[]) =>
            links.map((m) =>
              m.mappingId === target.mappingId && m.productId === item.productId
                ? { ...m, snapshot }
                : m,
            );
          setMappings(update);
          setDetailData((current) =>
            current ? { ...current, links: update(current.links) } : current,
          );
        } catch (e) {
          failures.push(
            `${stores.find((s) => s.id === target.storeId)?.name || "Store"}: ${e instanceof Error ? e.message : "Refresh failed."}`,
          );
        }
      }
      if (refreshOrg.current === requestOrg) {
        if (refreshed) {
          setProductsRefreshToken((current) => current + 1);
          setSuccessMessage(
            `${item.productName}: ${refreshed} POS ${refreshed === 1 ? "mapping" : "mappings"} refreshed.`,
          );
        }
        if (failures.length) setError(failures.join("; "));
      }
    } catch (e) {
      if (refreshOrg.current === requestOrg)
        setError(e instanceof Error ? e.message : "Unable to refresh product.");
    } finally {
      refreshInFlight.current = false;
      setRefreshingProductId(undefined);
      setRefreshingMappingId(undefined);
    }
  };
  const closeProductDetails = () => {
    detailRequest.current += 1;
    setDetailProduct(null);
    setDetailMappingId(undefined);
    setDetailData(null);
  };
  const openProductDetails = async (
    item: OrganizationProduct,
    mappingId?: string,
  ) => {
    const request = ++detailRequest.current;
    setDetailProduct(item);
    setDetailMappingId(mappingId);
    setDetailData(null);
    try {
      const [items, links] = await Promise.all([
        organizationProductApi.products(org),
        organizationProductApi.mappings(org),
      ]);
      if (!items.success || !links.success)
        throw new Error("Could not load complete product details.");
      const product = items.data.find((p) => p.productId === item.productId);
      const productLinks = links.data.filter(
        (m) => m.productId === item.productId,
      );
      let verified = false;
      let verifiedLinks = productLinks;
      try {
        const { operationalMappingIds } = await loadOperationalCandidateIds(
          items.data,
          links.data,
        );
        verifiedLinks = productLinks.filter((m) =>
          operationalMappingIds.has(m.mappingId),
        );
        verified = true;
      } catch {
        /* Do not claim store availability without verified sources. */
      }
      if (detailRequest.current === request)
        setDetailData({
          product,
          links: verifiedLinks,
          verified,
          error: product
            ? undefined
            : "Memgine product information unavailable.",
        });
    } catch (e) {
      if (detailRequest.current === request)
        setDetailData({
          links: [],
          verified: false,
          error:
            e instanceof Error ? e.message : "Unable to load product details.",
        });
    }
  };
  useEffect(() => {
    if (
      activeSection !== "MAPPINGS" ||
      !org ||
      !selectedStoreId ||
      !selectedMaintenanceContext?.key ||
      !selectedMaintenanceContext.integrationConfigurationId
    )
      return;
    let cancelled = false;
    const integrationId = selectedMaintenanceContext.integrationConfigurationId;
    const scopeKey = `${org}:${selectedStoreId}:${selectedMaintenanceContext.key}:${productsRefreshToken}`;
    setMappingDashboard(null);
    setMappingDashboardError(false);
    setMappingFilter("ALL");
    void (async () => {
      try {
        const [items, links] = await Promise.all([
          organizationProductApi.products(org),
          organizationProductApi.mappings(org),
        ]);
        if (!items.success || !links.success)
          throw new Error("Unable to load product links");
        const { operationalMappingIds } = await loadOperationalCandidateIds(
          items.data,
          links.data,
          integrationId,
        );
        if (!cancelled)
          setMappingDashboard({
            scopeKey,
            products: items.data,
            links: links.data.filter(
              (l) =>
                operationalMappingIds.has(l.mappingId) &&
                l.snapshot?.active !== false,
            ),
          });
      } catch {
        if (!cancelled) setMappingDashboardError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    activeSection,
    org,
    selectedStoreId,
    selectedMaintenanceContext?.key,
    productsRefreshToken,
    stores,
    integrations,
    catalogs,
  ]);
  const relinkSourceCatalogId = selectedMaintenanceContext?.productCatalogId;
  const individualRelinkEligibleCatalogIds = catalogs
    .filter(
      (c) =>
        c.active &&
        c.integrationConfigurationId ===
          selectedMaintenanceContext?.integrationConfigurationId,
    )
    .map((c) => c.productCatalogId);
  const relinkEligibleCatalogIds = individualRelinkEligibleCatalogIds.filter(
    (id) => id !== relinkSourceCatalogId,
  );
  const canIndividualRelink =
    !!relinkSourceCatalogId && individualRelinkEligibleCatalogIds.length > 0;
  const canCrossCatalogRelink =
    !!relinkSourceCatalogId && relinkEligibleCatalogIds.length > 0;
  const openBulkRelink = async (focusMappingId?: string) => {
    if (
      bulkRelinkInFlight.current ||
      !relinkSourceCatalogId ||
      !(focusMappingId ? canIndividualRelink : canCrossCatalogRelink) ||
      !selectedMaintenanceContext?.canSynchronize ||
      !selectedMaintenanceContext.integrationConfigurationId ||
      !selectedMaintenanceContext.externalCatalogId ||
      !selectedStoreId
    )
      return;
    bulkRelinkInFlight.current = true;
    const requestedContext = maintenanceContextKey.current;
    const scope = {
      organizationId: org,
      storeId: selectedStoreId,
      integrationConfigurationId:
        selectedMaintenanceContext.integrationConfigurationId,
      externalCatalogId: selectedMaintenanceContext.externalCatalogId,
    };
    setBulkRelinkLoading(true);
    setError(undefined);
    try {
      const [response, mappingResponse] = await Promise.all([
        organizationProductApi.products(org),
        organizationProductApi.mappings(org),
      ]);
      if (!response.success)
        throw new Error(response.error?.message || "Unable to load products.");
      if (!mappingResponse.success)
        throw new Error(
          mappingResponse.error?.message || "Unable to load product links.",
        );
      const { operationalIds, operationalStoreIds, operationalMappingIds } =
        await loadOperationalCandidateIds(
          response.data,
          mappingResponse.data,
          scope.integrationConfigurationId,
        );
      if (maintenanceContextKey.current !== requestedContext)
        throw new Error("Store selection changed. Open bulk relinking again.");
      const activeCatalogIds = new Set(
        catalogs
          .filter(
            (c) =>
              c.active &&
              c.integrationConfigurationId === scope.integrationConfigurationId,
          )
          .map((c) => c.productCatalogId),
      );
      setBulkRelinkContext({
        scope,
        focusMappingId,
        sourceCatalogId: relinkSourceCatalogId,
        eligibleCatalogIds: focusMappingId
          ? individualRelinkEligibleCatalogIds
          : relinkEligibleCatalogIds,
        products: response.data.filter(
          (p) => p.productCatalogId && activeCatalogIds.has(p.productCatalogId),
        ),
        sourceMappings: mappingResponse.data.filter(
          (m) =>
            operationalMappingIds.has(m.mappingId) &&
            m.storeId === scope.storeId &&
            m.integrationConfigurationId === scope.integrationConfigurationId &&
            mappingExternalCatalogId(m) === scope.externalCatalogId,
        ),
        allMappings: mappingResponse.data,
        operationalIds,
        operationalStoreIds,
        operationalMappingIds,
      });
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Unable to load product links.",
      );
    } finally {
      setBulkRelinkLoading(false);
      bulkRelinkInFlight.current = false;
    }
  };
  const openPreviewResolution = async (row: CommerceCatalogSyncPreviewRow) => {
    if (!posPreview || (row.action !== "NEW" && row.action !== "CONFLICT"))
      return;
    setResolvingPreviewRow(row);
    setSelectedCanonicalProductId("");
    setPreviewCandidateSearch(row.productName);
    setPreviewCandidates([]);
    setPreviewIncludeLegacy(false);
    setPreviewOperationalProductIds(new Set());
    setPreviewCandidatesError(undefined);
    setPreviewCandidatesLoading(true);
    try {
      const result = await organizationProductApi.products(org);
      if (!result.success)
        throw new Error(
          result.error?.message ??
            "Could not retrieve existing Memgine Products.",
        );
      const links = await organizationProductApi.mappings(org);
      if (!links.success) throw new Error(links.error.message);
      const { operationalIds } = await loadOperationalCandidateIds(
        result.data,
        links.data,
        posPreview.integrationConfigurationId,
      );
      setPreviewOperationalProductIds(operationalIds);
      setPreviewCandidates(result.data);
    } catch (err) {
      setPreviewCandidatesError(
        err instanceof Error
          ? err.message
          : "Unable to load existing products.",
      );
    } finally {
      setPreviewCandidatesLoading(false);
    }
  };
  const formatMinor = (minor: number, currency: string) =>
    `${currency} ${(minor / 100).toFixed(2)}`;
  // Only compare attributes supplied by the preview API. Never invent a previous value.
  const previewAttributeRows = (row: CommerceCatalogSyncPreviewRow) => {
    const before = row.previousAttributes;
    const after = row.proposedAttributes;
    if (!before || !after) return null;
    const columns: Array<{
      label: string;
      before: string;
      after: string;
      changed: boolean;
    }> = [
      {
        label: "Product name",
        before: before.productName ?? "—",
        after: after.productName ?? "—",
        changed: before.productName !== after.productName,
      },
      {
        label: "SKU",
        before: before.externalSku ?? "—",
        after: after.externalSku ?? "—",
        changed: (before.externalSku ?? null) !== (after.externalSku ?? null),
      },
      {
        label: "Price",
        before: formatMinor(before.unitPriceMinor, before.currencyCode),
        after: formatMinor(after.unitPriceMinor, after.currencyCode),
        changed:
          before.unitPriceMinor !== after.unitPriceMinor ||
          before.currencyCode !== after.currencyCode,
      },
      {
        label: "Description",
        before: before.description ?? "—",
        after: after.description ?? "—",
        changed: (before.description ?? null) !== (after.description ?? null),
      },
      {
        label: "Active",
        before: before.active ? "Yes" : "No",
        after: after.active ? "Yes" : "No",
        changed: before.active !== after.active,
      },
    ];
    return columns;
  };
  const previewChangeSummary = (row: CommerceCatalogSyncPreviewRow) => {
    if (row.action !== "UPDATE") return null;
    const details = previewAttributeRows(row);
    if (!details) return "Change details unavailable";
    const changed = details
      .filter((entry) => entry.changed && entry.label !== "Source updated")
      .map((entry) => entry.label);
    return changed.length
      ? `Changes: ${changed.join(", ")}`
      : "No differences in supplied attributes";
  };
  const previewCategoryLabel = (row: CommerceCatalogSyncPreviewRow) =>
    row.externalCategories?.length
      ? row.externalCategories
          .map(
            (category) => category.categoryName?.trim() || "Unnamed category",
          )
          .join(", ")
      : row.categoryMetadataAvailable
        ? "Uncategorized"
        : "Category metadata unavailable";

  const resolutionCandidates = useMemo(() => {
    if (!resolvingPreviewRow) return [];
    const term = previewCandidateSearch.trim().toLocaleLowerCase();
    const candidates = previewCandidates.filter(
      (product) =>
        product.organizationId === org &&
        product.active &&
        (previewIncludeLegacy ||
          previewOperationalProductIds.has(product.productId)) &&
        (!term ||
          [
            product.productName,
            product.productCode,
            product.sku,
            product.shortCode,
            product.catalogName,
          ].some((value) => value?.toLocaleLowerCase().includes(term))),
    );
    const normalized = (value?: string | null) =>
      value?.trim().toLocaleLowerCase() ?? "";
    const proposed = normalized(resolvingPreviewRow.productName);
    return candidates
      .sort(
        (a, b) =>
          Number(normalized(b.productName) === proposed) -
            Number(normalized(a.productName) === proposed) ||
          a.productName.localeCompare(b.productName),
      )
      .slice(0, 100);
  }, [
    resolvingPreviewRow,
    previewCandidateSearch,
    previewCandidates,
    org,
    previewIncludeLegacy,
    previewOperationalProductIds,
  ]);
  const newPreviewRows = useMemo(
    () =>
      posPreview?.rows.filter(
        (row) =>
          row.action === "NEW" &&
          row.eligibleForApply &&
          row.active &&
          !row.mappingId &&
          !row.canonicalProductId,
      ) ?? [],
    [posPreview],
  );
  const bulkMatchSuggestions = useMemo(() => {
    const byProduct = new Map<string, OrganizationCommerceProductMapping[]>();
    for (const link of bulkEvidenceMappings)
      if (link.productId) {
        const ls = byProduct.get(link.productId) || [];
        ls.push(link);
        byProduct.set(link.productId, ls);
      }
    const rows = newPreviewRows.map((row) => {
      const matches = bulkCandidates
        .filter(
          (candidate) =>
            candidate.active &&
            candidate.organizationId === org &&
            bulkOperationalProductIds.has(candidate.productId),
        )
        .map((product) => {
          const links = byProduct.get(product.productId) || [];
          const evidence = classifyProductMatch(
            {
              name: row.productName,
              sku: row.externalSku,
              shortCode: row.shortCode ?? row.proposedAttributes?.shortCode,
              categories: (row.externalCategories || []).map(
                (c) => c.categoryName || "",
              ),
              hasVariant: !!row.externalVariantId,
              active: row.active,
            },
            {
              names: [
                product.productName,
                ...links.map((l) => l.snapshot?.productName || ""),
              ],
              skus: [
                product.sku || "",
                ...links.map(
                  (l) => l.snapshot?.externalSku || l.externalSku || "",
                ),
              ],
              shortCodes: [
                product.shortCode || "",
                ...links.map((l) => l.snapshot?.shortCode || ""),
              ],
              categories: [
                product.categoryName || "",
                ...links.flatMap((l) =>
                  (l.snapshot?.externalCategories || []).map(
                    (c) => c.categoryName || "",
                  ),
                ),
              ],
              hasVariant: links.some((l) => !!l.externalVariantId),
              alreadyLinkedInSourceStore: links.some(
                (l) => l.storeId === selectedSyncStoreId,
              ),
            },
          );
          return { product, evidence };
        })
        .filter((x) => x.evidence.relevant);
      return {
        row,
        candidates: matches.map((x) => x.product),
        suggested:
          matches.length === 1 && matches[0].evidence.reliable
            ? matches[0].product
            : null,
      };
    });
    const counts = new Map<string, number>();
    rows.forEach((r) => {
      if (r.suggested)
        counts.set(
          r.suggested.productId,
          (counts.get(r.suggested.productId) || 0) + 1,
        );
    });
    return rows.map((r) => ({
      ...r,
      suggested:
        r.suggested && counts.get(r.suggested.productId) === 1
          ? r.suggested
          : null,
    }));
  }, [
    newPreviewRows,
    bulkCandidates,
    bulkEvidenceMappings,
    org,
    bulkOperationalProductIds,
    selectedSyncStoreId,
  ]);
  // Compact summary uses only mappings to assigned active Store catalog sources.
  const bulkSuggestionStoreSummary = (candidates: OrganizationProduct[]) => {
    const storeIds = new Set<string>();
    for (const candidate of candidates) {
      bulkOperationalStoreIds
        .get(candidate.productId)
        ?.forEach((id) => storeIds.add(id));
    }
    if (storeIds.size > 1) return ` · ${storeIds.size} stores`;
    if (storeIds.size === 1) {
      const storeId = [...storeIds][0];
      return ` · ${stores.find((store) => store.id === storeId)?.name || "1 store"}`;
    }
    return candidates.length ? " · No operational POS store link" : "";
  };
  // W230-D: candidate categories belong to the external Store snapshot, not
  // necessarily the Memgine Product (whose POS-managed category may be NULL).
  const candidateExternalLinks = (productId: string) =>
    bulkEvidenceMappings.filter(
      (mapping) => mapping.active && mapping.productId === productId,
    );
  const candidateCategoryLabel = (
    mapping: OrganizationCommerceProductMapping,
  ) => {
    const snapshot = mapping.snapshot;
    if (!snapshot || !snapshot.categoryMetadataAvailable)
      return "Category unavailable";
    return snapshot.externalCategories?.length
      ? snapshot.externalCategories
          .map(
            (category) => category.categoryName?.trim() || "Unnamed category",
          )
          .join(", ")
      : "Uncategorized";
  };
  const candidateStoreLabel = (mapping: OrganizationCommerceProductMapping) => {
    const store = stores.find((item) => item.id === mapping.storeId);
    if (!store)
      return mapping.storeId
        ? "Store name unavailable"
        : "Organization-wide link";
    return isActiveProductStore(store)
      ? store.name
      : `${store.name} (inactive store)`;
  };
  const bulkSelectedEntries = useMemo(
    () =>
      bulkMatchSuggestions.flatMap(({ row }) => {
        const product = bulkCandidates.find(
          (candidate) =>
            candidate.active &&
            candidate.organizationId === org &&
            candidate.productId === bulkSelections[row.rowId] &&
            (bulkIncludeLegacy ||
              bulkOperationalProductIds.has(candidate.productId)),
        );
        return product ? [{ row, product }] : [];
      }),
    [
      bulkMatchSuggestions,
      bulkSelections,
      bulkCandidates,
      org,
      bulkIncludeLegacy,
      bulkOperationalProductIds,
    ],
  );
  const bulkCategoryOptions = useMemo(
    () =>
      [
        ...new Set(
          newPreviewRows.flatMap((row) =>
            (row.externalCategories ?? []).map(
              (c) => c.categoryName?.trim() || "Unnamed category",
            ),
          ),
        ),
      ].sort(),
    [newPreviewRows],
  );
  const bulkVisibleRows = bulkMatchSuggestions.filter(
    ({ row, candidates, suggested }) => {
      const selected =
        Boolean(bulkSelections[row.rowId]) || bulkCreateIds.includes(row.rowId);
      const term = bulkSearch.trim().toLocaleLowerCase();
      return (
        (!term ||
          [
            row.productName,
            row.externalSku,
            row.externalProductId,
            row.externalVariantId,
            previewCategoryLabel(row),
          ].some((v) => v?.toLocaleLowerCase().includes(term))) &&
        (!bulkCategory ||
          (row.externalCategories ?? []).some(
            (c) =>
              (c.categoryName?.trim() || "Unnamed category") === bulkCategory,
          )) &&
        (bulkFilter === "ALL" ||
          (bulkFilter === "SELECTED" && selected) ||
          (bulkFilter === "UNIQUE" && !!suggested) ||
          (bulkFilter === "MULTIPLE" && candidates.length > 0 && !suggested) ||
          (bulkFilter === "NONE" && candidates.length === 0))
      );
    },
  );
  const bulkNewIds = bulkCreateIds.filter(
    (id) =>
      newPreviewRows.some(
        (r) =>
          r.rowId === id && r.active && !r.mappingId && !r.canonicalProductId,
      ) && !bulkSelections[id],
  );
  const bulkCount = bulkNewIds.length + bulkSelectedEntries.length;
  // Filters change visibility, not the selected synchronization batch.
  const bulkSelectedRowIds = new Set([
    ...bulkNewIds,
    ...bulkSelectedEntries.map(({ row }) => row.rowId),
  ]);
  const bulkVisibleRowIds = new Set(
    bulkVisibleRows.map(({ row }) => row.rowId),
  );
  const bulkHiddenSelectedIds = [...bulkSelectedRowIds].filter(
    (id) => !bulkVisibleRowIds.has(id),
  );
  const bulkHiddenSelectedCount = bulkHiddenSelectedIds.length;
  const showAllBulkSelected = () => {
    if (bulkSaving || bulkRetryLocked || bulkInFlight.current) return;
    setBulkSearch("");
    setBulkCategory("");
    setBulkFilter("SELECTED");
  };
  const clearHiddenBulkSelections = () => {
    if (bulkSaving || bulkRetryLocked || bulkInFlight.current) return;
    const hiddenIds = new Set(bulkHiddenSelectedIds);
    setBulkCreateIds((old) => old.filter((id) => !hiddenIds.has(id)));
    setBulkSelections((old) =>
      Object.fromEntries(
        Object.entries(old).filter(([id]) => !hiddenIds.has(id)),
      ),
    );
    setBulkReviewConfirmed(false);
  };
  const bulkCanSync = Boolean(
    bulkCandidatesReady &&
    posPreview?.fullCatalogComplete &&
    posPreview.status === "READY" &&
    !previewExpired &&
    blockingPreviewRows.length === 0 &&
    bulkCount > 0 &&
    bulkCount <= 500,
  );
  const bulkChoose = (id: string, productId: string) => {
    setBulkReviewConfirmed(false);
    setBulkCreateIds((old) => old.filter((v) => v !== id));
    setBulkSelections((old) => ({ ...old, [id]: productId }));
  };
  const bulkCreate = (ids: string[]) => {
    if (
      !bulkCandidatesReady ||
      bulkSaving ||
      bulkRetryLocked ||
      bulkInFlight.current
    )
      return;
    const eligible = new Set(newPreviewRows.map((row) => row.rowId));
    ids = [...new Set(ids)].filter((id) => eligible.has(id));
    if (!ids.length) return;
    const nextIds = new Set([...bulkSelectedRowIds, ...ids]);
    if (nextIds.size > 500) {
      setBulkError(
        "Select at most 500 products per batch. Clear some selections first.",
      );
      return;
    }
    setBulkError(undefined);
    setBulkReviewConfirmed(false);
    setBulkSelections((old) => {
      const next = { ...old };
      ids.forEach((id) => delete next[id]);
      return next;
    });
    setBulkCreateIds((old) => [...new Set([...old, ...ids])]);
  };
  const bulkClear = (id: string) => {
    setBulkReviewConfirmed(false);
    setBulkCreateIds((old) => old.filter((v) => v !== id));
    setBulkSelections((old) => {
      const next = { ...old };
      delete next[id];
      return next;
    });
  };
  const openBulkMatching = async (focusRowId?: string) => {
    if (!posPreview || previewExpired || bulkBatch.current) return;
    setBulkSearch("");
    setBulkFilter("ALL");
    setBulkCategory("");
    setBulkCreateIds([]);
    setBulkTargetSearch({});
    setBulkOpenTarget(focusRowId || "");
    setBulkRetryLocked(false);
    setBulkError(undefined);
    setBulkSelections({});
    setBulkReviewConfirmed(false);
    setBulkCandidates([]);
    setBulkEvidenceMappings([]);
    setBulkIncludeLegacy(false);
    setBulkCandidatesReady(false);
    setBulkOperationalProductIds(new Set());
    setBulkOperationalStoreIds(new Map());
    setSyncReview(false);
    setSyncExpandedRow("");
    setSyncHelp(false);
    setShowBulkMatching(true);
    setBulkCandidatesLoading(true);
    try {
      const response = await organizationProductApi.products(org);
      if (!response.success) {
        setBulkError(
          response.error?.message || "Unable to find Memgine Products.",
        );
      } else {
        const freshMappings = await organizationProductApi.mappings(org);
        if (!freshMappings.success)
          throw new Error("Unable to verify product links.");
        const { operationalIds, operationalStoreIds, operationalMappingIds } =
          await loadOperationalCandidateIds(
            response.data,
            freshMappings.data,
            posPreview.integrationConfigurationId,
          );
        setBulkEvidenceMappings(
          freshMappings.data.filter(
            (m) =>
              operationalMappingIds.has(m.mappingId) &&
              m.snapshot?.active !== false,
          ),
        );
        setBulkOperationalProductIds(operationalIds);
        setBulkOperationalStoreIds(operationalStoreIds);
        setBulkCandidates(response.data);
        setBulkCandidatesReady(true);
      }
    } catch (err) {
      setBulkError(
        err instanceof Error
          ? err.message
          : "Unable to search existing Memgine Products.",
      );
    } finally {
      setBulkCandidatesLoading(false);
    }
  };
  const syncBulkSelected = async () => {
    if (removalInFlight.current || mappingRemoval) return;
    if (bulkInFlight.current || !posPreview || bulkSaving) return;
    if (
      !bulkBatch.current &&
      (!bulkCanSync || !bulkReviewConfirmed || bulkCandidatesLoading)
    )
      return;
    bulkInFlight.current = true;
    setBulkSaving(true);
    setBulkError(undefined);
    try {
      if (!bulkBatch.current) {
        const rowIds = [
          ...bulkNewIds,
          ...bulkSelectedEntries.map((e) => e.row.rowId),
        ];
        if (bulkSelectedEntries.length) {
          const resolved = await organizationProductApi.resolvePosCatalogBulk(
            org,
            posPreview.previewId,
            {
              selections: bulkSelectedEntries.map(({ row, product }) => ({
                rowId: row.rowId,
                canonicalProductId: product.productId,
                expectedCanonicalProductVersionNo: product.versionNo,
              })),
            },
          );
          if (
            !resolved.success ||
            resolved.data.resolvedCount !== bulkSelectedEntries.length
          ) {
            // No product writes occur in bulk-resolve. Invalidate the local preview
            // rather than retrying a potentially already-resolved NEW row.
            setPosPreview(null);
            setPartialSelections([]);
            setPreviewLinkNotice(undefined);
            setShowBulkMatching(false);
            setShowPosSync(true);
            setError(
              "Link confirmation could not be verified. Fetch a fresh preview before continuing. No partial apply was requested.",
            );
            return;
          }
        }
        bulkBatch.current = {
          org,
          previewId: posPreview.previewId,
          rowIds,
          createRowIds: [...bulkNewIds],
          key: `selective-sync-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        };
        setBulkRetryLocked(true);
      }
      const batch = bulkBatch.current;
      if (!batch) return;
      const result = await reviewedCatalogApply(batch.org, batch.previewId, {
        approved: true,
        idempotencyKey: batch.key,
        rowIds: batch.rowIds,
        createRowIds: batch.createRowIds,
      });
      if (!result.success) {
        setBulkError(
          result.error?.message ||
            "Synchronization not confirmed. Retry the same batch; selections are locked.",
        );
        return;
      }
      bulkBatch.current = null;
      setBulkRetryLocked(false);
      setShowBulkMatching(false);
      setPosPreview(null);
      setPartialSelections([]);
      setBulkSelections({});
      setBulkCreateIds([]);
      setBulkReviewConfirmed(false);
      setPreviewLinkNotice(undefined);
      partialIdempotencyKey.current = null;
      setSuccessMessage(
        `Selective synchronization complete: ${result.data.createdCount} new product${result.data.createdCount === 1 ? "" : "s"} created, ${result.data.mappedCount - result.data.createdCount} existing product${result.data.mappedCount - result.data.createdCount === 1 ? "" : "s"} linked. Generate a fresh preview to continue.`,
      );
      setShowPosSync(true);
      try {
        await load();
      } catch {
        /* Apply already confirmed; do not retry it. */
      }
    } catch {
      if (bulkBatch.current) {
        setBulkError(
          "Synchronization outcome uncertain. Retry the same batch to confirm the outcome.",
        );
      } else {
        setPosPreview(null);
        setPartialSelections([]);
        setPreviewLinkNotice(undefined);
        setShowBulkMatching(false);
        setShowPosSync(true);
        setError(
          "Link confirmation outcome uncertain. Fetch a fresh preview before continuing. No partial apply was requested.",
        );
      }
    } finally {
      bulkInFlight.current = false;
      setBulkSaving(false);
    }
  };
  const canonicalCategories = useMemo(() => {
    const byId = new Map<string, string>();

    products
      .filter(
        (item) =>
          item.productCatalogId === catalogId &&
          Boolean(item.productCatalogCategoryId),
      )
      .forEach((item) => {
        const id = item.productCatalogCategoryId!;
        byId.set(id, item.categoryName ?? id);
      });

    return [...byId.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [products, catalogId]);
  const externalCategories = useMemo(() => {
    const byId = new Map<string, CommerceCatalogSyncExternalCategory>();
    posPreview?.rows.forEach((row) =>
      row.externalCategories?.forEach((category) =>
        byId.set(category.externalCategoryId, category),
      ),
    );
    return [...byId.values()].sort((a, b) =>
      (a.categoryName ?? a.externalCategoryId).localeCompare(
        b.categoryName ?? b.externalCategoryId,
      ),
    );
  }, [posPreview]);
  const loadCategoryCorrespondences = async () => {
    if (!selectedSyncIntegrationId || !catalogId) return;
    const result = await organizationProductApi.categoryCorrespondences(
      org,
      selectedSyncIntegrationId,
      catalogId,
    );
    if (!result.success) {
      setError(result.error?.message ?? "Unable to load category mappings.");
      return;
    }
    setCategoryCorrespondences(result.data);
  };
  const openCategoryCorrespondences = async () => {
    await loadCategoryCorrespondences();
    setAvailableExternalCategories(externalCategories);
    setSelectedExternalCategory(null);
    setSelectedCanonicalCategoryId("");
    setShowCategoryCorrespondences(true);
  };
  const saveCategoryCorrespondence = async () => {
    if (
      !selectedExternalCategory ||
      !selectedCanonicalCategoryId ||
      !selectedSyncIntegrationId ||
      !catalogId
    )
      return;
    setSavingCategoryCorrespondence(true);
    const existing = categoryCorrespondences.find(
      (item) =>
        item.externalCategoryId === selectedExternalCategory.externalCategoryId,
    );
    const result = await organizationProductApi.saveCategoryCorrespondence(
      org,
      selectedSyncIntegrationId,
      catalogId,
      {
        externalCategoryId: selectedExternalCategory.externalCategoryId,
        externalCategoryName: selectedExternalCategory.categoryName,
        externalParentCategoryId:
          selectedExternalCategory.parentExternalCategoryId,
        productCatalogCategoryId: selectedCanonicalCategoryId,
        versionNo: existing?.versionNo,
      },
    );
    setSavingCategoryCorrespondence(false);
    if (!result.success) {
      setError(result.error?.message ?? "Unable to save category mapping.");
      return;
    }
    await loadCategoryCorrespondences();
    setPosPreview(null);
    setSuccessMessage(
      "Category mapping saved. Generate a fresh preview before applying synchronization.",
    );
  };
  const deactivateCategoryCorrespondence = async (
    item: CommerceCatalogCategoryCorrespondence,
  ) => {
    const result =
      await organizationProductApi.deactivateCategoryCorrespondence(
        org,
        item.correspondenceId,
        item.versionNo,
      );
    if (!result.success) {
      setError(result.error?.message ?? "Unable to remove category mapping.");
      return;
    }
    await loadCategoryCorrespondences();
    setPosPreview(null);
    setCorrespondenceToDeactivate(null);
    setSuccessMessage(
      "Category mapping removed. Generate a fresh preview before applying synchronization.",
    );
  };
  const resolvePreviewRow = async () => {
    if (!posPreview || !resolvingPreviewRow || !selectedCanonicalProductId)
      return;
    const product = resolutionCandidates.find(
      (item) => item.productId === selectedCanonicalProductId,
    );
    if (!product) return;
    setSavingResolution(true);
    const result = await organizationProductApi.resolvePosCatalogConflict(
      org,
      posPreview.previewId,
      resolvingPreviewRow.rowId,
      {
        canonicalProductId: product.productId,
        expectedCanonicalProductVersionNo: product.versionNo,
      },
    );
    setSavingResolution(false);
    if (!result.success) {
      setError(
        result.error?.message ?? "Unable to save the catalog resolution.",
      );
      return;
    }
    const previousAction = resolvingPreviewRow.action;
    setPosPreview((current) =>
      current
        ? {
            ...current,
            rows: current.rows.map((row) =>
              row.rowId === resolvingPreviewRow.rowId
                ? {
                    ...row,
                    canonicalProductId: product.productId,
                    action: "MATCHED",
                    eligibleForApply: true,
                    reason:
                      "Administrator explicitly linked existing Memgine Product",
                  }
                : row,
            ),
            summary: {
              ...current.summary,
              [previousAction]: Math.max(
                0,
                (current.summary[previousAction] ?? 0) - 1,
              ),
              MATCHED: (current.summary.MATCHED ?? 0) + 1,
            },
          }
        : current,
    );
    setPreviewLinkNotice(
      `${resolvingPreviewRow.productName} linked to an existing Memgine Product in this preview. View under Matched or All records. The link takes effect only on Apply.`,
    );
    setPreviewAction("MATCHED");
    setPreviewSearch(resolvingPreviewRow.productName);
    setResolvingPreviewRow(null);
    setSelectedCanonicalProductId("");
  };
  const resetPosSync = () => {
    setShowPosSync(false);
    setSelectedSyncIntegrationId("");
    setSelectedSyncStoreId(null);
    setPosPreview(null);
    setPreviewSearch("");
    setPreviewAction("CHANGES");
    setApplyUncertain(false);
    setPreviewExpired(false);
    setPreviewListScrolled(false);
    applyIdempotencyKey.current = null;
  };
  // Removal is independent of catalogue Apply. A current mapping identity,
  // explicit confirmation and the existing server-side guards are required.
  const removalMutationBlocked = () =>
    removalInFlight.current ||
    refreshInFlight.current ||
    previewLoading ||
    applyingPreview ||
    partialSaving ||
    bulkSaving ||
    savingResolution ||
    bulkRelinkLoading ||
    Boolean(bulkRelinkContext) ||
    resolvingMapping ||
    showApplyConfirmation ||
    showPartialConfirmation ||
    Boolean(
      posPreview &&
      (applyUncertain ||
        previewExpired ||
        partialIdempotencyKey.current ||
        bulkRetryLocked ||
        bulkBatch.current),
    );

  const canRemoveMapping = (link: OrganizationCommerceProductMapping) =>
    Boolean(
      link.mappingId &&
      link.productId &&
      link.storeId &&
      link.integrationConfigurationId &&
      mappingExternalCatalogId(link),
    );

  const previewMapping = (row: CommerceCatalogSyncPreviewRow) => {
    if (
      !row.mappingId ||
      !posPreview?.storeId ||
      posPreview.status !== "READY" ||
      posPreview.organizationId !== org ||
      !selectedMaintenanceContext?.canSynchronize ||
      selectedMaintenanceContext.storeId !== posPreview.storeId ||
      selectedMaintenanceContext.integrationConfigurationId !==
        posPreview.integrationConfigurationId ||
      selectedMaintenanceContext.productCatalogId !==
        posPreview.productCatalogId
    )
      return undefined;
    return mappings.find(
      (link) =>
        canRemoveMapping(link) &&
        link.mappingId === row.mappingId &&
        link.storeId === posPreview.storeId &&
        link.integrationConfigurationId ===
          posPreview.integrationConfigurationId &&
        mappingExternalCatalogId(link) ===
          selectedMaintenanceContext.externalCatalogId &&
        link.externalProductId === row.externalProductId &&
        (link.externalVariantId ?? null) === (row.externalVariantId ?? null),
    );
  };

  const requestMappingRemoval = (
    link: OrganizationCommerceProductMapping,
    row?: CommerceCatalogSyncPreviewRow,
  ) => {
    if (
      !org ||
      removalMutationBlocked() ||
      mappingRemoval ||
      !canRemoveMapping(link) ||
      !link.storeId ||
      !link.productId
    )
      return;
    const externalCatalogId = mappingExternalCatalogId(link);
    if (!externalCatalogId) return;
    const samePreviewScope = Boolean(
      posPreview &&
      posPreview.organizationId === org &&
      posPreview.storeId === link.storeId &&
      posPreview.integrationConfigurationId ===
        link.integrationConfigurationId &&
      selectedMaintenanceContext?.externalCatalogId === externalCatalogId &&
      selectedMaintenanceContext?.productCatalogId ===
        posPreview.productCatalogId,
    );
    const matchingCatalog = catalogs.find(
      (c) =>
        c.organizationId === org &&
        c.integrationConfigurationId === link.integrationConfigurationId &&
        c.externalCatalogId === externalCatalogId,
    );
    setMappingRemovalError(undefined);
    setPreviewDetailsRow(null);
    setMappingRemoval({
      organizationId: org,
      mappingId: link.mappingId,
      productId: link.productId,
      productName:
        row?.productName ||
        link.snapshot?.productName ||
        dashboardProducts.get(link.productId)?.productName ||
        link.externalSku ||
        link.externalProductId,
      storeId: link.storeId,
      integrationId: link.integrationConfigurationId,
      externalCatalogId,
      productCatalogId:
        samePreviewScope && posPreview
          ? posPreview.productCatalogId
          : matchingCatalog?.productCatalogId || "",
      externalProductId: link.externalProductId,
      externalVariantId: link.externalVariantId ?? null,
      previewId: samePreviewScope ? posPreview?.previewId : undefined,
      sourceMissing: row?.action === "MISSING",
    });
  };

  const renderRemoveMapping = (row: CommerceCatalogSyncPreviewRow) => {
    const link = previewMapping(row);
    return link ? (
      <Button
        label="Remove mapping"
        size="sm"
        variant="outline"
        disabled={
          mappingRemovalBusy ||
          Boolean(mappingRemoval) ||
          removalMutationBlocked()
        }
        onPress={() => requestMappingRemoval(link, row)}
      />
    ) : null;
  };

  // Check the current mapping's exact identity before DELETE. Do not require
  // the product to be missing: administrators may intentionally unlink it.
  const verifyMappingForRemoval = async (target: MappingRemovalTarget) => {
    if (refreshOrg.current !== target.organizationId)
      throw new Error("Organization changed. Open the product again.");
    const links = await organizationProductApi.mappings(target.organizationId);
    if (!links.success)
      throw new Error(
        links.error?.message || "Unable to verify the current mapping.",
      );
    const link = links.data.find((m) => m.mappingId === target.mappingId);
    if (
      !link ||
      link.productId !== target.productId ||
      link.storeId !== target.storeId ||
      link.integrationConfigurationId !== target.integrationId ||
      mappingExternalCatalogId(link) !== target.externalCatalogId ||
      link.externalProductId !== target.externalProductId ||
      (link.externalVariantId ?? null) !== target.externalVariantId
    ) {
      throw new Error(
        "The mapping changed or was removed. Refresh and review it again.",
      );
    }
    if (refreshOrg.current !== target.organizationId)
      throw new Error("Organization changed. Open the product again.");
  };

  const requestDetailMappingRemoval = (mappingId: string) => {
    if (!detailData?.verified) return;
    const link = detailData.links.find((m) => m.mappingId === mappingId);
    if (link) requestMappingRemoval(link);
  };

  const confirmMappingRemoval = async () => {
    const target = mappingRemoval;
    if (
      !target ||
      removalInFlight.current ||
      refreshOrg.current !== target.organizationId
    )
      return;
    if (
      target.previewId &&
      (posPreview?.previewId !== target.previewId ||
        maintenanceContextKey.current !== selectedMaintenanceContext?.key)
    ) {
      setMappingRemovalError(
        "The synchronization context changed. Generate a fresh preview.",
      );
      return;
    }
    removalInFlight.current = true;
    setMappingRemovalBusy(true);
    setMappingRemovalError(undefined);
    setError(undefined);
    setSuccessMessage(undefined);
    let removed = false;
    try {
      await verifyMappingForRemoval(target);
      if (refreshOrg.current !== target.organizationId) return;
      const response = await organizationProductApi.deactivateMapping(
        target.organizationId,
        target.mappingId,
      );
      if (!response.success)
        throw new Error(
          response.error?.message ||
            "Mapping removal was not confirmed. Refresh before retrying.",
        );
      if (response.data !== true)
        throw new Error(
          "Mapping removal was not confirmed. Refresh before retrying.",
        );
      removed = true;
      if (refreshOrg.current !== target.organizationId) return;
      const remaining = (links: OrganizationCommerceProductMapping[]) =>
        links.filter((m) => m.mappingId !== target.mappingId);
      setMappings(remaining);
      setDetailData((current) =>
        current ? { ...current, links: remaining(current.links) } : current,
      );
      setDetailMappingId((current) =>
        current === target.mappingId ? undefined : current,
      );
      setProductsRefreshToken((current) => current + 1);
      setSuccessMessage(
        `${target.productName}: mapping removed from ${stores.find((s) => s.id === target.storeId)?.name || "the Store"}.`,
      );

      // The database expires existing previews for this exact POS identity.
      // Do not keep old row decisions or idempotency keys after removal.
      if (target.previewId) {
        setPosPreview(null);
        setPreviewDetailsRow(null);
        setShowReviewChanges(false);
        setShowApplyConfirmation(false);
        setShowPartialConfirmation(false);
        setResolvingPreviewRow(null);
        setPartialSelections([]);
        setPartialError(undefined);
        partialIdempotencyKey.current = null;
        applyIdempotencyKey.current = null;
        setPreviewLinkNotice(undefined);
        setBulkSelections({});
        setBulkCreateIds([]);
        setBulkReviewConfirmed(false);
        setPreviewExpired(false);
        setApplyUncertain(false);
        setPreviewSearch("");
        setPreviewAction(target.sourceMissing ? "MISSING" : "CHANGES");
        const fresh = await organizationProductApi.previewPosCatalog(
          target.organizationId,
          target.integrationId,
          {
            productCatalogId: target.productCatalogId,
            storeId: target.storeId,
          },
        );
        if (refreshOrg.current !== target.organizationId) return;
        if (
          !fresh.success ||
          fresh.data.organizationId !== target.organizationId ||
          fresh.data.storeId !== target.storeId ||
          fresh.data.integrationConfigurationId !== target.integrationId ||
          fresh.data.productCatalogId !== target.productCatalogId ||
          fresh.data.status !== "READY" ||
          !fresh.data.fullCatalogComplete
        ) {
          setError(
            "Mapping removed. A fresh complete preview could not be loaded; fetch the POS catalog again.",
          );
        } else if (
          maintenanceContextKey.current === selectedMaintenanceContext?.key &&
          maintenanceStoreId.current === target.storeId
        ) {
          setPosPreview(fresh.data);
        }
      }
      // Refresh the organization list and derived counts. The Memgine product
      // and every other mapping remain untouched.
      if (refreshOrg.current === target.organizationId) await load();
    } catch (e) {
      if (refreshOrg.current !== target.organizationId) return;
      const message =
        e instanceof Error ? e.message : "Mapping removal was not confirmed.";
      if (removed) {
        setError(`Mapping removed. Refresh the catalog: ${message}`);
      } else {
        setMappingRemovalError(message);
      }
    } finally {
      if (removed && refreshOrg.current === target.organizationId)
        setMappingRemoval(null);
      removalInFlight.current = false;
      setMappingRemovalBusy(false);
    }
  };

  const fetchPosPreview = async () => {
    if (removalInFlight.current || mappingRemoval) return;
    if (
      !catalogId ||
      !selectedMaintenanceContext?.canSynchronize ||
      selectedMaintenanceContext.productCatalogId !== catalogId ||
      selectedMaintenanceContext.integrationConfigurationId !==
        selectedSyncIntegrationId ||
      selectedSyncStoreId !== selectedStoreId
    ) {
      setError(
        "Select one verified Store catalog maintenance context before generating a preview.",
      );
      return;
    }
    setPreviewLoading(true);
    setError(undefined);
    setSuccessMessage(undefined);
    const result = await organizationProductApi.previewPosCatalog(
      org,
      selectedSyncIntegrationId,
      { productCatalogId: catalogId, storeId: selectedSyncStoreId },
    );
    setPreviewLoading(false);
    if (!result.success) {
      setError(
        result.error?.message ?? "Unable to fetch the POS catalog preview.",
      );
      return;
    }
    setPartialSelections([]);
    setPartialError(undefined);
    partialIdempotencyKey.current = null;
    setPosPreview(result.data);
    setPreviewLinkNotice(undefined);
    setShowPosSync(false);
    setPreviewSearch("");
    setPreviewAction("CHANGES");
    setApplyUncertain(false);
    setPreviewExpired(false);
    applyIdempotencyKey.current = null;
  };
  const applyPosPreview = async () => {
    if (
      removalInFlight.current ||
      mappingRemoval ||
      !posPreview ||
      blockingPreviewRows.length > 0
    )
      return;
    if (
      !applyUncertain &&
      posPreview.rows.some(
        (r) => r.action === "NEW" && r.eligibleForApply && r.active,
      )
    ) {
      setShowApplyConfirmation(false);
      setError(
        "Review new products before synchronizing. Choose Link existing or Create new for each selected product.",
      );
      return;
    }
    if (!applyIdempotencyKey.current) {
      applyIdempotencyKey.current = `catalog-sync-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
    setApplyingPreview(true);
    setApplyUncertain(false);
    setError(undefined);
    const result = await organizationProductApi.applyPosCatalogSync(
      org,
      posPreview.previewId,
      {
        approved: true,
        idempotencyKey: applyIdempotencyKey.current,
      },
    );
    setApplyingPreview(false);
    if (!result.success) {
      const code = result.error?.code?.toUpperCase() ?? "";
      const message = result.error?.message ?? "";
      setPreviewExpired(
        code.includes("EXPIRED") ||
          code.includes("STALE") ||
          /expired|stale/i.test(message),
      );
      setApplyUncertain(true);
      setShowApplyConfirmation(false);
      setError(
        message ||
          "We could not confirm the catalog sync outcome. Retry uses the same approval key.",
      );
      return;
    }
    setShowApplyConfirmation(false);
    setSuccessMessage(
      `Catalog sync applied: ${result.data.createdCount} created, ${result.data.appliedCount} updated, ${result.data.mappedCount} mappings changed.`,
    );
    setPosPreview(null);
    applyIdempotencyKey.current = null;
    await load();
  };
  const activeMappingsForProduct = (item: OrganizationProduct) => {
    const integrationConfigurationId =
      selectedMaintenanceContext?.integrationConfigurationId;
    if (!integrationConfigurationId) return [];
    return mappings.filter(
      (mapping) =>
        mapping.active &&
        mapping.productId === item.productId &&
        mapping.integrationConfigurationId === integrationConfigurationId &&
        mappingExternalCatalogId(mapping) ===
          selectedMaintenanceContext?.externalCatalogId,
    );
  };
  const activeStoreScopeMappings = (item: OrganizationProduct) =>
    activeMappingsForProduct(item).filter(
      (mapping) => mapping.storeId === selectedStoreId,
    );
  // W230-B1: external attributes are always read from the mapping's own snapshot.
  const selectedSnapshotForProduct = (item: OrganizationProduct) =>
    activeStoreScopeMappings(item).length === 1
      ? activeStoreScopeMappings(item)[0].snapshot
      : null;
  const productCategoryLabel = (item: OrganizationProduct) => {
    const snapshot = selectedSnapshotForProduct(item);
    if (!snapshot) return item.categoryName || "Uncategorized";
    if (!snapshot.categoryMetadataAvailable) return "Category unavailable";
    return snapshot.externalCategories?.length
      ? snapshot.externalCategories
          .map((c) => c.categoryName?.trim() || c.externalCategoryId)
          .join(", ")
      : "Uncategorized";
  };
  const activeOrganizationScopeMappings = (item: OrganizationProduct) =>
    activeMappingsForProduct(item).filter((mapping) => !mapping.storeId);
  const mappingHealth = (item: OrganizationProduct): ProductMappingHealth => {
    if (
      !selectedStoreId ||
      !selectedMaintenanceContext?.integrationConfigurationId
    ) {
      return {
        label: "Not applicable",
        detail: "Select a configured POS catalog to review mappings.",
      };
    }

    const storeMappings = activeStoreScopeMappings(item);
    if (storeMappings.length > 1) {
      return {
        label: "Needs attention",
        detail: `${storeMappings.length} active Store-specific mappings`,
        scope: "STORE",
        effectiveMappings: storeMappings,
      };
    }
    if (storeMappings.length === 1) {
      return {
        label: "Linked to Business System",
        detail: "Store-specific mapping",
        scope: "STORE",
        effectiveMappings: storeMappings,
      };
    }

    const organizationMappings = activeOrganizationScopeMappings(item);
    if (organizationMappings.length > 1) {
      return {
        label: "Needs attention",
        detail: `${organizationMappings.length} active organization-wide mappings`,
        scope: "ORGANIZATION",
        effectiveMappings: organizationMappings,
      };
    }
    if (organizationMappings.length === 1) {
      return {
        label: "Linked to Business System",
        detail: "Organization-wide mapping",
        scope: "ORGANIZATION",
        effectiveMappings: organizationMappings,
      };
    }
    return {
      label: "Not linked",
      detail: "No active mapping for this Store and integration.",
    };
  };
  const canFixOrganizationScopeMapping = (item: OrganizationProduct) => {
    const health = mappingHealth(item);
    return (
      health.label === "Needs attention" &&
      health.scope === "ORGANIZATION" &&
      (health.effectiveMappings?.length ?? 0) > 1
    );
  };
  const recommendedMappingIds = (item: OrganizationProduct) => {
    const canonicalSku = item.sku?.trim().toUpperCase();
    if (!canonicalSku) return [];
    return activeOrganizationScopeMappings(item)
      .filter(
        (mapping) => mapping.externalSku?.trim().toUpperCase() === canonicalSku,
      )
      .map((mapping) => mapping.mappingId);
  };
  const openMappingFix = (item: OrganizationProduct) => {
    const recommendedIds = recommendedMappingIds(item);
    setError(undefined);
    setSuccessMessage(undefined);
    setSelectedMappingId(recommendedIds.length === 1 ? recommendedIds[0] : "");
    setShowMappingFixTechnicalDetails(false);
    setMappingProduct(item);
  };
  const resolveMapping = async () => {
    if (!mappingProduct || !selectedMappingId) {
      setError("Choose the one active mapping to keep.");
      return;
    }
    setResolvingMapping(true);
    const result = await organizationProductApi.resolveMapping(
      org,
      mappingProduct.productId,
      selectedMappingId,
    );
    setResolvingMapping(false);
    if (!result.success) {
      setError(result.error?.message);
      return;
    }
    setMappingProduct(null);
    setSelectedMappingId("");
    setSuccessMessage("Mapping fixed.");
    await load();
  };
  const saveCatalog = async () => {
    if (!catalog.catalogName?.trim()) {
      setError("Catalog Name is required.");
      return;
    }
    if (catalogSetupContext) {
      const currentContext = maintenanceContexts.find(
        (context) => context.key === catalogSetupContext.key,
      );
      const alreadyLinked = catalogs.some(
        (item) =>
          item.integrationConfigurationId ===
            catalogSetupContext.integrationConfigurationId &&
          item.externalCatalogId === catalogSetupContext.externalCatalogId,
      );
      if (
        selectedStoreId !== catalogSetupContext.storeId ||
        selectedMaintenanceContextKey !== catalogSetupContext.key ||
        !currentContext ||
        currentContext.available ||
        !catalogSetupContext.integrationConfigurationId ||
        !catalogSetupContext.externalCatalogId ||
        alreadyLinked
      ) {
        setError(
          "This Store catalog configuration changed or is already linked. Refresh the selected Store before setting up a catalog.",
        );
        return;
      }
      const [configurationResult, catalogsResult] = await Promise.all([
        organizationPoyntOperationalApi.configurations(
          org,
          catalogSetupContext.integrationConfigurationId,
        ),
        organizationProductApi.catalogs(org),
      ]);
      const verifiedConfiguration = configurationResult.success
        ? configurationResult.data.find(
            (configuration) =>
              configuration.storeId === catalogSetupContext.storeId &&
              configuration.effectiveCatalogId?.trim() ===
                catalogSetupContext.externalCatalogId,
          )
        : null;
      const refreshedLinkExists = catalogsResult.success
        ? catalogsResult.data.some(
            (item) =>
              item.integrationConfigurationId ===
                catalogSetupContext.integrationConfigurationId &&
              item.externalCatalogId === catalogSetupContext.externalCatalogId,
          )
        : true;
      if (!verifiedConfiguration || refreshedLinkExists) {
        setError(
          "This Store catalog configuration changed or is already linked. Refresh the selected Store before setting up a catalog.",
        );
        return;
      }
    }
    if (
      catalog.source === "INTEGRATION" &&
      !catalog.integrationConfigurationId
    ) {
      setError(
        "Select an Integration Configuration for an integration catalog.",
      );
      return;
    }
    setSavingCatalog(true);
    const result = await organizationProductApi.saveCatalog(org, {
      productCatalogId: catalogEditing?.productCatalogId,
      catalogName: catalog.catalogName.trim(),
      description: undefined,
      integrationConfigurationId: catalogSetupContext
        ? catalogSetupContext.integrationConfigurationId
        : catalog.source === "INTEGRATION"
          ? catalog.integrationConfigurationId
          : null,
      externalCatalogId: catalogSetupContext
        ? catalogSetupContext.externalCatalogId
        : catalog.source === "INTEGRATION"
          ? catalog.externalCatalogId.trim() || null
          : null,
      active: catalog.active,
      versionNo: catalogEditing?.versionNo,
    });
    setSavingCatalog(false);
    if (!result.success) {
      setError(result.error?.message);
      return;
    }
    setCatalogId(result.data.productCatalogId);
    setShowCatalog(false);
    setCatalogEditing(null);
    setCatalogSetupContext(null);
    setCatalogManualOnly(false);
    setCatalog(emptyCatalog);
    await load();
  };
  const openCatalog = (
    selected?: OrganizationProductCatalog,
    manualOnly = false,
  ) => {
    setError(undefined);
    setCatalogSetupContext(null);
    setCatalogManualOnly(manualOnly);
    setCatalogEditing(selected ?? null);
    setCatalog(
      selected
        ? {
            catalogName: selected.catalogName,
            source: selected.integrationConfigurationId
              ? "INTEGRATION"
              : "MANUAL",
            integrationConfigurationId:
              selected.integrationConfigurationId ?? "",
            externalCatalogId: selected.externalCatalogId ?? "",
            active: selected.active,
          }
        : emptyCatalog,
    );
    setShowCatalog(true);
  };
  const openStoreCatalogSetup = () => {
    if (
      !selectedMaintenanceContext ||
      !canSetUpStoreCatalog ||
      !selectedMaintenanceContext.integrationConfigurationId ||
      !selectedMaintenanceContext.externalCatalogId
    ) {
      return;
    }
    setError(undefined);
    setCatalogEditing(null);
    setCatalogSetupContext(selectedMaintenanceContext);
    setCatalogManualOnly(false);
    setCatalog({
      catalogName:
        selectedMaintenanceContext.externalCatalogName?.trim() ||
        selectedMaintenanceContext.integrationName?.trim() ||
        "Memgine Product Catalog",
      source: "INTEGRATION",
      integrationConfigurationId:
        selectedMaintenanceContext.integrationConfigurationId,
      externalCatalogId: selectedMaintenanceContext.externalCatalogId,
      active: true,
    });
    setShowCatalog(true);
  };
  const save = async () => {
    if (
      !catalogId ||
      !product.productCode ||
      !product.productName ||
      !product.basePriceMinor
    )
      return setError("Catalog, code, name and price are required.");
    const result = await organizationProductApi.saveProduct(org, {
      ...(editing ?? {}),
      productId: editing?.productId,
      productCatalogId: catalogId,
      productCode: product.productCode,
      productName: product.productName,
      description: product.description || undefined,
      sku: product.sku || undefined,
      basePriceMinor: Number(product.basePriceMinor),
      currencyCode: product.currencyCode || "CAD",
      externalProductId: product.externalProductId || undefined,
      active: true,
      versionNo: editing?.versionNo,
    });
    if (!result.success) return setError(result.error?.message);
    setShowProduct(false);
    setEditing(null);
    setProduct(emptyProduct);
    await load();
  };
  const downloadImportTemplate = () => {
    if (Platform.OS !== "web") {
      setError("Excel template download is available in Org Admin web.");
      return;
    }
    const workbook = XLSX.utils.book_new();
    const productImportSheet = XLSX.utils.aoa_to_sheet([productImportHeaders]);
    productImportSheet["!cols"] = productImportColumnWidths.map((wch) => ({
      wch,
    }));
    const instructionsSheet = XLSX.utils.aoa_to_sheet([
      ["Memgine Product Import Template"],
      ["Keep the Product Import sheet blank and enter one product per row."],
      [],
      ["Column", "Instructions"],
      [
        "Memgine Product ID",
        "Leave blank for new Products. Use only when intentionally updating a known Memgine Product.",
      ],
      [
        "External Product ID",
        "Optional. For integrations without a separate external Product ID, leave blank; SKU can be used as the integration identity.",
      ],
      [
        "Product Code",
        "Required. Must be unique within the organization/import.",
      ],
      ["Product Name", "Required."],
      [
        "SKU",
        "For integration-linked catalogs this is the primary POS Product identity. It must be unique in the import. The same Product Code with a different SKU represents a different Product and must use a unique Product Code.",
      ],
      ["UPC", "Optional."],
      ["Category External ID", "Optional."],
      ["Category Name", "Optional."],
      [
        "Base Price",
        "Required. Use a normal currency amount, for example 4.99.",
      ],
      ["Currency", "Required 3-letter ISO code, for example CAD."],
      [
        "Active",
        "TRUE/FALSE. Defaults to TRUE if the existing importer behavior supports that.",
      ],
    ]);
    instructionsSheet["!cols"] = [{ wch: 28 }, { wch: 112 }];
    XLSX.utils.book_append_sheet(
      workbook,
      productImportSheet,
      "Product Import",
    );
    XLSX.utils.book_append_sheet(workbook, instructionsSheet, "Instructions");

    const workbookBytes = XLSX.write(workbook, {
      bookType: "xlsx",
      type: "array",
    });
    const blobBytes = new Uint8Array(workbookBytes);
    const url = URL.createObjectURL(
      new Blob([blobBytes.buffer], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = productImportTemplateFileName;
    link.click();
    URL.revokeObjectURL(url);
  };
  const selectFile = async (event: any) => {
    const file: File | undefined = event?.target?.files?.[0];
    if (!file) return;
    setError(undefined);
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const records = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
        defval: "",
      });
      const rows = records.map((r, index) => ({
        rowNumber: index + 2,
        productId: string(r["Memgine Product ID"]),
        externalProductId: string(r["External Product ID"]),
        productCode: string(r["Product Code"]),
        productName: string(r["Product Name"]),
        sku: string(r["SKU"]),
        upc: string(r["UPC"]),
        description: string(r["Description"]),
        categoryExternalId: string(r["Category External ID"]),
        categoryName: string(r["Category Name"]),
        basePriceMinor: moneyToMinor(r["Base Price"]),
        currencyCode: (string(r["Currency"]) || "CAD").toUpperCase(),
        active: string(r["Active"]).toLowerCase() !== "false",
      }));
      setFileName(file.name);
      setImportRows(rows);
      setPreview([]);
    } catch {
      setError(
        "Unable to read this Excel workbook. Use the documented column names and a .xlsx file.",
      );
    }
  };
  const previewImport = async () => {
    if (!catalogId || !importRows.length)
      return setError("Choose a catalog and Excel file first.");
    const result = await organizationProductApi.preview(org, {
      productCatalogId: catalogId,
      fileName,
      rows: importRows,
    });
    if (!result.success) return setError(result.error?.message);
    setPreview(result.data);
  };
  const commitImport = async () => {
    if (preview.some((r) => r.classification === "ERROR")) return;
    const result = await organizationProductApi.commit(org, {
      productCatalogId: catalogId,
      fileName,
      rows: importRows,
    });
    if (!result.success) return setError(result.error?.message);
    setShowImport(false);
    setImportRows([]);
    setPreview([]);
    await load();
  };
  const importErrors = preview.filter(
    (p) => p.classification === "ERROR",
  ).length;
  if (loading)
    return (
      <View style={{ padding: theme.spacing.xl }}>
        <Text>Loading products…</Text>
      </View>
    );
  return (
    <ScrollView
      contentContainerStyle={{
        padding: theme.spacing.xl,
        gap: theme.spacing.lg,
      }}
    >
      {detailProduct ? (
        (() => {
          const canonical = detailData?.product ?? detailProduct;
          const scopedLinks = activeStoreScopeMappings(detailProduct);
          const focused = detailMappingId
            ? scopedLinks.find((m) => m.mappingId === detailMappingId)
            : scopedLinks.length === 1
              ? scopedLinks[0]
              : undefined;
          const snapshot = focused?.snapshot;
          const health = mappingHealth(detailProduct);
          const canEdit =
            !hasConfiguredCatalogContext &&
            health.label !== "Linked to Business System" &&
            health.label !== "Needs attention";
          return (
            <ProductDetailsDashboard
              product={canonical}
              snapshot={snapshot}
              category={productCategoryLabel(detailProduct)}
              catalog={
                canonical.catalogName ||
                catalogs.find(
                  (c) => c.productCatalogId === canonical.productCatalogId,
                )?.catalogName ||
                "Catalog unavailable"
              }
              links={detailData?.links ?? []}
              verified={detailData?.verified ?? false}
              loading={!detailData}
              error={detailData?.error}
              storeName={(id) =>
                stores.find((s) => s.id === id)?.name ||
                "Store name unavailable"
              }
              catalogName={externalCatalogLabel}
              imageUri={resolveAssetUrl(
                productImages[canonical.productId]?.imageUrl,
              )}
              onBack={closeProductDetails}
              onRetry={() =>
                void openProductDetails(detailProduct, detailMappingId)
              }
              onImage={() => void openProductImage(canonical)}
              imageBusy={productImageBusy}
              onRelink={
                focused &&
                canIndividualRelink &&
                selectedMaintenanceContext?.canSynchronize &&
                focused.active
                  ? () => void openBulkRelink(focused.mappingId)
                  : undefined
              }
              relinkBusy={bulkRelinkLoading}
              relinkError={error}
              onEdit={
                canEdit
                  ? () => {
                      setEditing(canonical);
                      setProduct({
                        ...canonical,
                        basePriceMinor: String(canonical.basePriceMinor ?? ""),
                        externalProductId:
                          canonical.externalProductIds?.split(", ")[0] ?? "",
                      });
                      setShowProduct(true);
                    }
                  : undefined
              }
              onResolve={
                canFixOrganizationScopeMapping(detailProduct)
                  ? () => openMappingFix(detailProduct)
                  : undefined
              }
              mappingStatus={health.label}
              onRefreshMapping={(mappingId) =>
                void refreshPosProduct(canonical, mappingId)
              }
              refreshBusy={Boolean(refreshingProductId)}
              refreshingMappingId={refreshingMappingId}
              refreshSuccess={successMessage}
              removalBusy={
                mappingRemovalBusy ||
                Boolean(mappingRemoval) ||
                removalMutationBlocked()
              }
              onRemoveMapping={requestDetailMappingRemoval}
            />
          );
        })()
      ) : (
        <>
          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="h1">Products & Catalogs</Text>
            <Text color="textMuted">
              View and maintain configured catalogs by Store. Use Manage POS
              Catalogs to change an operational Store association after
              reviewing its impact.
            </Text>
          </View>
          {error ? <Text color="danger">{error}</Text> : null}
          {successMessage ? (
            <Text color="success">{successMessage}</Text>
          ) : null}
          <CatalogLifecyclePanel
            organizationId={org}
            storeId={selectedStoreId}
            catalogs={catalogs}
            integrations={integrations
              .filter(
                (i) =>
                  !i.isDeleted && i.provider.trim().toUpperCase() === "POYNT",
              )
              .map((i) => ({
                id: i.id,
                name: i.integrationName,
                active: i.integrationStatusId === "status-active",
              }))}
            selectedIntegrationId={runtimeCatalogIntegrationId}
            selectedCatalogId={
              runtimeCatalogIntegrationId && runtimeExternalCatalogId
                ? catalogs.find(
                    (c) =>
                      c.integrationConfigurationId ===
                        runtimeCatalogIntegrationId &&
                      c.externalCatalogId === runtimeExternalCatalogId,
                  )?.productCatalogId
                : null
            }
            storeName={(id) => stores.find((s) => s.id === id)?.name ?? id}
            disabled={
              loading ||
              maintenanceLoading ||
              !!posPreview ||
              showPosSync ||
              showBulkMatching ||
              !!bulkRelinkContext ||
              !!mappingRemoval ||
              applyingPreview ||
              bulkSaving ||
              partialSaving
            }
            onChanged={async () => {
              setPosPreview(null);
              setShowPosSync(false);
              await load();
            }}
          />
          <View
            style={{
              gap: theme.spacing.sm,
              padding: theme.spacing.md,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: theme.radius.lg,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: theme.spacing.md,
              }}
            >
              <View style={{ flexGrow: 1, minWidth: 220 }}>
                <ReferenceSelect
                  label="Memgine Store"
                  value={selectedStoreId}
                  items={stores.filter(isActiveProductStore)}
                  getItemId={(store) => store.id}
                  renderItemLabel={(store) => store.name}
                  onChange={selectStore}
                  placeholder="Select a Memgine Store"
                />
              </View>
              <View style={{ flexGrow: 1, minWidth: 260 }}>
                <ReferenceSelect
                  label="Catalog Configuration"
                  value={selectedMaintenanceContextKey}
                  items={maintenanceContexts}
                  getItemId={(context) => context.key}
                  renderItemLabel={(context) =>
                    `${context.integrationName ?? context.catalogName ?? "Catalog configuration"} — ${context.externalCatalogName ?? context.catalogName ?? "Catalog unavailable"}`
                  }
                  onChange={selectMaintenanceContext}
                  placeholder={
                    maintenanceLoading
                      ? "Loading configured catalogs…"
                      : "Select a catalog configuration"
                  }
                  disabled={!selectedStoreId || maintenanceLoading}
                />
              </View>
            </View>
            {manualCatalogs.length ? (
              <View style={{ gap: theme.spacing.xs }}>
                <ReferenceSelect
                  label="Manual Catalog (organization-wide)"
                  value={selectedManualCatalogId}
                  items={manualCatalogs}
                  getItemId={(catalog) => catalog.productCatalogId}
                  renderItemLabel={(catalog) => catalog.catalogName}
                  onChange={selectManualCatalog}
                  placeholder="Select a manual catalog"
                  allowClear
                />
                <Text color="textMuted">
                  Manual catalogs are maintained independently and are not
                  attached to this Store or a Poynt catalog.
                </Text>
              </View>
            ) : null}
            {maintenanceError ? (
              <Text color="danger">{maintenanceError}</Text>
            ) : null}
            {selectedMaintenanceContext ? (
              <View style={{ gap: theme.spacing.xs }}>
                <Text variant="bodyStrong">
                  {selectedMaintenanceContext.catalogName ??
                    selectedMaintenanceContext.externalCatalogName ??
                    "Unlinked catalog configuration"}
                </Text>
                <Text color="textMuted">
                  {selectedMaintenanceContext.provider ?? "Provider"} ·{" "}
                  {selectedMaintenanceContext.integrationName ??
                    "No integration"}
                </Text>
                <Text color="textMuted">
                  Poynt Catalog:{" "}
                  {selectedMaintenanceContext.externalCatalogName?.trim() ||
                    selectedMaintenanceContext.catalogName ||
                    "Not available"}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    showCatalogTechnicalDetails
                      ? "Hide Store and catalog technical details"
                      : "Show Store and catalog technical details"
                  }
                  onPress={() =>
                    setShowCatalogTechnicalDetails((value) => !value)
                  }
                  style={{
                    alignSelf: "flex-start",
                    paddingVertical: theme.spacing.xs,
                  }}
                >
                  <Text color="textMuted">
                    {showCatalogTechnicalDetails
                      ? "Hide technical details ▲"
                      : "Technical details ▼"}
                  </Text>
                </Pressable>
                {showCatalogTechnicalDetails ? (
                  <View
                    style={{
                      gap: theme.spacing.xs,
                      padding: theme.spacing.sm,
                      backgroundColor: theme.colors.surfaceAlt,
                      borderRadius: theme.radius.sm,
                    }}
                  >
                    <Text color="textMuted">Store ID: {selectedStoreId}</Text>
                    <Text color="textMuted">
                      Store Code:{" "}
                      {stores.find((item) => item.id === selectedStoreId)
                        ?.storeCode ?? "—"}
                    </Text>
                    <Text color="textMuted">
                      External Catalog ID:{" "}
                      {selectedMaintenanceContext.externalCatalogId ??
                        "Not configured"}
                    </Text>
                    <Text color="textMuted">
                      Integration ID:{" "}
                      {selectedMaintenanceContext.integrationConfigurationId ??
                        "Not configured"}
                    </Text>
                    <Text color="textMuted">
                      Memgine Catalog ID:{" "}
                      {selectedMaintenanceContext.productCatalogId ??
                        "Not configured"}
                    </Text>
                  </View>
                ) : null}
                {runtimeCatalogIntegrationId && runtimeExternalCatalogId ? (
                  runtimeCatalogIntegrationId ===
                    selectedMaintenanceContext.integrationConfigurationId &&
                  runtimeExternalCatalogId ===
                    selectedMaintenanceContext.externalCatalogId ? (
                    <View style={{ gap: theme.spacing.xs }}>
                      <Text variant="bodyStrong">Selected for Store</Text>
                      <Text color="textMuted">
                        This catalog is selected for this Store in Integrations.
                      </Text>
                    </View>
                  ) : (
                    <View style={{ gap: theme.spacing.xs }}>
                      <Text variant="bodyStrong">Not selected for Store</Text>
                      <Text color="textMuted">
                        This Store has selected{" "}
                        {runtimeCatalogName || "another catalog"} in
                        Integrations. You can maintain this catalog here without
                        changing that selection.
                      </Text>
                      <Text color="textMuted">
                        To change the Store selection, go to Integrations →
                        Store Capability Configuration.
                      </Text>
                    </View>
                  )
                ) : (
                  <Text color="textMuted">
                    No catalog selected for Store in Integrations.
                  </Text>
                )}
                {selectedMaintenanceContext.reason ? (
                  <Text
                    color={
                      selectedMaintenanceContext.available
                        ? "textMuted"
                        : "danger"
                    }
                  >
                    {selectedMaintenanceContext.reason}
                  </Text>
                ) : null}
              </View>
            ) : selectedManualCatalogId ? (
              <Text color="textMuted">
                Manual catalog selected. It is organization-scoped and does not
                configure this Store’s POS catalog.
              </Text>
            ) : selectedStoreId && !maintenanceLoading ? (
              <Text color="textMuted">
                {maintenanceContexts.length
                  ? "Select a catalog configuration. An unambiguous context is selected automatically; otherwise no catalog is assumed."
                  : "No product catalog configured for this Store. Configure one in Integrations → Manage Store Terminals."}
              </Text>
            ) : null}
          </View>
          <View
            style={{
              flexDirection: "row",
              gap: theme.spacing.sm,
              flexWrap: "wrap",
            }}
          >
            {(["PRODUCTS", "MAPPINGS", "SYNCHRONIZATION"] as const).map(
              (section) => (
                <Button
                  key={section}
                  label={
                    section === "MAPPINGS"
                      ? "Product Mapping"
                      : section === "SYNCHRONIZATION"
                        ? "Synchronization"
                        : "Products"
                  }
                  size="sm"
                  variant={activeSection === section ? "primary" : "outline"}
                  onPress={() => setActiveSection(section)}
                />
              ),
            )}
          </View>
          {activeSection === "PRODUCTS" ? (
            <>
              {showLegacyProductActions || canSetUpStoreCatalog ? (
                <View
                  style={{
                    flexDirection: "row",
                    gap: theme.spacing.sm,
                    flexWrap: "wrap",
                  }}
                >
                  {showLegacyProductActions ? (
                    <>
                      <Button
                        label="Add Product"
                        disabled={!catalogId || !hasProductMaintenanceContext}
                        onPress={() => {
                          setEditing(null);
                          setProduct(emptyProduct);
                          setShowProduct(true);
                        }}
                      />
                      <Button
                        label="Resync Catalog"
                        variant="outline"
                        disabled={
                          maintenanceLoading ||
                          previewLoading ||
                          applyingPreview ||
                          !selectedMaintenanceContext?.canSynchronize ||
                          !catalogId ||
                          Boolean(posPreview)
                        }
                        onPress={() => {
                          setActiveSection("SYNCHRONIZATION");
                          setError(undefined);
                          setSuccessMessage(undefined);
                          setSelectedSyncIntegrationId(
                            selectedMaintenanceContext?.integrationConfigurationId ??
                              "",
                          );
                          setSelectedSyncStoreId(selectedStoreId || null);
                          setShowPosSync(true);
                        }}
                      />
                      <Button
                        label="Upload Excel"
                        variant="outline"
                        disabled={!catalogId || !hasProductMaintenanceContext}
                        onPress={() => setShowImport(true)}
                      />
                      {activeCatalog ? (
                        <Button
                          label="Edit Catalog"
                          size="sm"
                          variant="outline"
                          disabled={!hasProductMaintenanceContext}
                          onPress={() => openCatalog(activeCatalog)}
                        />
                      ) : null}
                    </>
                  ) : null}
                  {canSetUpStoreCatalog ? (
                    <Button
                      label="Set Up Memgine Catalog"
                      size="sm"
                      variant="outline"
                      onPress={openStoreCatalogSetup}
                    />
                  ) : null}
                  {showLegacyProductActions ? (
                    <>
                      <Button
                        label="Add Manual Catalog"
                        size="sm"
                        variant="outline"
                        onPress={() => openCatalog(undefined, true)}
                      />
                      <Button
                        label="Download Template"
                        variant="outline"
                        onPress={downloadImportTemplate}
                      />
                    </>
                  ) : null}
                </View>
              ) : null}
              <View style={{ gap: theme.spacing.sm }}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: theme.spacing.sm,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Input
                      value={productSearch}
                      onChangeText={setProductSearch}
                      placeholder="Search by product name, SKU or category"
                    />
                  </View>
                  {productSearch.length > 0 ? (
                    <Button
                      label="Clear"
                      size="sm"
                      variant="outline"
                      onPress={() => setProductSearch("")}
                    />
                  ) : null}
                </View>
                <Text color="textMuted">
                  {!hasConfiguredCatalogContext && scopedProductsLoading
                    ? "Loading Products…"
                    : hasConfiguredCatalogContext
                      ? `Showing ${filteredProducts.length} of ${catalogProducts.length} linked Memgine Products for the selected Store.`
                      : `Showing ${filteredProducts.length} of ${catalogProducts.length} Products in the manual catalog.`}
                  Select a product to view its details and available actions.
                </Text>
                {productImagesError ? (
                  <View style={{ gap: theme.spacing.xs }}>
                    <Text color="danger">{productImagesError}</Text>
                    <Button
                      label="Retry Loading Images"
                      size="sm"
                      variant="outline"
                      onPress={() =>
                        setProductsRefreshToken((current) => current + 1)
                      }
                    />
                  </View>
                ) : null}
                <View
                  style={{
                    flexDirection: "row",
                    paddingHorizontal: theme.spacing.sm,
                    paddingVertical: theme.spacing.xs,
                    borderBottomWidth: 1,
                    borderColor: theme.colors.border,
                    gap: theme.spacing.sm,
                  }}
                >
                  <View style={{ width: 48 }} />
                  <Text variant="bodyStrong" style={{ flex: 3 }}>
                    Product
                  </Text>
                  <Text variant="bodyStrong" style={{ flex: 2 }}>
                    Category
                  </Text>
                  <Text variant="bodyStrong" style={{ flex: 2 }}>
                    Price
                  </Text>
                  <View style={{ width: 24 }} />
                  <View style={{ width: 36 }} />
                </View>
                {filteredProducts.length ? (
                  filteredProducts.map((p) => {
                    const canRefresh =
                      hasConfiguredCatalogContext &&
                      activeStoreScopeMappings(p).length > 0;
                    const productImageUri = resolveAssetUrl(
                      productImages[p.productId]?.imageUrl,
                    );
                    return (
                      <View
                        key={p.productId}
                        style={{
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          borderRadius: theme.radius.sm,
                          overflow: "hidden",
                        }}
                      >
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            paddingLeft: theme.spacing.sm,
                          }}
                        >
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Manage image for ${p.productName}`}
                            disabled={productImageBusy}
                            onPress={() => void openProductImage(p)}
                            style={{
                              width: 48,
                              height: 48,
                              borderRadius: theme.radius.sm,
                              borderWidth: 1,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surfaceAlt,
                              alignItems: "center",
                              justifyContent: "center",
                              overflow: "hidden",
                            }}
                          >
                            {productImageUri ? (
                              <Image
                                key={productImageUri}
                                source={{ uri: productImageUri }}
                                resizeMode="cover"
                                style={{ width: "100%", height: "100%" }}
                              />
                            ) : (
                              <>
                                <Ionicons
                                  name="image-outline"
                                  size={22}
                                  color={theme.colors.primary}
                                />
                                <Text
                                  color="textMuted"
                                  style={{ fontSize: 10 }}
                                >
                                  {productImagesLoading ? "…" : "Upload"}
                                </Text>
                              </>
                            )}
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`View details for ${p.productName}`}
                            onPress={() => void openProductDetails(p)}
                            style={{
                              flex: 1,
                              flexDirection: "row",
                              alignItems: "center",
                              gap: theme.spacing.sm,
                              padding: theme.spacing.sm,
                            }}
                          >
                            <View style={{ flex: 3, minWidth: 0 }}>
                              <Text variant="bodyStrong">
                                {selectedSnapshotForProduct(p)?.productName ??
                                  p.productName}
                              </Text>
                              <Text color="textMuted">
                                {selectedSnapshotForProduct(p)?.externalSku ??
                                  p.sku ??
                                  p.productCode ??
                                  "No SKU"}
                              </Text>
                            </View>
                            <View style={{ flex: 2, minWidth: 0 }}>
                              <Text>{productCategoryLabel(p)}</Text>
                            </View>
                            <View style={{ flex: 2, minWidth: 0 }}>
                              <Text>
                                {selectedSnapshotForProduct(p)
                                  ? `${selectedSnapshotForProduct(p)!.currencyCode} ${(selectedSnapshotForProduct(p)!.unitPriceMinorSnapshot / 100).toFixed(2)}`
                                  : p.basePriceMinor != null
                                    ? `${p.currencyCode ?? ""} ${(p.basePriceMinor / 100).toFixed(2)}`
                                    : "—"}
                              </Text>
                            </View>
                            <Text
                              color="textMuted"
                              style={{ width: 24, textAlign: "center" }}
                            >
                              <Ionicons
                                name="chevron-forward"
                                size={17}
                                color={theme.colors.textMuted}
                              />
                            </Text>
                          </Pressable>
                          <View style={{ width: 36, alignItems: "center" }}>
                            {canRefresh ? (
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={`Refresh ${p.productName} from POS across linked stores`}
                                disabled={Boolean(refreshingProductId)}
                                onPress={() => void refreshPosProduct(p)}
                                style={{
                                  minWidth: 36,
                                  minHeight: 44,
                                  alignItems: "center",
                                  justifyContent: "center",
                                }}
                              >
                                {refreshingProductId === p.productId ? (
                                  <ActivityIndicator
                                    size="small"
                                    color={theme.colors.primary}
                                  />
                                ) : (
                                  <Ionicons
                                    name="refresh-outline"
                                    size={20}
                                    color={
                                      refreshingProductId
                                        ? theme.colors.textMuted
                                        : theme.colors.primary
                                    }
                                  />
                                )}
                              </Pressable>
                            ) : null}
                          </View>
                        </View>
                      </View>
                    );
                  })
                ) : (
                  <Text color="textMuted">
                    {!hasConfiguredCatalogContext && scopedProductsLoading
                      ? "Loading Products…"
                      : productSearch.trim() && catalogProducts.length
                        ? "No products match your search."
                        : catalogId
                          ? hasConfiguredCatalogContext
                            ? "No linked Products are available for this Store."
                            : "No Products are available in this manual catalog."
                          : "Select a Store or manual catalog to view Products."}
                  </Text>
                )}
              </View>
            </>
          ) : null}
          {activeSection === "MAPPINGS" ? (
            <View
              style={{
                gap: theme.spacing.sm,
                padding: theme.spacing.md,
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: theme.radius.md,
              }}
            >
              <Text variant="bodyStrong">Product Mapping</Text>
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: theme.spacing.sm,
                }}
              >
                <View
                  style={{
                    flex: 1,
                    padding: theme.spacing.md,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderRadius: theme.radius.md,
                  }}
                >
                  <Text color="textMuted">Mapped products</Text>
                  <Text variant="title">
                    {
                      catalogMappings.filter((m) => m.active && m.productId)
                        .length
                    }
                  </Text>
                </View>
                <View
                  style={{
                    flex: 1,
                    padding: theme.spacing.md,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderRadius: theme.radius.md,
                  }}
                >
                  <Text color="textMuted">Shared across stores</Text>
                  <Text variant="title">
                    {dashboardReady
                      ? new Set(
                          catalogMappings
                            .filter(
                              (m) => dashboardEvidence.get(m.mappingId)?.shared,
                            )
                            .map((m) => m.productId),
                        ).size
                      : "—"}
                  </Text>
                </View>
                <View
                  style={{
                    flex: 1,
                    padding: theme.spacing.md,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderRadius: theme.radius.md,
                  }}
                >
                  <Text color="textMuted">Potential matches</Text>
                  <Text variant="title">
                    {dashboardReady
                      ? [...dashboardEvidence.values()].filter(
                          (e) => e.matches.length,
                        ).length
                      : "—"}
                  </Text>
                </View>
              </View>
              {mappingDashboardError ? (
                <Text color="danger">
                  Unable to verify alternative matches. Refresh Products and try
                  again.
                </Text>
              ) : !dashboardReady ? (
                <Text color="textMuted">
                  Checking product links across stores…
                </Text>
              ) : null}
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: theme.spacing.sm,
                }}
              >
                <Button
                  label={
                    bulkRelinkLoading
                      ? "Loading products…"
                      : "Bulk Relink Products"
                  }
                  disabled={
                    bulkRelinkLoading ||
                    !canCrossCatalogRelink ||
                    !selectedMaintenanceContext?.canSynchronize ||
                    !catalogMappings.some((m) => m.active && m.productId)
                  }
                  onPress={() => void openBulkRelink()}
                />
              </View>
              {!canCrossCatalogRelink ? (
                <Text color="textMuted">
                  Product links can only be changed to another active catalog in
                  this integration. No eligible target catalog is available.
                </Text>
              ) : null}
              <Input
                label="Search External Products"
                value={mappingSearch}
                onChangeText={setMappingSearch}
                placeholder="Product name, category or SKU"
              />
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: theme.spacing.xs,
                }}
              >
                {[
                  ["ALL", "All"],
                  ["SHARED", "Shared"],
                  ["POTENTIAL", "Potential duplicates"],
                  ["STORE", "Store-specific"],
                ].map(([key, label]) => (
                  <Button
                    key={key}
                    label={label}
                    size="sm"
                    variant={mappingFilter === key ? "primary" : "outline"}
                    disabled={!dashboardReady && key !== "ALL"}
                    onPress={() => setMappingFilter(key)}
                  />
                ))}
              </View>
              <Text color="textMuted">
                Showing {filteredCatalogMappings.length} of{" "}
                {catalogMappings.length} mappings for the selected Store and
                integration.
              </Text>
              <Text color="textMuted">
                Review or change the product links for this store.
              </Text>
              <View
                style={{
                  flexDirection: "row",
                  gap: theme.spacing.sm,
                  padding: theme.spacing.sm,
                  borderBottomWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Text variant="bodyStrong" style={{ flex: 3 }}>
                  Product
                </Text>
                <Text variant="bodyStrong" style={{ flex: 2 }}>
                  Category
                </Text>
                <Text variant="bodyStrong" style={{ flex: 2 }}>
                  SKU
                </Text>
                <Text variant="bodyStrong" style={{ flex: 2 }}>
                  Current link
                </Text>
                <Text variant="bodyStrong" style={{ flex: 2 }}>
                  Suggested match
                </Text>
                <Text variant="bodyStrong" style={{ width: 38 }}>
                  Link
                </Text>
                <Text variant="bodyStrong" style={{ width: 38 }}>
                  {" "}
                </Text>
                <Text variant="bodyStrong" style={{ width: 28 }}>
                  {" "}
                </Text>
              </View>
              {filteredCatalogMappings.length ? (
                filteredCatalogMappings.map((mapping) => {
                  const canonical = mapping.productId
                    ? dashboardProducts.get(mapping.productId)
                    : undefined;
                  const evidence = dashboardEvidence.get(mapping.mappingId);
                  const isExpanded =
                    expandedMappingDetailsId === mapping.mappingId;
                  return (
                    <View
                      key={mapping.mappingId}
                      style={{
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        borderRadius: theme.radius.sm,
                        overflow: "hidden",
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: theme.spacing.sm,
                          padding: theme.spacing.sm,
                        }}
                      >
                        <Text style={{ flex: 3 }} variant="bodyStrong">
                          {mapping.snapshot?.productName?.trim() ||
                            canonical?.productName ||
                            mapping.externalSku ||
                            mapping.externalProductId}
                        </Text>
                        <Text style={{ flex: 2 }}>
                          {mapping.snapshot?.categoryMetadataAvailable
                            ? mapping.snapshot.externalCategories
                                ?.map(
                                  (c) => c.categoryName || c.externalCategoryId,
                                )
                                .join(", ") || "Uncategorized"
                            : "Category unavailable"}
                        </Text>
                        <Text style={{ flex: 2 }}>
                          {mapping.externalSku || canonical?.sku || "—"}
                        </Text>
                        <Text style={{ flex: 2 }}>
                          {canonical
                            ? `${canonical.productName} · ${canonical.catalogName || catalogs.find((c) => c.productCatalogId === canonical.productCatalogId)?.catalogName || "Catalog unavailable"}`
                            : mapping.productId
                              ? "Linked product details unavailable"
                              : "Not linked"}
                        </Text>
                        <Text
                          style={{ flex: 2 }}
                          color={
                            !mapping.active || !mapping.productId
                              ? "danger"
                              : "text"
                          }
                        >
                          {!mapping.active
                            ? "Inactive"
                            : !mapping.productId
                              ? "Not linked"
                              : !dashboardReady
                                ? "—"
                                : evidence?.suggested
                                  ? `${evidence.suggested.catalogName || "Existing catalog"} · 1 match`
                                  : evidence?.matches.length
                                    ? `${evidence.matches.length} possible match(es)`
                                    : evidence?.shared
                                      ? "Already shared"
                                      : "No alternative match"}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Link or change Product for ${mapping.snapshot?.productName || mapping.externalSku || "external Product"}`}
                          disabled={
                            bulkRelinkLoading ||
                            !canIndividualRelink ||
                            !mapping.active ||
                            !mapping.productId ||
                            !mapping.storeId ||
                            !selectedMaintenanceContext?.canSynchronize
                          }
                          onPress={() => void openBulkRelink(mapping.mappingId)}
                          style={{
                            width: 38,
                            minHeight: 40,
                            justifyContent: "center",
                            alignItems: "center",
                            opacity:
                              mapping.active && mapping.storeId ? 1 : 0.35,
                          }}
                        >
                          <Text color="primary" style={{ fontSize: 21 }}>
                            ↗
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Remove mapping for ${mapping.snapshot?.productName || canonical?.productName || mapping.externalSku || "external product"}`}
                          disabled={
                            !canRemoveMapping(mapping) ||
                            mappingRemovalBusy ||
                            Boolean(mappingRemoval) ||
                            removalMutationBlocked()
                          }
                          onPress={() => requestMappingRemoval(mapping)}
                          style={{
                            width: 38,
                            minHeight: 40,
                            justifyContent: "center",
                            alignItems: "center",
                            opacity: canRemoveMapping(mapping) ? 1 : 0.35,
                          }}
                        >
                          <Ionicons
                            name="unlink-outline"
                            size={20}
                            color={theme.colors.primary}
                          />
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={
                            isExpanded
                              ? "Hide mapping details"
                              : "Show mapping details"
                          }
                          accessibilityState={{ expanded: isExpanded }}
                          onPress={() =>
                            setExpandedMappingDetailsId(
                              isExpanded ? null : mapping.mappingId,
                            )
                          }
                          style={{
                            width: 28,
                            minHeight: 40,
                            justifyContent: "center",
                            alignItems: "center",
                          }}
                        >
                          <Text color="textMuted">
                            {isExpanded ? "−" : "+"}
                          </Text>
                        </Pressable>
                      </View>
                      {isExpanded ? (
                        <View
                          style={{
                            gap: theme.spacing.xs,
                            padding: theme.spacing.md,
                            backgroundColor: theme.colors.surfaceAlt,
                            borderTopWidth: 1,
                            borderColor: theme.colors.border,
                          }}
                        >
                          <Text variant="bodyStrong">
                            External Product Link details
                          </Text>
                          <Text>
                            External Product:{" "}
                            {mapping.snapshot?.productName ||
                              mapping.externalSku ||
                              mapping.externalProductId}
                          </Text>
                          <Text>
                            Linked Memgine product:{" "}
                            {canonical?.productName ||
                              (mapping.productId
                                ? "Details unavailable"
                                : "Not linked")}
                          </Text>
                          <Text>
                            Store:{" "}
                            {stores.find(
                              (store) => store.id === mapping.storeId,
                            )?.name || "Store unavailable"}
                          </Text>
                          <Text>
                            POS catalog: {externalCatalogLabel(mapping)}
                          </Text>
                          <Text>SKU: {mapping.externalSku || "—"}</Text>
                        </View>
                      ) : null}
                    </View>
                  );
                })
              ) : (
                <Text color="textMuted">
                  No mappings match this Store, catalog and search.
                </Text>
              )}
            </View>
          ) : null}
        </>
      )}
      {bulkRelinkContext ? (
        <BulkProductRelink
          scope={bulkRelinkContext.scope}
          focusMappingId={bulkRelinkContext.focusMappingId}
          sourceCatalogId={bulkRelinkContext.sourceCatalogId}
          eligibleCatalogIds={bulkRelinkContext.eligibleCatalogIds}
          storeName={
            stores.find((s) => s.id === bulkRelinkContext.scope.storeId)
              ?.name || "Selected store"
          }
          sourceCatalogName={
            selectedMaintenanceContext?.externalCatalogName ||
            selectedMaintenanceContext?.catalogName ||
            "Selected POS catalog"
          }
          mappings={bulkRelinkContext.sourceMappings}
          allMappings={bulkRelinkContext.allMappings}
          products={bulkRelinkContext.products}
          operationalIds={bulkRelinkContext.operationalIds}
          operationalMappingIds={bulkRelinkContext.operationalMappingIds}
          operationalStoreIds={bulkRelinkContext.operationalStoreIds}
          storeNames={Object.fromEntries(stores.map((s) => [s.id, s.name]))}
          catalogNames={Object.fromEntries(
            catalogs.map((c) => [c.productCatalogId, c.catalogName]),
          )}
          width={syncModalWidth}
          height={viewportHeight}
          onClose={() => {
            setBulkRelinkContext(null);
            setPosPreview(null);
            void load();
          }}
          onComplete={(count) => {
            closeProductDetails();
            setBulkRelinkContext(null);
            setPosPreview(null);
            setSuccessMessage(`${count} product links updated.`);
            void load();
          }}
        />
      ) : null}
      {!detailProduct && activeSection === "SYNCHRONIZATION" ? (
        <View
          style={{
            gap: theme.spacing.sm,
            padding: theme.spacing.md,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: theme.radius.md,
          }}
        >
          <Text variant="bodyStrong">Synchronization</Text>
          <Text color="textMuted">
            Preview and apply are locked to the selected Store, integration, and
            Memgine catalog. Opening this section does not fetch or apply
            changes.
          </Text>
          <Button
            label="Sync from POS"
            variant="outline"
            disabled={!selectedMaintenanceContext?.canSynchronize || !catalogId}
            onPress={() => {
              setError(undefined);
              setSuccessMessage(undefined);
              setSelectedSyncIntegrationId(
                selectedMaintenanceContext?.integrationConfigurationId ?? "",
              );
              setSelectedSyncStoreId(selectedStoreId || null);
              setShowPosSync(true);
            }}
          />
          {!selectedMaintenanceContext?.canSynchronize ? (
            <Text color="textMuted">
              Synchronization is unavailable until this Store configuration has
              one verified external catalog and an exact Memgine catalog
              association.
            </Text>
          ) : null}
        </View>
      ) : null}
      <Modal
        visible={showPosSync && !showBulkMatching}
        onClose={resetPosSync}
        title="Sync from POS"
        scrollable
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text color="textMuted">
            Fetch a read-only preview from a POS integration. The selected
            Memgine catalog remains the destination; membership and subscription
            products are never imported here.
          </Text>
          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="bodyStrong">Memgine catalog</Text>
            <Text>{activeCatalog?.catalogName ?? "No catalog selected"}</Text>
          </View>
          <View style={{ gap: theme.spacing.sm }}>
            <Text variant="bodyStrong">Locked maintenance context</Text>
            <Text>
              {selectedMaintenanceContext?.integrationName ??
                "Integration unavailable"}
            </Text>
            <Text color="textMuted">
              Store:{" "}
              {stores.find((store) => store.id === selectedStoreId)?.name ??
                selectedStoreId}
              {selectedMaintenanceContext?.externalCatalogId
                ? ` · Poynt Catalog: ${selectedMaintenanceContext.externalCatalogName?.trim() || selectedMaintenanceContext.externalCatalogId}`
                : ""}
            </Text>
          </View>
          <Text color="textMuted">
            The server verifies this selected integration and Store context.
            Change the maintenance context before opening a different preview.
          </Text>
          <View
            style={{
              flexDirection: "row",
              gap: theme.spacing.sm,
              flexWrap: "wrap",
            }}
          >
            <Button label="Cancel" variant="outline" onPress={resetPosSync} />
            <Button
              label={previewLoading ? "Fetching preview…" : "Fetch & Preview"}
              disabled={
                previewLoading ||
                !selectedMaintenanceContext?.canSynchronize ||
                !catalogId
              }
              onPress={() => void fetchPosPreview()}
            />
          </View>
        </View>
      </Modal>
      <Modal
        visible={posPreview !== null && !showBulkMatching}
        onClose={() => {
          if (removalInFlight.current || mappingRemoval) return;
          setPosPreview(null);
          setShowApplyConfirmation(false);
        }}
        title="POS catalog preview"
        maxWidth={syncModalWidth}
        scrollable={false}
      >
        {posPreview ? (
          <View
            style={{
              height: viewportHeight * 0.86,
              maxHeight: viewportHeight * 0.9,
              minHeight: 0,
              flexShrink: 1,
              position: "relative",
            }}
          >
            <ScrollView
              ref={previewListRef}
              style={{
                flex: 1,
                minHeight: 0,
                ...(Platform.OS === "web"
                  ? ({ overflowY: "auto" } as any)
                  : {}),
              }}
              contentContainerStyle={{
                gap: theme.spacing.md,
                paddingBottom: theme.spacing.xl,
              }}
              showsVerticalScrollIndicator
              onScroll={(event) =>
                setPreviewListScrolled(event.nativeEvent.contentOffset.y > 40)
              }
              scrollEventThrottle={16}
            >
              <View style={{ gap: theme.spacing.md }}>
                {successMessage ? (
                  <Text color="success">{successMessage}</Text>
                ) : null}
                {error ? <Text color="danger">{error}</Text> : null}
                <View style={{ gap: theme.spacing.xs }}>
                  <Text variant="bodyStrong">
                    {activeCatalog?.catalogName ?? posPreview.productCatalogId}
                  </Text>
                  <Text color="textMuted">
                    Integration:{" "}
                    {integrations.find(
                      (item) =>
                        item.id === posPreview.integrationConfigurationId,
                    )?.integrationName ?? posPreview.integrationConfigurationId}
                  </Text>
                  <Text color="textMuted">
                    Scope: {posPreview.storeId ?? "Organization-wide"}
                  </Text>
                  <Text color="textMuted">
                    Preview status: {posPreview.status}. It expires after 30
                    minutes; generate a fresh preview if apply reports expiry.
                  </Text>
                </View>
                {!posPreview.fullCatalogComplete ? (
                  <View
                    style={{
                      gap: theme.spacing.xs,
                      padding: theme.spacing.sm,
                      borderWidth: 1,
                      borderColor: theme.colors.danger,
                      borderRadius: theme.radius.md,
                    }}
                  >
                    <Text color="danger" variant="bodyStrong">
                      Incomplete provider catalog
                    </Text>
                    <Text color="textMuted">
                      The provider did not return a complete catalog. Missing
                      records are not treated as absent and this preview cannot
                      safely apply changes.
                    </Text>
                  </View>
                ) : null}
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    gap: theme.spacing.sm,
                  }}
                >
                  {(
                    [
                      "NEW",
                      "MATCHED",
                      "UPDATE",
                      "UNCHANGED",
                      "INACTIVE",
                      "MISSING",
                      "CONFLICT",
                      "INVALID",
                    ] as const
                  ).map((action) => (
                    <Text
                      key={action}
                      color={
                        action === "CONFLICT" || action === "INVALID"
                          ? "danger"
                          : "textMuted"
                      }
                    >
                      {action}: {summaryValue(action)}
                    </Text>
                  ))}
                </View>
                {blockingPreviewRows.length > 0 ? (
                  <View
                    style={{
                      gap: theme.spacing.xs,
                      padding: theme.spacing.md,
                      borderWidth: 1,
                      borderColor: theme.colors.danger,
                      borderRadius: theme.radius.md,
                    }}
                  >
                    <Text color="danger" variant="bodyStrong">
                      {blockingPreviewRows.length} blocking record
                      {blockingPreviewRows.length === 1 ? "" : "s"}
                    </Text>
                    <Text color="textMuted">
                      Full-catalog Apply requires resolving these conflicts.
                      Partial Sync is restricted to explicitly selected,
                      reviewed links and may also be blocked until the preview
                      is conflict-free.
                    </Text>
                  </View>
                ) : null}
                <View
                  style={{
                    gap: theme.spacing.sm,
                    paddingBottom: theme.spacing.sm,
                    borderBottomWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      gap: theme.spacing.sm,
                      flexWrap: "wrap",
                    }}
                  >
                    <Button
                      label="Category Mapping (optional)"
                      variant="outline"
                      onPress={() => void openCategoryCorrespondences()}
                    />
                    <Button
                      label="Generate fresh preview"
                      variant="outline"
                      onPress={() => {
                        setPosPreview(null);
                        setShowPosSync(true);
                      }}
                    />
                    <Button
                      label="Link Existing / Create New Products"
                      variant="outline"
                      disabled={previewExpired || newPreviewRows.length === 0}
                      onPress={() => void openBulkMatching()}
                    />
                    <Button
                      label="Review changes"
                      disabled={previewExpired}
                      onPress={() => setShowReviewChanges(true)}
                    />
                  </View>
                  {newPreviewRows.length > 0 ? (
                    <View
                      style={{
                        padding: theme.spacing.sm,
                        backgroundColor: theme.colors.warningSoft,
                        borderRadius: theme.radius.md,
                      }}
                    >
                      <Text color="warning" variant="bodyStrong">
                        Choose how to synchronize new POS products.
                      </Text>
                      <Text>
                        Link to existing Memgine products to preserve their
                        benefits and offers, or explicitly approve new product
                        creation in bulk.
                      </Text>
                    </View>
                  ) : null}
                  {previewLinkNotice ? (
                    <Text color="success">{previewLinkNotice}</Text>
                  ) : null}
                  <Text variant="bodyStrong">
                    Awaiting link / create decision:{" "}
                    {posPreview?.rows.filter((row) => row.action === "NEW")
                      .length ?? 0}
                    {" · "}Link Existing:{" "}
                    {posPreview?.rows.filter((row) => row.action === "MATCHED")
                      .length ?? 0}
                    {" · "}Total: {posPreview?.rows.length ?? 0}
                  </Text>
                  <View
                    style={{
                      gap: theme.spacing.sm,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      borderRadius: theme.radius.md,
                      padding: theme.spacing.md,
                    }}
                  >
                    <Text variant="bodyStrong">
                      Incremental synchronization — selected Products
                    </Text>
                    <Text color="textMuted">
                      Sync selected existing product links here. To create new
                      products or review possible matches, use Review / Select
                      POS Products.
                    </Text>
                    <Text>
                      {selectedPartialCount} selected · {selectedLinkedCount}{" "}
                      link existing · {selectedNewCount} create new ·{" "}
                      {partialEligible.length} eligible
                    </Text>
                    <View
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        gap: theme.spacing.sm,
                      }}
                    >
                      <Button
                        label="Show matched Products"
                        size="sm"
                        variant="outline"
                        onPress={() => setPreviewAction("MATCHED")}
                      />
                      <Button
                        label="Select all matched"
                        size="sm"
                        variant="outline"
                        disabled={
                          !partialEligible.some(
                            (r) => r.action === "MATCHED",
                          ) || partialSaving
                        }
                        onPress={() =>
                          setPartialSelections((current) => [
                            ...new Set([
                              ...current,
                              ...partialEligible
                                .filter((r) => r.action === "MATCHED")
                                .map((r) => r.rowId),
                            ]),
                          ])
                        }
                      />
                      <Button
                        label="Clear selection"
                        size="sm"
                        variant="outline"
                        disabled={partialSaving || selectedPartialCount === 0}
                        onPress={() => setPartialSelections([])}
                      />
                      <Button
                        label={
                          partialSaving
                            ? "Synchronizing…"
                            : `Sync ${selectedPartialCount} Selected Products`
                        }
                        disabled={
                          partialSaving ||
                          !selectedPartialCount ||
                          previewExpired ||
                          Boolean(partialError)
                        }
                        onPress={() => {
                          setShowPartialConfirmation(true);
                        }}
                      />
                    </View>
                    {partialError ? (
                      <Text color="danger">{partialError}</Text>
                    ) : null}
                  </View>
                  <Input
                    label="Search preview"
                    value={previewSearch}
                    onChangeText={setPreviewSearch}
                    placeholder="Name, SKU, external ID, Memgine ID, reason"
                  />
                  {/* W229: Status overview keeps hidden rows discoverable. */}
                  <View
                    style={{
                      flexDirection: "row",
                      gap: theme.spacing.sm,
                      flexWrap: "wrap",
                    }}
                  >
                    {(
                      [
                        { label: "New", action: "NEW" },
                        { label: "Updates", action: "UPDATE" },
                        { label: "Unchanged", action: "UNCHANGED" },
                      ] as const
                    ).map((item) => (
                      <Pressable
                        key={item.action}
                        accessibilityRole="button"
                        accessibilityLabel={`Show ${item.label.toLowerCase()} records`}
                        onPress={() => setPreviewAction(item.action)}
                        style={{
                          flexGrow: 1,
                          flexBasis: 110,
                          minWidth: 110,
                          gap: theme.spacing.xs,
                          padding: theme.spacing.md,
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          borderRadius: theme.radius.md,
                        }}
                      >
                        <Text color="textMuted">{item.label}</Text>
                        <Text variant="bodyStrong">
                          {posPreview?.summary[item.action] ?? 0}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                  <Text variant="bodyStrong">Display records</Text>
                  <View style={{ gap: theme.spacing.xs }}>
                    {(
                      [
                        {
                          action: "CHANGES",
                          label:
                            "Changes & items requiring attention (default)",
                        },
                        { action: "ALL", label: "All records" },
                        { action: "UNCHANGED", label: "Unchanged only" },
                        { action: "MATCHED", label: "Matched only" },
                      ] as const
                    ).map((item) => (
                      <Pressable
                        key={item.action}
                        accessibilityRole="radio"
                        accessibilityState={{
                          checked: previewAction === item.action,
                        }}
                        onPress={() => setPreviewAction(item.action)}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: theme.spacing.sm,
                          paddingVertical: theme.spacing.xs,
                        }}
                      >
                        <Text
                          color={
                            previewAction === item.action
                              ? "primary"
                              : "textMuted"
                          }
                        >
                          {previewAction === item.action ? "◉" : "○"}
                        </Text>
                        <Text
                          color={
                            previewAction === item.action ? "text" : "textMuted"
                          }
                        >
                          {item.label}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                  <Text color="textMuted">Filter by status</Text>
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      gap: theme.spacing.xs,
                    }}
                  >
                    {[
                      "NEW",
                      "UPDATE",
                      "INACTIVE",
                      "MISSING",
                      "CONFLICT",
                      "INVALID",
                    ].map((action) => (
                      <Button
                        key={action}
                        label={action}
                        size="sm"
                        variant={
                          previewAction === action ? "primary" : "outline"
                        }
                        onPress={() => setPreviewAction(action)}
                      />
                    ))}
                  </View>
                </View>
                <View
                  style={{
                    gap: theme.spacing.sm,
                    paddingVertical: theme.spacing.xs,
                  }}
                >
                  {filteredPreviewRows.length === 0 ? (
                    <Text color="textMuted">
                      No products match the selected display filter and search.
                    </Text>
                  ) : null}
                  {filteredPreviewRows.map((row) => (
                    <View
                      key={row.rowId}
                      style={{
                        gap: theme.spacing.xs,
                        padding: theme.spacing.md,
                        borderWidth: 1,
                        borderColor:
                          row.action === "CONFLICT" || row.action === "INVALID"
                            ? theme.colors.danger
                            : theme.colors.border,
                        borderRadius: theme.radius.md,
                      }}
                    >
                      {eligiblePartialIds.has(row.rowId) ? (
                        <Checkbox
                          value={partialSelections.includes(row.rowId)}
                          onValueChange={(checked) =>
                            setPartialSelections((current) =>
                              checked
                                ? [...new Set([...current, row.rowId])]
                                : current.filter((id) => id !== row.rowId),
                            )
                          }
                          label={
                            row.action === "NEW"
                              ? "Create new Memgine Product and sync this external Product"
                              : "Sync this reviewed existing Product link"
                          }
                        />
                      ) : null}
                      <Text
                        variant="bodyStrong"
                        color={
                          row.action === "CONFLICT" || row.action === "INVALID"
                            ? "danger"
                            : "text"
                        }
                      >
                        {row.action} · {row.productName}
                      </Text>
                      <Text color="textMuted">
                        {row.externalSku ? `SKU: ${row.externalSku} · ` : ""}
                        {formatMinor(row.unitPriceMinor, row.currencyCode)}
                      </Text>
                      <Text color="textMuted">{previewCategoryLabel(row)}</Text>
                      {row.action === "UPDATE" ? (
                        <Text color="textMuted">
                          {previewChangeSummary(row)}
                        </Text>
                      ) : row.reason ? (
                        <Text color="textMuted">{row.reason}</Text>
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setPreviewDetailsRow(row)}
                        style={{
                          alignSelf: "flex-start",
                          paddingVertical: theme.spacing.xs,
                        }}
                      >
                        <Text color="primary">
                          › View changes and technical details
                        </Text>
                      </Pressable>
                      {row.hasDependentBusinessRules ? (
                        <Text color="danger">
                          Dependent business rules require review.
                        </Text>
                      ) : null}
                      {renderRemoveMapping(row)}
                      {row.action === "NEW" || row.action === "CONFLICT" ? (
                        <Button
                          label={
                            row.action === "NEW"
                              ? "Review Product"
                              : "Resolve Conflict"
                          }
                          size="sm"
                          variant="outline"
                          onPress={() => {
                            if (row.action === "NEW")
                              void openBulkMatching(row.rowId);
                            else void openPreviewResolution(row);
                          }}
                        />
                      ) : null}
                    </View>
                  ))}
                </View>
                {applyUncertain ? (
                  <Text color="danger">
                    The server did not confirm apply. Do not create a new
                    preview; retry uses the same approval key.
                  </Text>
                ) : null}
                {previewExpired ? (
                  <Text color="danger">
                    This preview is no longer valid. Generate a fresh preview
                    before applying any changes.
                  </Text>
                ) : null}
                <View
                  style={{
                    flexDirection: "row",
                    gap: theme.spacing.sm,
                    flexWrap: "wrap",
                    paddingTop: theme.spacing.sm,
                    borderTopWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <Button
                    label="Close"
                    variant="outline"
                    onPress={() => setPosPreview(null)}
                  />
                </View>
              </View>
            </ScrollView>
            {previewListScrolled ? (
              <View
                style={{
                  position: "absolute",
                  right: theme.spacing.sm,
                  bottom: theme.spacing.sm,
                }}
              >
                <Button
                  label="Back to top"
                  size="sm"
                  variant="primary"
                  onPress={() => {
                    previewListRef.current?.scrollTo({ y: 0, animated: true });
                    setPreviewListScrolled(false);
                  }}
                />
              </View>
            ) : null}
          </View>
        ) : null}
      </Modal>
      <Modal
        visible={showCategoryCorrespondences}
        onClose={() => setShowCategoryCorrespondences(false)}
        title="Category Mapping"
        scrollable
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text color="textMuted">
            Approve each category mapping explicitly. Category names are
            informational; the saved IDs control reconciliation. Saving or
            deactivating one invalidates the current preview.
          </Text>
          {availableExternalCategories.map((external) => {
            const existing = categoryCorrespondences.find(
              (item) => item.externalCategoryId === external.externalCategoryId,
            );
            const canonical = canonicalCategories.find(
              (item) => item.id === existing?.productCatalogCategoryId,
            );
            return (
              <Pressable
                key={external.externalCategoryId}
                onPress={() => {
                  setSelectedExternalCategory(external);
                  setSelectedCanonicalCategoryId(
                    existing?.productCatalogCategoryId ?? "",
                  );
                }}
                style={{
                  padding: theme.spacing.sm,
                  borderWidth: 1,
                  borderColor:
                    selectedExternalCategory?.externalCategoryId ===
                    external.externalCategoryId
                      ? theme.colors.primary
                      : theme.colors.border,
                  borderRadius: theme.radius.md,
                }}
              >
                <Text variant="bodyStrong">
                  {external.categoryName ?? "Unnamed Poynt category"}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    setExpandedCategoryTechnicalId((current) =>
                      current === external.externalCategoryId
                        ? null
                        : external.externalCategoryId,
                    )
                  }
                  style={{
                    alignSelf: "flex-start",
                    paddingVertical: theme.spacing.xs,
                  }}
                >
                  <Text color="textMuted">
                    {expandedCategoryTechnicalId === external.externalCategoryId
                      ? "▾ Hide technical details"
                      : "▸ Technical details"}
                  </Text>
                </Pressable>
                {expandedCategoryTechnicalId === external.externalCategoryId ? (
                  <View style={{ gap: theme.spacing.xs }}>
                    <Text color="textMuted">
                      Poynt Category ID: {external.externalCategoryId}
                    </Text>
                    {external.parentExternalCategoryId ? (
                      <Text color="textMuted">
                        Parent Category ID: {external.parentExternalCategoryId}
                      </Text>
                    ) : null}
                    {existing ? (
                      <Text color="textMuted">
                        Memgine Category ID: {existing.productCatalogCategoryId}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
                <Text color={existing ? "text" : "textMuted"}>
                  {existing
                    ? `Approved → ${canonical?.name ?? "Category name unavailable"}`
                    : "No approved category mapping"}
                </Text>
                {existing ? (
                  <Button
                    label="Deactivate"
                    size="sm"
                    variant="outline"
                    onPress={() => setCorrespondenceToDeactivate(existing)}
                  />
                ) : null}
              </Pressable>
            );
          })}
          {!availableExternalCategories.length ? (
            <Text color="textMuted">
              No Poynt categories are available in this preview. Configure the
              provider catalog ID and generate a fresh preview.
            </Text>
          ) : null}
          {selectedExternalCategory ? (
            <View
              style={{
                gap: theme.spacing.sm,
                borderTopWidth: 1,
                borderColor: theme.colors.border,
                paddingTop: theme.spacing.md,
              }}
            >
              <Text variant="bodyStrong">
                Map POS category{" "}
                {selectedExternalCategory.categoryName ??
                  selectedExternalCategory.externalCategoryId}
              </Text>
              <Text color="textMuted">
                Poynt category ID: {selectedExternalCategory.externalCategoryId}
              </Text>
              {canonicalCategories.map((category) => (
                <Pressable
                  key={category.id}
                  onPress={() => setSelectedCanonicalCategoryId(category.id)}
                  style={{
                    padding: theme.spacing.sm,
                    borderWidth: 1,
                    borderColor:
                      selectedCanonicalCategoryId === category.id
                        ? theme.colors.primary
                        : theme.colors.border,
                    borderRadius: theme.radius.md,
                  }}
                >
                  <Text>
                    {selectedCanonicalCategoryId === category.id ? "●" : "○"}{" "}
                    {category.name} · {category.id}
                  </Text>
                </Pressable>
              ))}
              <Button
                label={
                  savingCategoryCorrespondence
                    ? "Saving…"
                    : "Confirm category mapping"
                }
                disabled={
                  !selectedCanonicalCategoryId || savingCategoryCorrespondence
                }
                onPress={() => void saveCategoryCorrespondence()}
              />
            </View>
          ) : null}
          <View
            style={{
              flexDirection: "row",
              gap: theme.spacing.sm,
              flexWrap: "wrap",
            }}
          >
            <Button
              label="Close"
              variant="outline"
              onPress={() => setShowCategoryCorrespondences(false)}
            />
            <Button
              label="Generate fresh preview"
              variant="outline"
              onPress={() => {
                setShowCategoryCorrespondences(false);
                setShowPosSync(true);
              }}
            />
          </View>
        </View>
      </Modal>
      <Modal
        visible={correspondenceToDeactivate !== null}
        onClose={() => setCorrespondenceToDeactivate(null)}
        title="Remove category mapping"
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text>
            Remove this approved category mapping? It will not change products
            or mappings, but a fresh preview is required.
          </Text>
          <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
            <Button
              label="Cancel"
              variant="outline"
              onPress={() => setCorrespondenceToDeactivate(null)}
            />
            <Button
              label="Deactivate"
              onPress={() =>
                correspondenceToDeactivate &&
                void deactivateCategoryCorrespondence(
                  correspondenceToDeactivate,
                )
              }
            />
          </View>
        </View>
      </Modal>
      <Modal
        visible={showPartialConfirmation}
        onClose={() => {
          if (!partialSaving) setShowPartialConfirmation(false);
        }}
        title="Confirm partial synchronization"
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text variant="bodyStrong">
            Sync {selectedPartialCount} selected Products?
          </Text>
          <Text>
            This batch will create {selectedNewCount} new Memgine Product(s) and
            link {selectedLinkedCount} external Product(s) to existing Memgine
            Products. Only the {selectedPartialCount} explicitly selected rows
            will be applied. The other preview rows will not create Products or
            mappings.
          </Text>
          <Text color="textMuted">
            After success, generate a fresh Ajax preview to continue. This
            preview will be marked applied.
          </Text>
          {partialError ? <Text color="danger">{partialError}</Text> : null}
          <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
            <Button
              label="Cancel"
              variant="outline"
              disabled={partialSaving}
              onPress={() => setShowPartialConfirmation(false)}
            />
            <Button
              label={
                partialSaving
                  ? "Synchronizing…"
                  : `Confirm Sync ${selectedPartialCount}`
              }
              disabled={partialSaving || selectedPartialCount === 0}
              onPress={() => {
                setShowPartialConfirmation(false);
                void syncSelectedLinks();
              }}
            />
          </View>
        </View>
      </Modal>
      <Modal
        visible={showBulkMatching}
        onClose={() => {
          if (bulkSaving || bulkRetryLocked || bulkInFlight.current) return;
          if (syncReview) {
            setSyncReview(false);
            setBulkReviewConfirmed(false);
            return;
          }
          setShowBulkMatching(false);
        }}
        title={
          syncReview || bulkRetryLocked
            ? "Review Selected Products"
            : "Select & Synchronize POS Products"
        }
        maxWidth={syncModalWidth}
        scrollable={false}
      >
        {syncReview || bulkRetryLocked ? (
          <ProductMatchingReview
            height={viewportHeight}
            footer={
              <>
                {bulkError ? <Text color="danger">{bulkError}</Text> : null}
                {bulkNewIds.length ? (
                  <View
                    style={{
                      padding: theme.spacing.sm,
                      backgroundColor: theme.colors.warningSoft,
                      borderRadius: theme.radius.md,
                    }}
                  >
                    <Text color="warning" variant="bodyStrong">
                      {bulkNewIds.length} new products will be created.
                    </Text>
                    <Text>
                      {
                        bulkMatchSuggestions.filter(
                          (r) =>
                            bulkNewIds.includes(r.row.rowId) &&
                            r.candidates.length,
                        ).length
                      }{" "}
                      have possible existing matches. Creating separately does
                      not automatically share benefits or offers.
                    </Text>
                  </View>
                ) : null}
                {!bulkRetryLocked ? (
                  <Checkbox
                    value={bulkReviewConfirmed}
                    disabled={bulkSaving}
                    onValueChange={setBulkReviewConfirmed}
                    label={
                      bulkNewIds.length
                        ? "I reviewed all selected products and explicitly approve the selected new product creation."
                        : "I approve all selected product changes."
                    }
                  />
                ) : null}
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    gap: theme.spacing.sm,
                  }}
                >
                  <Button
                    label="Back"
                    variant="outline"
                    disabled={bulkSaving || bulkRetryLocked}
                    onPress={() => {
                      setSyncReview(false);
                      setBulkReviewConfirmed(false);
                    }}
                  />
                  <Button
                    label={
                      bulkSaving
                        ? "Synchronizing…"
                        : bulkRetryLocked
                          ? "Retry same batch"
                          : `Confirm ${bulkCount} Products`
                    }
                    disabled={
                      bulkSaving ||
                      (!bulkRetryLocked &&
                        (!bulkCanSync ||
                          !bulkReviewConfirmed ||
                          bulkCandidatesLoading))
                    }
                    onPress={() => void syncBulkSelected()}
                  />
                </View>
                {bulkRetryLocked ? (
                  <View style={{ gap: theme.spacing.xs }}>
                    <Text color="textMuted">
                      Retry uses the original idempotency key. If retry cannot
                      confirm the outcome, check the existing mappings before
                      abandoning this batch and generating a fresh preview.
                    </Text>
                    <Checkbox
                      value={bulkRecoveryConfirmed}
                      onValueChange={(value) => {
                        if (!bulkSaving) setBulkRecoveryConfirmed(value);
                      }}
                      label="I have checked the synchronization outcome and want to discard this preview."
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      label="Discard preview and return"
                      disabled={bulkSaving || !bulkRecoveryConfirmed}
                      onPress={() => {
                        if (bulkInFlight.current) return;
                        bulkBatch.current = null;
                        setBulkRetryLocked(false);
                        setBulkRecoveryConfirmed(false);
                        setShowBulkMatching(false);
                        setPosPreview(null);
                        setPartialSelections([]);
                        setPreviewLinkNotice(undefined);
                        setShowPosSync(true);
                        void load();
                      }}
                    />
                  </View>
                ) : null}
              </>
            }
          >
            <Text color="textMuted">
              {stores.find((s) => s.id === selectedSyncStoreId)?.name ||
                "Selected store"}{" "}
              ·{" "}
              {catalogs.find(
                (c) => c.productCatalogId === posPreview?.productCatalogId,
              )?.catalogName ||
                activeCatalog?.catalogName ||
                "Selected catalog"}
            </Text>
            <Text variant="bodyStrong">
              {bulkSelectedEntries.length} link · {bulkNewIds.length} create ·{" "}
              {newPreviewRows.length - bulkCount} not selected
            </Text>
            {bulkSelectedEntries.map(({ row, product }) => (
              <View
                key={row.rowId}
                style={{
                  padding: theme.spacing.sm,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  borderRadius: theme.radius.md,
                }}
              >
                <Text variant="bodyStrong">
                  {row.productName} → {product.productName}
                </Text>
                <Text color="textMuted">
                  Link existing · {product.catalogName || "Memgine catalog"}
                  {bulkSuggestionStoreSummary([product])}
                </Text>
              </View>
            ))}
            {bulkMatchSuggestions
              .filter((r) => bulkNewIds.includes(r.row.rowId))
              .map(({ row, candidates }) => (
                <View
                  key={row.rowId}
                  style={{
                    padding: theme.spacing.sm,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderRadius: theme.radius.md,
                  }}
                >
                  <Text variant="bodyStrong">{row.productName}</Text>
                  <Text color={candidates.length ? "warning" : "textMuted"}>
                    {candidates.length
                      ? "Create separate product despite possible match"
                      : "Create new product"}
                  </Text>
                </View>
              ))}
          </ProductMatchingReview>
        ) : (
          <ProductMatchingReview
            height={viewportHeight}
            footer={
              <>
                <Text variant="bodyStrong">
                  {bulkSelectedEntries.length} link · {bulkNewIds.length} create
                  · {newPreviewRows.length - bulkCount} not selected
                </Text>
                <Button
                  label={`Review ${bulkCount} Selected Products`}
                  disabled={
                    !bulkCanSync ||
                    bulkCandidatesLoading ||
                    bulkSaving ||
                    blockingPreviewRows.length > 0
                  }
                  onPress={() => {
                    setBulkReviewConfirmed(false);
                    setSyncReview(true);
                  }}
                />
              </>
            }
          >
            <Text color="textMuted">
              {stores.find((s) => s.id === selectedSyncStoreId)?.name ||
                "Selected store"}{" "}
              ·{" "}
              {catalogs.find(
                (c) => c.productCatalogId === posPreview?.productCatalogId,
              )?.catalogName ||
                activeCatalog?.catalogName ||
                "Selected catalog"}
            </Text>
            <Text variant="bodyStrong">
              {newPreviewRows.length} new POS products ·{" "}
              {bulkCandidatesReady
                ? bulkMatchSuggestions.filter((r) => r.suggested).length
                : "—"}{" "}
              suggested · {bulkCount} selected
            </Text>
            {bulkCandidatesLoading ? (
              <Text>Finding existing products…</Text>
            ) : null}
            {bulkError ? <Text color="danger">{bulkError}</Text> : null}
            <View
              style={{
                gap: theme.spacing.xs,
                padding: theme.spacing.sm,
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: theme.radius.md,
              }}
            >
              <Text variant="bodyStrong">Create new Memgine products</Text>
              <Text color="textMuted">
                You can create separate products even when possible matches
                exist. This does not transfer existing benefits or offers.
                Nothing is saved until final approval.
              </Text>
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: theme.spacing.sm,
                }}
              >
                <Button
                  label={`Select all ${newPreviewRows.length} as new`}
                  variant="outline"
                  disabled={
                    !bulkCandidatesReady ||
                    bulkCandidatesLoading ||
                    newPreviewRows.length === 0 ||
                    newPreviewRows.length > 500 ||
                    bulkSaving
                  }
                  onPress={() =>
                    bulkCreate(newPreviewRows.map((row) => row.rowId))
                  }
                />
                <Button
                  label="Select filtered as new"
                  variant="outline"
                  disabled={
                    !bulkCandidatesReady ||
                    bulkCandidatesLoading ||
                    !bulkVisibleRows.length ||
                    bulkVisibleRows.length > 500 ||
                    bulkSaving
                  }
                  onPress={() =>
                    bulkCreate(bulkVisibleRows.map(({ row }) => row.rowId))
                  }
                />
                {bulkError && !bulkCandidatesReady && !bulkCandidatesLoading ? (
                  <Button
                    label="Retry matching"
                    variant="outline"
                    onPress={() => void openBulkMatching()}
                  />
                ) : null}
              </View>
              {newPreviewRows.length > 500 ? (
                <Text color="textMuted">
                  Use the search or category filters to select at most 500 per
                  batch.
                </Text>
              ) : null}
              {blockingPreviewRows.length ? (
                <Text color="danger">
                  Resolve conflicts and invalid rows in the POS preview before
                  synchronization.
                </Text>
              ) : null}
            </View>
            <Input
              value={bulkSearch}
              onChangeText={setBulkSearch}
              placeholder="Search product name, category, SKU or Short Code"
            />
            <MatchingFilters
              options={[
                ["ALL", "All"],
                ["SELECTED", "Selected"],
                ["UNIQUE", "Unique matches"],
                ["MULTIPLE", "Review required"],
                ["NONE", "No match"],
              ].map(([value, label]) => ({ value, label }))}
              value={bulkFilter}
              onChange={(v) => setBulkFilter(v)}
            />
            <MatchingFilters
              options={[
                { value: "", label: "All categories" },
                ...bulkCategoryOptions.map((c) => ({ value: c, label: c })),
              ]}
              value={bulkCategory}
              onChange={setBulkCategory}
            />
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: theme.spacing.xs,
              }}
            >
              <Button
                size="sm"
                variant="outline"
                label="Select filtered unique matches"
                disabled={
                  !bulkCandidatesReady ||
                  !bulkVisibleRows.some((r) => r.suggested)
                }
                onPress={() =>
                  bulkVisibleRows.forEach((r) => {
                    if (
                      r.suggested &&
                      !bulkSelections[r.row.rowId] &&
                      !bulkCreateIds.includes(r.row.rowId)
                    )
                      bulkChoose(r.row.rowId, r.suggested.productId);
                  })
                }
              />
              <Button
                size="sm"
                variant="outline"
                label="Create unmatched products"
                disabled={
                  !bulkCandidatesReady ||
                  !bulkVisibleRows.some(
                    (r) => !r.candidates.length && !bulkSelections[r.row.rowId],
                  )
                }
                onPress={() =>
                  bulkCreate(
                    bulkVisibleRows
                      .filter(
                        (r) =>
                          !r.candidates.length && !bulkSelections[r.row.rowId],
                      )
                      .map((r) => r.row.rowId),
                  )
                }
              />
              <Button
                size="sm"
                variant="outline"
                label="Clear selections"
                disabled={!bulkCount}
                onPress={() => {
                  setBulkSelections({});
                  setBulkCreateIds([]);
                  setBulkReviewConfirmed(false);
                }}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="About matching"
                onPress={() => setSyncHelp((v) => !v)}
              >
                <Text color="primary">ⓘ</Text>
              </Pressable>
            </View>
            {syncHelp ? (
              <Text color="textMuted">
                Suggestions compare name, SKU, category and variants. Filters do
                not change your selections. Store prices may differ.
              </Text>
            ) : null}
            <Checkbox
              value={bulkIncludeLegacy}
              label="Include products without an active store mapping"
              onValueChange={(v) => {
                setBulkIncludeLegacy(v);
                setBulkReviewConfirmed(false);
                if (!v)
                  setBulkSelections((old) =>
                    Object.fromEntries(
                      Object.entries(old).filter(([, id]) =>
                        bulkOperationalProductIds.has(id),
                      ),
                    ),
                  );
              }}
            />
            {bulkHiddenSelectedCount > 0 ? (
              <>
                <Text color="danger">
                  {bulkHiddenSelectedCount} selected products are outside the
                  current filters.
                </Text>
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    gap: theme.spacing.xs,
                  }}
                >
                  <Button
                    size="sm"
                    variant="outline"
                    label="Show all selected"
                    onPress={showAllBulkSelected}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    label="Clear hidden selections"
                    onPress={clearHiddenBulkSelections}
                  />
                </View>
              </>
            ) : null}
            {bulkCount > 500 ? (
              <Text color="danger">Select at most 500 products per batch.</Text>
            ) : null}
            <View style={{ gap: theme.spacing.sm }}>
              {bulkCandidatesReady
                ? [...bulkVisibleRows]
                    .sort((a, b) =>
                      a.row.productName.localeCompare(b.row.productName),
                    )
                    .map(({ row, candidates, suggested }) => {
                      const picked = bulkSelections[row.rowId];
                      const chosen = bulkCandidates.find(
                        (p) => p.productId === picked,
                      );
                      const isNew = bulkCreateIds.includes(row.rowId);
                      const expanded = syncExpandedRow === row.rowId;
                      const term = (bulkTargetSearch[row.rowId] || "")
                        .trim()
                        .toLowerCase();
                      const manual = bulkOpenTarget === row.rowId;
                      const available = manual
                        ? bulkCandidates
                            .filter(
                              (p) =>
                                p.active &&
                                p.organizationId === org &&
                                (bulkIncludeLegacy ||
                                  bulkOperationalProductIds.has(p.productId)) &&
                                [
                                  p.productName,
                                  p.sku,
                                  p.shortCode,
                                  p.catalogName,
                                  p.categoryName,
                                  ...candidateExternalLinks(p.productId).map(
                                    (l) =>
                                      l.snapshot?.externalSku || l.externalSku,
                                  ),
                                ].some((v) => v?.toLowerCase().includes(term)),
                            )
                            .slice(0, 100)
                        : candidates;
                      const displayed = [
                        ...new Map(
                          [...available, ...(chosen ? [chosen] : [])].map(
                            (p) => [p.productId, p],
                          ),
                        ).values(),
                      ];
                      const source = {
                        name: row.productName,
                        sku: row.externalSku || "Unavailable",
                        shortCode:
                          row.shortCode ??
                          row.proposedAttributes?.shortCode ??
                          "",
                        category: previewCategoryLabel(row),
                        price: formatMinor(
                          row.unitPriceMinor,
                          row.currencyCode,
                        ),
                        store:
                          stores.find((s) => s.id === selectedSyncStoreId)
                            ?.name || "Selected store",
                        catalog:
                          catalogs.find(
                            (c) =>
                              c.productCatalogId ===
                              posPreview?.productCatalogId,
                          )?.catalogName ||
                          activeCatalog?.catalogName ||
                          "Selected catalog",
                      };
                      const target = (
                        product: OrganizationProduct,
                        link?: OrganizationCommerceProductMapping,
                      ) => ({
                        name:
                          link?.snapshot?.productName || product.productName,
                        sku:
                          link?.snapshot?.externalSku ||
                          link?.externalSku ||
                          product.sku ||
                          "Unavailable",
                        shortCode:
                          link?.snapshot?.shortCode ?? product.shortCode ?? "",
                        category: link
                          ? candidateCategoryLabel(link)
                          : product.categoryName || "Category unavailable",
                        price: link?.snapshot
                          ? formatMinor(
                              link.snapshot.unitPriceMinorSnapshot,
                              link.snapshot.currencyCode,
                            )
                          : product.basePriceMinor == null
                            ? "Unavailable"
                            : formatMinor(
                                product.basePriceMinor,
                                product.currencyCode || row.currencyCode,
                              ),
                        store: link
                          ? candidateStoreLabel(link)
                          : bulkOperationalProductIds.has(product.productId)
                            ? "Active manual catalogue"
                            : "Historical / no operational POS link",
                        catalog: link
                          ? externalCatalogLabel(link)
                          : product.catalogName || "Memgine catalog",
                      });
                      return (
                        <MatchingRow
                          key={row.rowId}
                          name={source.name}
                          detail={`${source.sku} · ${source.category} · ${source.price}`}
                          source={`${source.store} · ${source.catalog}`}
                          selected={!!picked || isNew}
                          expanded={expanded}
                          onExpand={() => {
                            setSyncExpandedRow(expanded ? "" : row.rowId);
                            setBulkOpenTarget("");
                          }}
                          onSelect={() => {
                            if (picked || isNew) bulkClear(row.rowId);
                            else if (suggested)
                              bulkChoose(row.rowId, suggested.productId);
                            else if (candidates.length === 0)
                              bulkCreate([row.rowId]);
                            else setSyncExpandedRow(row.rowId);
                          }}
                          status={
                            isNew
                              ? "Create new product"
                              : chosen
                                ? `Link to: ${chosen.productName}`
                                : suggested
                                  ? "1 suggested match"
                                  : candidates.length
                                    ? `${candidates.length} possible match(es) · Review required`
                                    : "No match"
                          }
                          suggestion={
                            chosen || suggested
                              ? `${(chosen || suggested)?.catalogName || "Memgine catalog"}${bulkSuggestionStoreSummary([(chosen || suggested)!])}`
                              : undefined
                          }
                        >
                          {isNew && candidates.length ? (
                            <Text color="warning">
                              Possible existing product found. Creating
                              separately will not share its benefits or offers.
                            </Text>
                          ) : null}
                          {manual ? (
                            <Input
                              value={bulkTargetSearch[row.rowId] || ""}
                              onChangeText={(v) =>
                                setBulkTargetSearch((old) => ({
                                  ...old,
                                  [row.rowId]: v,
                                }))
                              }
                              placeholder="Search existing Memgine products"
                            />
                          ) : null}
                          {displayed.map((product) => (
                            <View
                              key={product.productId}
                              style={{
                                padding: theme.spacing.sm,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                borderRadius: theme.radius.md,
                                gap: theme.spacing.xs,
                              }}
                            >
                              {candidateExternalLinks(product.productId)
                                .length ? (
                                candidateExternalLinks(product.productId).map(
                                  (l) => (
                                    <ProductMatchComparison
                                      key={l.mappingId}
                                      source={source}
                                      target={target(product, l)}
                                    />
                                  ),
                                )
                              ) : (
                                <ProductMatchComparison
                                  source={source}
                                  target={target(product)}
                                />
                              )}
                              <View
                                style={{
                                  flexDirection: "row",
                                  flexWrap: "wrap",
                                }}
                              >
                                <Button
                                  size="sm"
                                  variant={
                                    picked === product.productId ||
                                    suggested?.productId === product.productId
                                      ? "primary"
                                      : "outline"
                                  }
                                  label={
                                    picked === product.productId
                                      ? "Selected"
                                      : "Link existing product"
                                  }
                                  onPress={() =>
                                    bulkChoose(row.rowId, product.productId)
                                  }
                                />
                              </View>
                            </View>
                          ))}
                          <View
                            style={{
                              flexDirection: "row",
                              flexWrap: "wrap",
                              gap: theme.spacing.xs,
                            }}
                          >
                            <Button
                              size="sm"
                              variant="outline"
                              label={
                                manual
                                  ? "Show suggestions"
                                  : "Search another product"
                              }
                              onPress={() =>
                                setBulkOpenTarget(manual ? "" : row.rowId)
                              }
                            />
                            <Button
                              size="sm"
                              variant="outline"
                              label={
                                candidates.length
                                  ? "Create separate product"
                                  : "Create new product"
                              }
                              onPress={() => bulkCreate([row.rowId])}
                            />
                            {picked || isNew ? (
                              <Button
                                size="sm"
                                variant="outline"
                                label="Clear"
                                onPress={() => bulkClear(row.rowId)}
                              />
                            ) : null}
                          </View>
                          {chosen || suggested ? (
                            <ProductMappingPreview
                              key={(chosen || suggested)!.productId}
                              source={source}
                              target={target(
                                (chosen || suggested)!,
                                candidateExternalLinks(
                                  (chosen || suggested)!.productId,
                                )[0],
                              )}
                            />
                          ) : null}
                        </MatchingRow>
                      );
                    })
                : null}
            </View>
          </ProductMatchingReview>
        )}
      </Modal>
      <Modal
        visible={resolvingPreviewRow !== null}
        onClose={() => {
          setResolvingPreviewRow(null);
          setSelectedCanonicalProductId("");
        }}
        title="Link to Existing Memgine Product"
        maxWidth={syncModalWidth}
        scrollable
      >
        {resolvingPreviewRow ? (
          <View style={{ gap: theme.spacing.md }}>
            <Text variant="bodyStrong">{resolvingPreviewRow.productName}</Text>
            <Text color="textMuted">
              External SKU: {resolvingPreviewRow.externalSku ?? "Not provided"}
            </Text>
            <Text color="textMuted">
              Poynt categories:{" "}
              {resolvingPreviewRow.externalCategories?.length
                ? resolvingPreviewRow.externalCategories
                    .map(
                      (category) =>
                        `${category.categoryName ?? "Unnamed"} (${category.externalCategoryId})`,
                    )
                    .join(", ")
                : resolvingPreviewRow.categoryMetadataAvailable
                  ? "Uncategorized"
                  : "Metadata unavailable"}
            </Text>
            <Text color="textMuted">
              Search operational Memgine products by default. Selecting a
              Product assigns this external item to its Memgine identity during
              Apply. No existing Product is merged or deleted. Leave the row NEW
              to create a new Memgine Product instead.
            </Text>
            <Input
              label="Search existing Memgine Products"
              value={previewCandidateSearch}
              onChangeText={(value) => {
                setPreviewCandidateSearch(value);
                setSelectedCanonicalProductId("");
              }}
              placeholder="Product name or internal code"
            />
            <Checkbox
              value={previewIncludeLegacy}
              label="Include legacy / unavailable products (migration only)"
              onValueChange={(value) => {
                if (savingResolution || previewCandidatesLoading) return;
                setPreviewIncludeLegacy(value);
                setSelectedCanonicalProductId("");
              }}
            />
            {previewCandidatesLoading ? (
              <Text color="textMuted">Loading candidates…</Text>
            ) : null}
            {previewCandidatesError ? (
              <Text color="danger">{previewCandidatesError}</Text>
            ) : null}
            {resolutionCandidates.map((product) => (
              <Pressable
                key={product.productId}
                onPress={() => setSelectedCanonicalProductId(product.productId)}
                style={{
                  padding: theme.spacing.sm,
                  borderWidth: 1,
                  borderColor:
                    selectedCanonicalProductId === product.productId
                      ? theme.colors.primary
                      : theme.colors.border,
                  borderRadius: theme.radius.md,
                }}
              >
                <Text variant="bodyStrong">
                  {selectedCanonicalProductId === product.productId ? "●" : "○"}{" "}
                  {product.productName}
                </Text>
                <Text color="textMuted">
                  Memgine catalog: {product.catalogName ?? "—"} · Code:{" "}
                  {product.productCode}
                  {!previewOperationalProductIds.has(product.productId)
                    ? " · Legacy / unavailable"
                    : ""}
                </Text>
                {mappings
                  .filter(
                    (link) =>
                      link.productId === product.productId &&
                      link.active &&
                      link.snapshot,
                  )
                  .slice(0, 3)
                  .map((link) => (
                    <Text key={link.mappingId} color="textMuted">
                      Existing external link:{" "}
                      {stores.find((store) => store.id === link.storeId)
                        ?.name ?? "Store"}
                      {" · "}
                      {link.snapshot?.productName ?? ""}
                      {" · SKU "}
                      {link.snapshot?.externalSku ?? "—"}
                      {" · "}
                      {formatMinor(
                        link.snapshot!.unitPriceMinorSnapshot,
                        link.snapshot!.currencyCode,
                      )}
                    </Text>
                  ))}
              </Pressable>
            ))}
            {!resolutionCandidates.length ? (
              <Text color="danger">
                {previewCandidatesLoading
                  ? "Searching…"
                  : "No matching Memgine Products. This row can remain NEW to create a Product on Apply."}
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
              <Button
                label="Cancel"
                variant="outline"
                onPress={() => setResolvingPreviewRow(null)}
              />
              <Button
                label={
                  savingResolution ? "Saving…" : "Confirm Existing Product Link"
                }
                disabled={!selectedCanonicalProductId || savingResolution}
                onPress={() => void resolvePreviewRow()}
              />
            </View>
          </View>
        ) : null}
      </Modal>
      <Modal
        visible={previewDetailsRow !== null}
        onClose={() => setPreviewDetailsRow(null)}
        title={
          previewDetailsRow
            ? `${previewDetailsRow.productName} — details`
            : "Product details"
        }
        scrollable
      >
        {previewDetailsRow ? (
          <View
            style={{ gap: theme.spacing.md, paddingBottom: theme.spacing.md }}
          >
            <Text variant="bodyStrong">
              {previewDetailsRow.action} · {previewDetailsRow.productName}
            </Text>
            {renderRemoveMapping(previewDetailsRow)}
            <Text color="textMuted">
              {previewDetailsRow.action === "NEW"
                ? "New POS Product. No existing Memgine snapshot is available for comparison."
                : previewDetailsRow.action === "MATCHED"
                  ? "Existing Memgine Product selected for this external Product."
                  : previewDetailsRow.action === "UNCHANGED"
                    ? "Product attributes match the stored snapshot."
                    : previewDetailsRow.action === "UPDATE"
                      ? "Comparison of the stored Memgine snapshot and incoming POS values. Changed fields are highlighted."
                      : (previewDetailsRow.reason ??
                        "Review the classification and technical details below.")}
            </Text>
            {previewDetailsRow.action === "UPDATE" &&
            previewAttributeRows(previewDetailsRow) ? (
              <View style={{ gap: theme.spacing.sm }}>
                <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
                  <View style={{ flex: 1 }}>
                    <Text variant="bodyStrong">Current Memgine</Text>
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text variant="bodyStrong">Incoming Poynt</Text>
                  </View>
                </View>
                {previewAttributeRows(previewDetailsRow)!.map((field) => (
                  <View
                    key={field.label}
                    style={{
                      gap: theme.spacing.xs,
                      paddingVertical: theme.spacing.xs,
                      borderBottomWidth: 1,
                      borderColor: theme.colors.border,
                    }}
                  >
                    <Text
                      variant="bodyStrong"
                      color={field.changed ? "primary" : "textMuted"}
                    >
                      {field.label}
                      {field.changed ? " · Changed" : ""}
                    </Text>
                    <View
                      style={{ flexDirection: "row", gap: theme.spacing.sm }}
                    >
                      <View style={{ flex: 1 }}>
                        <Text color="textMuted">{field.before}</Text>
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text>{field.after}</Text>
                      </View>
                    </View>
                  </View>
                ))}
                {previewDetailsRow.action === "UPDATE" &&
                !previewAttributeRows(previewDetailsRow)!.some(
                  (field) => field.changed,
                ) ? (
                  <Text color="textMuted">
                    No differences appear in the attributes supplied by the API.
                    The UPDATE classification may depend on other mapping or
                    sync data; no specific business-field change can be
                    confirmed here.
                  </Text>
                ) : null}
              </View>
            ) : previewDetailsRow.action === "UPDATE" ? (
              <Text color="textMuted">
                Previous and incoming Product attributes are unavailable. The
                specific reason for this UPDATE cannot be confirmed from the
                available data.
              </Text>
            ) : null}
            <View
              style={{
                gap: theme.spacing.xs,
                paddingTop: theme.spacing.sm,
                borderTopWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  setShowPreviewTechnicalDetails((value) => !value)
                }
                style={{
                  alignSelf: "flex-start",
                  paddingVertical: theme.spacing.xs,
                }}
              >
                <Text color="textMuted">
                  {showPreviewTechnicalDetails
                    ? "▾ Hide technical details"
                    : "▸ Technical details"}
                </Text>
              </Pressable>
              {showPreviewTechnicalDetails ? (
                <View style={{ gap: theme.spacing.xs }}>
                  {(
                    [
                      ["Poynt Product ID", previewDetailsRow.externalProductId],
                      ["Poynt Variant ID", previewDetailsRow.externalVariantId],
                      [
                        "Memgine Product ID",
                        previewDetailsRow.canonicalProductId,
                      ],
                      ["Existing mapping ID", previewDetailsRow.mappingId],
                      ["Preview row ID", previewDetailsRow.rowId],
                      ["Store ID", posPreview?.storeId],
                      [
                        "Integration ID",
                        posPreview?.integrationConfigurationId,
                      ],
                      ["Catalog ID", posPreview?.productCatalogId],
                      [
                        "Provider categories",
                        previewDetailsRow.externalCategories
                          ?.map(
                            (category) =>
                              `${category.categoryName ?? "Unnamed"} (${category.externalCategoryId})`,
                          )
                          .join(", "),
                      ],
                      ["Classification reason", previewDetailsRow.reason],
                      [
                        "Previous source timestamp",
                        previewDetailsRow.previousAttributes?.sourceUpdatedAt,
                      ],
                      [
                        "Incoming source timestamp",
                        previewDetailsRow.proposedAttributes?.sourceUpdatedAt,
                      ],
                      [
                        "Eligible to apply",
                        previewDetailsRow.eligibleForApply ? "Yes" : "No",
                      ],
                    ] as Array<[string, string | null | undefined]>
                  ).map(([label, value]) => (
                    <View key={label} style={{ gap: 2 }}>
                      <Text color="textMuted">{label}</Text>
                      <Text>{value || "—"}</Text>
                    </View>
                  ))}
                </View>
              ) : null}
            </View>
            <Button
              label="Close details"
              variant="outline"
              onPress={() => setPreviewDetailsRow(null)}
            />
          </View>
        ) : null}
      </Modal>
      <Modal
        visible={showReviewChanges}
        onClose={() => setShowReviewChanges(false)}
        title="Review POS synchronization changes"
        maxWidth={syncModalWidth}
        scrollable={false}
      >
        {posPreview ? (
          <View
            style={{
              height: viewportHeight * 0.86,
              maxHeight: viewportHeight * 0.9,
              minHeight: 0,
              flexShrink: 1,
            }}
          >
            <ScrollView
              style={{
                flex: 1,
                minHeight: 0,
                ...(Platform.OS === "web"
                  ? ({ overflowY: "auto" } as any)
                  : {}),
              }}
              contentContainerStyle={{
                gap: theme.spacing.md,
                paddingBottom: theme.spacing.md,
              }}
              showsVerticalScrollIndicator
            >
              <View style={{ gap: theme.spacing.md }}>
                <Text color="textMuted">
                  Review every proposed mapping before approval. Apply remains
                  atomic and is unavailable while conflicts or invalid records
                  remain.
                </Text>
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    gap: theme.spacing.sm,
                  }}
                >
                  {(
                    [
                      "NEW",
                      "MATCHED",
                      "UPDATE",
                      "UNCHANGED",
                      "INACTIVE",
                      "MISSING",
                      "CONFLICT",
                      "INVALID",
                    ] as const
                  ).map((action) => (
                    <Text
                      key={action}
                      color={
                        action === "CONFLICT" || action === "INVALID"
                          ? "danger"
                          : "textMuted"
                      }
                    >
                      {action}: {summaryValue(action)}
                    </Text>
                  ))}
                </View>
                {posPreview.rows.map((row) => (
                  <View
                    key={row.rowId}
                    style={{
                      gap: theme.spacing.xs,
                      padding: theme.spacing.sm,
                      borderWidth: 1,
                      borderColor:
                        row.action === "CONFLICT" || row.action === "INVALID"
                          ? theme.colors.danger
                          : theme.colors.border,
                      borderRadius: theme.radius.md,
                    }}
                  >
                    <Text variant="bodyStrong">
                      {row.action} · {row.productName}
                    </Text>
                    <Text color="textMuted">
                      {row.externalSku ? `SKU: ${row.externalSku} · ` : ""}
                      {formatMinor(row.unitPriceMinor, row.currencyCode)}
                    </Text>
                    <Text color="textMuted">{previewCategoryLabel(row)}</Text>
                    {row.action === "UPDATE" ? (
                      <Text color="textMuted">{previewChangeSummary(row)}</Text>
                    ) : row.reason ? (
                      <Text color="textMuted">{row.reason}</Text>
                    ) : null}
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setPreviewDetailsRow(row)}
                      style={{
                        alignSelf: "flex-start",
                        paddingVertical: theme.spacing.xs,
                      }}
                    >
                      <Text color="primary">
                        › View changes and technical details
                      </Text>
                    </Pressable>
                    {row.hasDependentBusinessRules ? (
                      <Text color="danger">
                        Dependent business-rule warning.
                      </Text>
                    ) : null}
                    {renderRemoveMapping(row)}
                    {row.action === "NEW" || row.action === "CONFLICT" ? (
                      <Button
                        label={
                          row.action === "NEW"
                            ? "Link Existing Memgine Product"
                            : "Inspect / resolve"
                        }
                        size="sm"
                        variant="outline"
                        onPress={() => {
                          setShowReviewChanges(false);
                          if (row.action === "NEW")
                            void openBulkMatching(row.rowId);
                          else void openPreviewResolution(row);
                        }}
                      />
                    ) : null}
                  </View>
                ))}
              </View>
            </ScrollView>
            <View
              style={{
                flexDirection: "row",
                gap: theme.spacing.sm,
                flexWrap: "wrap",
                paddingTop: theme.spacing.md,
                borderTopWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Button
                label="Close"
                variant="outline"
                onPress={() => setShowReviewChanges(false)}
              />
              <Button
                label={
                  posPreview.rows.some(
                    (r) => r.action === "NEW" && r.eligibleForApply && r.active,
                  )
                    ? "Review new products first"
                    : "Approve and continue"
                }
                disabled={
                  blockingPreviewRows.length > 0 ||
                  !posPreview.fullCatalogComplete ||
                  previewExpired ||
                  applyingPreview
                }
                onPress={() => {
                  setShowReviewChanges(false);
                  if (newPreviewRows.length) void openBulkMatching();
                  else setShowApplyConfirmation(true);
                }}
              />
            </View>
          </View>
        ) : null}
      </Modal>
      <Modal
        visible={showApplyConfirmation}
        onClose={() => setShowApplyConfirmation(false)}
        title="Apply catalog sync"
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text variant="bodyStrong">
            Apply this approved preview to the selected Memgine catalog?
          </Text>
          <Text color="textMuted">
            Apply is all-or-nothing. The server rejects the entire preview if it
            has expired, changed, or contains blocking records. No partial
            import will occur.
          </Text>
          <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
            <Button
              label="Cancel"
              variant="outline"
              onPress={() => setShowApplyConfirmation(false)}
            />
            <Button
              label={applyingPreview ? "Applying…" : "Confirm apply"}
              disabled={applyingPreview}
              onPress={() => void applyPosPreview()}
            />
          </View>
        </View>
      </Modal>
      <Modal
        visible={mappingProduct !== null}
        onClose={() => {
          setMappingProduct(null);
          setSelectedMappingId("");
        }}
        title="Resolve Conflicting External Links"
        scrollable
      >
        <View style={{ gap: theme.spacing.md }}>
          {mappingProduct ? (
            <>
              <View style={{ gap: theme.spacing.xs }}>
                <Text variant="bodyStrong">{mappingProduct.productName}</Text>
                <Text color="textMuted">
                  Memgine Product SKU: {mappingProduct.sku || "Not set"}
                </Text>
                <Text color="textMuted">
                  {mappingProduct.integrationName ?? "Integration"} ·
                  Organization-wide
                </Text>
              </View>
              <Text color="textMuted">
                Choose the one active mapping to keep. The other active mappings
                in this Product&apos;s integration and store scope will be
                deactivated.
              </Text>
              {activeOrganizationScopeMappings(mappingProduct).map(
                (mapping) => {
                  const recommended = recommendedMappingIds(
                    mappingProduct,
                  ).includes(mapping.mappingId);
                  const selected = selectedMappingId === mapping.mappingId;
                  return (
                    <Pressable
                      key={mapping.mappingId}
                      onPress={() => setSelectedMappingId(mapping.mappingId)}
                      style={{
                        gap: theme.spacing.xs,
                        padding: theme.spacing.md,
                        borderWidth: 1,
                        borderColor: selected
                          ? theme.colors.primary
                          : theme.colors.border,
                        borderRadius: theme.radius.md,
                      }}
                    >
                      <Text variant="bodyStrong">
                        {selected ? "●" : "○"}{" "}
                        {mapping.externalSku || "POS Product (SKU unavailable)"}
                        {recommended ? "  Recommended" : ""}
                      </Text>
                      {showMappingFixTechnicalDetails ? (
                        <View style={{ gap: theme.spacing.xs }}>
                          <Text color="textMuted">
                            External Product ID: {mapping.externalProductId}
                          </Text>
                          <Text color="textMuted">
                            Mapping ID: {mapping.mappingId}
                          </Text>
                        </View>
                      ) : null}
                      {mapping.externalSku ? (
                        <Text color="textMuted">
                          SKU: {mapping.externalSku}
                        </Text>
                      ) : null}
                      <Text color="textMuted">
                        Integration:{" "}
                        {mappingProduct.integrationName ?? "Integration"}
                      </Text>
                      <Text color="textMuted">Store: Organization-wide</Text>
                    </Pressable>
                  );
                },
              )}
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  setShowMappingFixTechnicalDetails((value) => !value)
                }
                style={{
                  alignSelf: "flex-start",
                  paddingVertical: theme.spacing.xs,
                }}
              >
                <Text color="textMuted">
                  {showMappingFixTechnicalDetails
                    ? "▾ Hide technical details"
                    : "▸ Technical details"}
                </Text>
              </Pressable>
              <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
                <Button
                  label="Cancel"
                  variant="outline"
                  onPress={() => {
                    setMappingProduct(null);
                    setSelectedMappingId("");
                  }}
                />
                <Button
                  label={resolvingMapping ? "Saving…" : "Resolve Legacy Links"}
                  disabled={!selectedMappingId || resolvingMapping}
                  onPress={() => void resolveMapping()}
                />
              </View>
            </>
          ) : null}
        </View>
      </Modal>
      <Modal
        visible={showCatalog}
        onClose={() => {
          setShowCatalog(false);
          setCatalogSetupContext(null);
          setCatalogManualOnly(false);
        }}
        title={
          catalogSetupContext
            ? "Set Up Memgine Catalog"
            : catalogEditing
              ? "Edit Catalog"
              : "Add Manual Catalog"
        }
        scrollable
      >
        <View style={{ gap: theme.spacing.md }}>
          {catalogSetupContext ? (
            <View style={{ gap: theme.spacing.xs }}>
              <Text color="textMuted">
                Store:{" "}
                {stores.find(
                  (store) => store.id === catalogSetupContext.storeId,
                )?.name ?? catalogSetupContext.storeId}
              </Text>
              <Text color="textMuted">
                Integration: {catalogSetupContext.integrationName ?? "Poynt"}
              </Text>
              <Text color="textMuted">
                Verified Poynt catalog:{" "}
                {catalogSetupContext.externalCatalogName ??
                  catalogSetupContext.externalCatalogId}
              </Text>
              <Text color="textMuted">
                The verified integration and external catalog identities are
                fixed for this setup.
              </Text>
            </View>
          ) : null}
          <Input
            label="Catalog Name"
            required
            value={catalog.catalogName ?? ""}
            onChangeText={(value) =>
              setCatalog((current: any) => ({ ...current, catalogName: value }))
            }
          />
          {!catalogSetupContext && !catalogManualOnly ? (
            <>
              <Text variant="bodyStrong">Source</Text>
              {(["MANUAL", "INTEGRATION"] as const).map((source) => (
                <Pressable
                  key={source}
                  onPress={() =>
                    setCatalog((current: any) => ({
                      ...current,
                      source,
                      integrationConfigurationId:
                        source === "MANUAL"
                          ? ""
                          : current.integrationConfigurationId,
                    }))
                  }
                  style={{
                    padding: theme.spacing.sm,
                    borderWidth: 1,
                    borderColor:
                      catalog.source === source
                        ? theme.colors.primary
                        : theme.colors.border,
                    borderRadius: theme.radius.md,
                  }}
                >
                  <Text>{source === "MANUAL" ? "Manual" : "Integration"}</Text>
                </Pressable>
              ))}
              {catalog.source === "INTEGRATION" ? (
                <View style={{ gap: theme.spacing.sm }}>
                  <Text variant="bodyStrong">Integration Configuration</Text>
                  {integrations.length ? (
                    <View style={{ gap: theme.spacing.sm }}>
                      {integrations.map((integration) => (
                        <Pressable
                          key={integration.id}
                          onPress={() =>
                            setCatalog((current: any) => ({
                              ...current,
                              integrationConfigurationId: integration.id,
                            }))
                          }
                          style={{
                            padding: theme.spacing.sm,
                            borderWidth: 1,
                            borderColor:
                              catalog.integrationConfigurationId ===
                              integration.id
                                ? theme.colors.primary
                                : theme.colors.border,
                            borderRadius: theme.radius.md,
                          }}
                        >
                          <Text variant="bodyStrong">
                            {integration.integrationName}
                          </Text>
                          <Text color="textMuted">{integration.provider}</Text>
                        </Pressable>
                      ))}
                      <Button
                        label="Manage Integrations"
                        size="sm"
                        variant="ghost"
                        onPress={() =>
                          router.push(
                            APP_ROUTES.orgAdmin.settings.integrations(
                              org,
                            ) as never,
                          )
                        }
                      />
                    </View>
                  ) : (
                    <View style={{ gap: theme.spacing.sm }}>
                      <Text color="textMuted">
                        No Integration Configurations are available for this
                        organization.
                      </Text>
                      <Button
                        label="Set Up Integration"
                        size="sm"
                        onPress={() =>
                          router.push(
                            APP_ROUTES.orgAdmin.settings.integrations(
                              org,
                            ) as never,
                          )
                        }
                      />
                    </View>
                  )}
                  <Input
                    label="External Catalog ID"
                    value={catalog.externalCatalogId ?? ""}
                    onChangeText={(value) =>
                      setCatalog((current: any) => ({
                        ...current,
                        externalCatalogId: value,
                      }))
                    }
                  />
                </View>
              ) : null}
            </>
          ) : null}
          {!catalogSetupContext && !catalogManualOnly ? (
            <Checkbox
              label="Active"
              value={catalog.active !== false}
              onValueChange={(active) =>
                setCatalog((current: any) => ({ ...current, active }))
              }
            />
          ) : null}
          <Button
            label={savingCatalog ? "Saving…" : "Save Catalog"}
            disabled={savingCatalog}
            onPress={() => void saveCatalog()}
          />
        </View>
      </Modal>
      <Modal
        visible={showProduct}
        onClose={() => setShowProduct(false)}
        title={editing ? "Edit Product" : "Add Product"}
        scrollable
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text color="textMuted">Catalog</Text>
          {catalogs.map((c) => (
            <Pressable
              key={c.productCatalogId}
              onPress={() => setCatalogId(c.productCatalogId)}
              style={{
                padding: theme.spacing.sm,
                borderWidth: 1,
                borderColor:
                  catalogId === c.productCatalogId
                    ? theme.colors.primary
                    : theme.colors.border,
                borderRadius: theme.radius.md,
              }}
            >
              <Text>
                {c.catalogName}
                {c.integrationName ? ` · ${c.integrationName}` : " · Manual"}
              </Text>
            </Pressable>
          ))}
          <Input
            label="Product Code"
            value={product.productCode ?? ""}
            onChangeText={(v) =>
              setProduct((p: any) => ({ ...p, productCode: v }))
            }
          />
          <Input
            label="Product Name"
            value={product.productName ?? ""}
            onChangeText={(v) =>
              setProduct((p: any) => ({ ...p, productName: v }))
            }
          />
          <Input
            label="SKU"
            value={product.sku ?? ""}
            onChangeText={(v) => setProduct((p: any) => ({ ...p, sku: v }))}
          />
          <Input
            label="Base price (major units)"
            keyboardType="decimal-pad"
            value={
              product.basePriceMinor
                ? String(Number(product.basePriceMinor) / 100)
                : ""
            }
            onChangeText={(v) =>
              setProduct((p: any) => ({
                ...p,
                basePriceMinor: String(moneyToMinor(v)),
              }))
            }
          />
          <Input
            label="Currency"
            value={product.currencyCode ?? "CAD"}
            maxLength={3}
            onChangeText={(v) =>
              setProduct((p: any) => ({ ...p, currencyCode: v.toUpperCase() }))
            }
          />
          {activeCatalog?.integrationConfigurationId ? (
            <Input
              label="External Product ID"
              value={product.externalProductId ?? ""}
              onChangeText={(v) =>
                setProduct((p: any) => ({ ...p, externalProductId: v }))
              }
            />
          ) : null}
          <Button label="Save Product" onPress={() => void save()} />
        </View>
      </Modal>
      <Modal
        visible={Boolean(imageProduct)}
        onClose={closeProductImage}
        title="Product Image"
        scrollable
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text variant="bodyStrong">{imageProduct?.productName}</Text>
          {imageProduct?.sku || imageProduct?.productCode ? (
            <Text color="textMuted">
              {imageProduct.sku || imageProduct.productCode}
            </Text>
          ) : null}
          <View style={{ alignItems: "center" }}>
            <View
              style={{
                width: 180,
                height: 180,
                borderRadius: theme.radius.md,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surfaceAlt,
                alignItems: "center",
                justifyContent: "center",
                overflow: "hidden",
              }}
            >
              {productImagePreviewUri ? (
                <Image
                  key={productImagePreviewUri}
                  source={{ uri: productImagePreviewUri }}
                  resizeMode="contain"
                  style={{ width: "100%", height: "100%" }}
                />
              ) : (
                <View style={{ alignItems: "center", gap: theme.spacing.xs }}>
                  <Ionicons
                    name="image-outline"
                    size={48}
                    color={theme.colors.textMuted}
                  />
                  <Text color="textMuted">
                    {productImageBusy && !editingProductImage
                      ? "Loading…"
                      : "No product image"}
                  </Text>
                </View>
              )}
            </View>
          </View>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: theme.spacing.sm,
            }}
          >
            <Button
              label={productImagePreviewUri ? "Replace Image" : "Upload Image"}
              variant="outline"
              disabled={productImageBusy || !editingProductImage}
              onPress={() => void selectProductImage()}
            />
            {productImagePreviewUri ? (
              <Button
                label="Remove Image"
                variant="outline"
                disabled={productImageBusy}
                onPress={() => {
                  setPendingProductImage(undefined);
                  setRemoveProductImage(Boolean(editingProductImage?.imageUrl));
                  setProductImageError(undefined);
                }}
              />
            ) : null}
          </View>
          <Text color="textMuted">
            This image is shared across all Stores linked to this product.
          </Text>
          {productImageError ? (
            <Text color="danger">{productImageError}</Text>
          ) : null}
          <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
            <View style={{ flex: 1 }}>
              <Button
                label="Cancel"
                variant="outline"
                disabled={productImageBusy}
                onPress={closeProductImage}
              />
            </View>
            <View style={{ flex: 1 }}>
              <Button
                label={productImageBusy ? "Processing…" : "Save Image"}
                disabled={
                  productImageBusy ||
                  !editingProductImage ||
                  (!pendingProductImage && !removeProductImage)
                }
                onPress={() => void saveProductImage()}
              />
            </View>
          </View>
        </View>
      </Modal>
      <Modal
        visible={showImport}
        onClose={() => setShowImport(false)}
        title="Upload Product Excel"
        scrollable
      >
        <View style={{ gap: theme.spacing.md }}>
          <Text color="textMuted">
            Choose a catalog, then upload .xlsx columns: Memgine Product ID,
            External Product ID, Product Code, Product Name, SKU, UPC,
            Description, Category External ID, Category Name, Base Price,
            Currency, Active.
          </Text>
          {catalogs.map((c) => (
            <Pressable
              key={c.productCatalogId}
              onPress={() => setCatalogId(c.productCatalogId)}
              style={{
                padding: theme.spacing.sm,
                borderWidth: 1,
                borderColor:
                  catalogId === c.productCatalogId
                    ? theme.colors.primary
                    : theme.colors.border,
                borderRadius: theme.radius.md,
              }}
            >
              <Text>{c.catalogName}</Text>
            </Pressable>
          ))}
          {Platform.OS === "web" ? (
            <input type="file" accept=".xlsx" onChange={selectFile as any} />
          ) : (
            <Text color="textMuted">
              Excel upload is available in Org Admin web.
            </Text>
          )}
          <Button
            label="Validate & Preview"
            disabled={!importRows.length}
            onPress={() => void previewImport()}
          />
          {preview.length ? (
            <View style={{ gap: theme.spacing.xs }}>
              <Text>
                {preview.length} rows:{" "}
                {preview.filter((r) => r.classification === "NEW").length} new,{" "}
                {preview.filter((r) => r.classification === "UPDATE").length}{" "}
                updates,{" "}
                {preview.filter((r) => r.classification === "UNCHANGED").length}{" "}
                unchanged, {importErrors} errors.
              </Text>
              {preview
                .filter((r) => r.classification === "ERROR")
                .map((r) => (
                  <Text key={r.rowNumber} color="danger">
                    Row {r.rowNumber}: {r.reason}
                  </Text>
                ))}
              <Button
                label="Commit Import"
                disabled={importErrors > 0}
                onPress={() => void commitImport()}
              />
            </View>
          ) : null}
        </View>
      </Modal>
      <Modal
        visible={mappingRemoval !== null}
        title="Remove product mapping?"
        onClose={() => {
          if (!removalInFlight.current) setMappingRemoval(null);
        }}
      >
        {mappingRemoval ? (
          <View style={{ gap: theme.spacing.md }}>
            <Text variant="bodyStrong">{mappingRemoval.productName}</Text>
            <Text color="textMuted">
              {stores.find((s) => s.id === mappingRemoval.storeId)?.name ||
                mappingRemoval.storeId}
              {" · "}
              {catalogs.find(
                (c) => c.productCatalogId === mappingRemoval.productCatalogId,
              )?.catalogName || mappingRemoval.externalCatalogId}
            </Text>
            <Text>
              Remove only this Store&apos;s POS product link from Memgine. The
              Memgine product, other Store mappings, benefit and offer
              associations, and historical transactions are retained.
            </Text>
            <Text color="warning">
              If this product is available in the POS catalog, it may appear as
              an unmapped product in a future synchronization and can be linked
              again.
            </Text>
            <Text color="warning">
              Pending payments, redemptions or active orders prevent removal.
              {mappingRemoval.previewId
                ? " Other uncommitted review choices must be reviewed again after a fresh preview."
                : ""}
            </Text>
            {mappingRemovalError ? (
              <Text color="danger">{mappingRemovalError}</Text>
            ) : null}
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                justifyContent: "flex-end",
                gap: theme.spacing.sm,
              }}
            >
              <Button
                label="Cancel"
                variant="outline"
                disabled={mappingRemovalBusy}
                onPress={() => setMappingRemoval(null)}
              />
              <Button
                label={mappingRemovalBusy ? "Removing…" : "Remove mapping"}
                disabled={mappingRemovalBusy}
                onPress={() => void confirmMappingRemoval()}
              />
            </View>
          </View>
        ) : null}
      </Modal>
    </ScrollView>
  );
}
