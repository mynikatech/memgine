import { httpClient } from "./http-client";
import type { ApiResult } from "./result";

export type CommerceManualRelinkPreview = {
  mappingId: string;
  organizationId: string;
  storeId: string;
  integrationConfigurationId: string;
  externalCatalogId: string;
  externalProductId: string;
  externalVariantId?: string | null;
  externalSku?: string | null;
  expectedMappingVersionNo: number;
  currentProductId: string;
  currentProductName: string;
  targetProductId: string;
  targetProductName: string;
  targetProductVersionNo: number;
  alreadyLinked: boolean;
  pendingCatalogPreviewCount: number;
  warning: string;
};
export type CommerceManualRelinkResult = {
  changed: boolean;
  mappingId: string;
  previousProductId?: string;
  productId: string;
  versionNo: number;
  auditId?: string;
};
export type CommerceManualRelinkCandidate = {
  productId: string;
  organizationId: string;
  productName: string;
  productCode: string;
  sku?: string | null;
  catalogId: string;
  catalogName: string;
  categoryId?: string | null;
  categoryName?: string | null;
  basePriceMinor?: number | null;
  currencyCode?: string | null;
  versionNo: number;
};
export type BulkRelinkScope = {
  organizationId: string;
  storeId: string;
  integrationConfigurationId: string;
  externalCatalogId: string;
  targetCatalogId: string;
};
export type BulkRelinkEntry = { mappingId: string; targetProductId: string };
export type BulkRelinkPreviewRow = CommerceManualRelinkPreview & {
  benefitCount: number;
  offerCount: number;
};
export type BulkRelinkPreview = { rows: BulkRelinkPreviewRow[]; count: number };
export type BulkRelinkConfirm = BulkRelinkScope & {
  entries: (BulkRelinkEntry & {
    expectedMappingVersionNo: number;
    expectedTargetProductVersionNo: number;
    benefitCount: number;
    offerCount: number;
  })[];
  reason: string;
  idempotencyKey: string;
  approved: boolean;
};
export type BulkRelinkResult = {
  batchId: string;
  changedCount: number;
  rows: CommerceManualRelinkResult[];
};
export const commerceManualRelinkApi = {
  bulkPreview: ({
    organizationId,
    ...payload
  }: BulkRelinkScope & { entries: BulkRelinkEntry[] }): Promise<
    ApiResult<BulkRelinkPreview>
  > =>
    httpClient.post(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/commerce/product-mappings/bulk-relink/preview`,
      payload,
    ),
  bulkConfirm: ({
    organizationId,
    ...payload
  }: BulkRelinkConfirm): Promise<ApiResult<BulkRelinkResult>> =>
    httpClient.post(
      `/api/v1/organizations/${encodeURIComponent(organizationId)}/commerce/product-mappings/bulk-relink/confirm`,
      payload,
    ),

  candidates: (
    org: string,
    mappingId: string,
    search: string,
  ): Promise<ApiResult<CommerceManualRelinkCandidate[]>> =>
    httpClient.get(
      `/api/v1/organizations/${encodeURIComponent(org)}/commerce/product-mappings/${encodeURIComponent(mappingId)}/relink-candidates?search=${encodeURIComponent(search)}`,
    ),
  preview: (
    org: string,
    mappingId: string,
    targetProductId: string,
  ): Promise<ApiResult<CommerceManualRelinkPreview>> =>
    httpClient.post(
      `/api/v1/organizations/${encodeURIComponent(org)}/commerce/product-mappings/${encodeURIComponent(mappingId)}/relink-preview`,
      { targetProductId },
    ),
  confirm: (
    org: string,
    mappingId: string,
    payload: {
      targetProductId: string;
      expectedMappingVersionNo: number;
      expectedTargetProductVersionNo: number;
      reason: string;
    },
  ): Promise<ApiResult<CommerceManualRelinkResult>> =>
    httpClient.post(
      `/api/v1/organizations/${encodeURIComponent(org)}/commerce/product-mappings/${encodeURIComponent(mappingId)}/relink-confirm`,
      payload,
    ),
};

/** Explicit create decisions are required by migration 333. */
export const reviewedCatalogApply = (
  org: string,
  previewId: string,
  payload: {
    approved: boolean;
    idempotencyKey: string;
    rowIds: string[];
    createRowIds: string[];
  },
): Promise<
  ApiResult<{
    previewId: string;
    status: string;
    createdCount: number;
    appliedCount: number;
    mappedCount: number;
  }>
> =>
  httpClient.post(
    `/api/v1/organizations/${encodeURIComponent(org)}/commerce/catalog-sync/${encodeURIComponent(previewId)}/partial-apply`,
    payload,
  );
