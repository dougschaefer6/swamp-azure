/**
 * Small normalizers for comparing a live ARM resource with the desired state
 * a create method declares (see `readBeforeWrite` in _helpers.ts).
 */

/** Lower-case a region and drop spaces, so "East US 2" matches "eastus2". */
export function normLocation(loc: unknown): string | undefined {
  return typeof loc === "string"
    ? loc.toLowerCase().replace(/\s+/g, "")
    : undefined;
}

/** The last segment of an ARM id, lower-cased (a bare name passes through). */
export function lastSegment(idOrName: unknown): string | undefined {
  if (typeof idOrName !== "string" || idOrName === "") return undefined;
  const parts = idOrName.split("/").filter(Boolean);
  return parts[parts.length - 1]?.toLowerCase();
}

/** The `name` of a nested `{ name }` object such as an ARM `sku`. */
export function skuName(sku: unknown): string | undefined {
  return sku && typeof sku === "object"
    ? (sku as { name?: string }).name
    : undefined;
}
