/** Shared evidence classifier. Suggestions never authorize a database write. */
export const normalizeMatchValue = (v?: string | null) =>
  (v ?? "").normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
export const normalizeProductName = (v?: string | null) =>
  normalizeMatchValue(v).replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();

// Minor spelling differences are review-only; preserve size, flavour and quantity.
function similarName(a: string, b: string): boolean {
  if (!a || !b || a.length < 8 || b.length < 8 || Math.abs(a.length - b.length) > 2) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(row[j - 1] + 1, prev[j] + 1, prev[j - 1] + Number(a[i - 1] !== b[j - 1]));
    prev = row;
  }
  return prev[b.length] <= 2 && prev[b.length] / Math.max(a.length, b.length) <= 0.15;
}
export type SourceProductEvidence = {
  name: string; sku?: string | null; shortCode?: string | null; categories: string[]; hasVariant: boolean; active: boolean;
};
export type TargetProductEvidence = {
  names: string[]; skus: string[]; shortCodes?: string[]; categories: string[]; hasVariant: boolean;
  alreadyLinkedInSourceStore: boolean;
};
export function classifyProductMatch(source: SourceProductEvidence, target: TargetProductEvidence) {
  const name = normalizeProductName(source.name);
  const names = target.names.map(normalizeProductName).filter(Boolean);
  const sku = normalizeMatchValue(source.sku);
  const skus = target.skus.map(normalizeMatchValue).filter(Boolean);
  const sourceCats = source.categories.map(normalizeMatchValue).filter(Boolean);
  const targetCats = target.categories.map(normalizeMatchValue).filter(Boolean);
  const exactName = Boolean(name) && names.includes(name);
  const sameSku = Boolean(sku) && skus.includes(sku);
  const shortCode = normalizeMatchValue(source.shortCode);
  const shortCodes = (target.shortCodes ?? []).map(normalizeMatchValue).filter(Boolean);
  const sameShortCode = Boolean(shortCode) && shortCodes.includes(shortCode);
  const closeName = names.some(n => similarName(name, n));
  const relevant = exactName || sameSku || sameShortCode || closeName;
  const categoryMatch = sourceCats.length > 0 && targetCats.some(c => sourceCats.includes(c));
  const categoryConflict = sourceCats.length > 0 && targetCats.length > 0 && !categoryMatch;
  const skuConflict = Boolean(sku) && skus.length > 0 && !sameSku;
  const variantNeedsReview = (source.hasVariant || target.hasVariant) && !sameSku;
  const nameConflict = names.some(n => n !== name);
  const storeCollision = target.alreadyLinkedInSourceStore;
  const reliable = relevant && exactName && !nameConflict && !categoryConflict && !skuConflict && !variantNeedsReview && !storeCollision && (sameSku || categoryMatch) && source.active;
  return { relevant, reliable, exactName, sameSku, sameShortCode, categoryMatch, categoryConflict, skuConflict, variantNeedsReview, nameConflict, storeCollision };
}
