import { httpClient } from "./http-client";
import type { ApiResult } from "./result";
export type BasicCatalogLifecycleAction = "UNLINK" | "ACTIVATE" | "DEACTIVATE";
export type ProviderCatalogLifecycleAction = "LINK" | "REPLACE" | "RESTORE";
export type CatalogLifecycleAction = BasicCatalogLifecycleAction | ProviderCatalogLifecycleAction;
export type CatalogLifecycleMapping = {
  id: string; version: number; productId?: string | null; storeId?: string | null;
  externalCatalogId?: string | null; active: boolean; retiredBy?: string | null;
  removed: boolean; operational: boolean;
  snapshots: { id: string; version: number; priceMinor: number; currency: string; active: boolean; retiredBy?: string | null }[];
};
export type CatalogLifecyclePreview = {
  organizationId: string; catalogId: string; active: boolean; catalogVersion: number;
  storeId: string | null; selectedCatalogId: string | null; stores: string[];
  pending: Record<string, number>; mappings: CatalogLifecycleMapping[]; reviewToken: string;
};
export type CatalogLifecycleResult = {
  actionId: string; action: CatalogLifecycleAction; retiredMappings: string[];
  approvedMappings: string[]; expiredPreviews: number;
  syncResult?: { previewId: string; createdCount: number; mappedCount: number; appliedCount: number };
};
export type CatalogLifecycleHistory = {
  actionId: string; catalogId: string; previousCatalogId?: string | null; storeId?: string | null;
  action: CatalogLifecycleAction; actorId: string; recordedAt: string; outcome: CatalogLifecycleResult;
};
export type CatalogLifecycleDiscovery = {
  integrationId: string; storeId: string; externalCatalogId: string; catalogName: string; activeProductCount: number;
};
export type CatalogLifecyclePosProduct = {
  externalProductId: string; externalVariantId?: string | null; externalSku?: string | null; shortCode?: string | null;
  productName: string; description?: string | null; currencyCode: string; unitPriceMinor: number;
  sourceUpdatedAt?: string | null; externalCategories: { externalCategoryId: string; categoryName?: string | null; parentExternalCategoryId?: string | null }[];
};
export type CatalogLifecycleDestination = {
  mappingId: string; mappingVersion: number; productId: string | null; productVersion: number | null;
  productName: string | null; productActive: boolean; externalProductId: string; externalVariantId?: string | null;
  active: boolean; retiredBy?: string | null;
  snapshots: { snapshotId: string; snapshotVersion: number; priceMinor: number; currency: string; active: boolean; retiredBy?: string | null }[];
};
export type CatalogLifecycleProviderReview = {
  action: ProviderCatalogLifecycleAction; integrationId: string; storeId: string; catalogId: string; providerToken: string;
  products: CatalogLifecyclePosProduct[];
  databaseReview: { impact: CatalogLifecyclePreview; integrationId: string; externalCatalogId: string; catalogName: string;
    catalogReviewToken: string; destinationMappings: CatalogLifecycleDestination[];
    affectedProducts: { productId: string; productName: string; productVersion: number; benefitCount: number; offerCount: number }[];
  };
};
export type CatalogLifecycleProductSelection = {
  externalProductId: string; externalVariantId?: string | null; decision: "CREATE" | "LINK" | "KEEP";
  productId?: string | null; productVersion?: number | null;
};
const base = (org: string) => `/api/v1/organizations/${encodeURIComponent(org)}/commerce/catalog-lifecycle`;
const providerBase = (org: string, integration: string) => `/api/v1/organizations/${encodeURIComponent(org)}/integrations/${encodeURIComponent(integration)}/poynt/catalog-lifecycle`;
export const catalogLifecycleApi = {
  preview: (org: string, catalogId: string, storeId?: string | null): Promise<ApiResult<CatalogLifecyclePreview>> =>
    httpClient.get(`${base(org)}/${encodeURIComponent(catalogId)}/preview${storeId ? `?storeId=${encodeURIComponent(storeId)}` : ""}`),
  apply: (org: string, catalogId: string, body: { action: BasicCatalogLifecycleAction; storeId: string | null; reviewToken: string; approved: true }): Promise<ApiResult<CatalogLifecycleResult>> =>
    httpClient.post(`${base(org)}/${encodeURIComponent(catalogId)}/apply`, body),
  history: (org: string, catalogId: string, cursor?: { recordedAt: string; actionId: string }): Promise<ApiResult<CatalogLifecycleHistory[]>> =>
    httpClient.get(`${base(org)}/history?catalogId=${encodeURIComponent(catalogId)}${cursor ? `&before=${encodeURIComponent(cursor.recordedAt)}&beforeId=${encodeURIComponent(cursor.actionId)}` : ""}`),
  discover: (org: string, integration: string, store: string): Promise<ApiResult<CatalogLifecycleDiscovery>> =>
    httpClient.get(`${providerBase(org,integration)}/discover?storeId=${encodeURIComponent(store)}`),
  reviewProducts: (org: string, integration: string, catalogId: string, store: string, action: ProviderCatalogLifecycleAction): Promise<ApiResult<CatalogLifecycleProviderReview>> =>
    httpClient.get(`${providerBase(org,integration)}/${encodeURIComponent(catalogId)}/review?storeId=${encodeURIComponent(store)}&action=${action}`),
  applyProducts: (org: string, integration: string, catalogId: string, body: { storeId: string; action: ProviderCatalogLifecycleAction; catalogReviewToken: string; providerToken: string; approved: true; selections: CatalogLifecycleProductSelection[] }): Promise<ApiResult<CatalogLifecycleResult>> =>
    httpClient.post(`${providerBase(org,integration)}/${encodeURIComponent(catalogId)}/apply`,body),
};
