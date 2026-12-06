import { httpClient } from "./http-client";
import type { ApiResult } from "./result";
export type ProductUsageKind = "Benefits" | "Offers" | "Memberships" | "Orders" | "Redemptions" | "Transactions";
export type ProductUsageRecord = { id: string; label: string; detail?: string | null };
export type ProductDetailsRead = {
  usage: Record<ProductUsageKind, { count: number; items: ProductUsageRecord[] }>;
  historyCount: number;
  history: { id: string; kind: "CREATED" | "LINKED" | "RELINK" | "REMOVED"; storeId: string | null; catalogName?: string | null; at: string; oldName: string | null; newName: string }[];
  previousCount: number;
  previous: { id: string; name: string; sku?: string | null; catalog?: string | null; active: boolean }[];
};
export const productDetailsApi = {
  read: (organizationId: string, productId: string): Promise<ApiResult<ProductDetailsRead>> =>
    httpClient.get(`/api/v1/organizations/${encodeURIComponent(organizationId)}/commerce/products/${encodeURIComponent(productId)}/details`),
};
