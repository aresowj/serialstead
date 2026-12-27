/**
 * StoreKit 2 bridge facade for the one-time `sync-unlock` non-consumable IAP.
 *
 * The native plugin is `StoreKitBridge` (Swift class `StoreKitBridgePlugin`)
 * exposed on `window.Capacitor.Plugins.StoreKitBridge`. Every function here is
 * defensive: when the bridge is missing (web build, older iOS, tests) or the
 * native call fails it returns a safe falsey value instead of throwing.
 */

export const SYNC_UNLOCK_PRODUCT_ID = "sync-unlock";

let bridgeOverride = null;

/** Test seam: inject a fake bridge, or pass null to restore global lookup. */
export function setStoreKitBridgeForTests(bridge = null) {
  bridgeOverride = bridge;
}

/** Return the native StoreKit bridge when present. */
export function getStoreKitBridge() {
  if (bridgeOverride) return bridgeOverride;
  return globalThis.Capacitor?.Plugins?.StoreKitBridge ?? null;
}

function hasMethod(bridge, method) {
  return Boolean(bridge && typeof bridge[method] === "function");
}

function coerceUnlocked(result) {
  if (typeof result === "boolean") return result;
  if (result && typeof result === "object") return result.unlocked === true;
  return false;
}

/** True when the native StoreKit 2 bridge is available on this device. */
export async function isStoreKitAvailable() {
  const bridge = getStoreKitBridge();
  if (!hasMethod(bridge, "isAvailable")) return false;
  try {
    const result = await bridge.isAvailable();
    if (typeof result === "boolean") return result;
    return result?.available === true;
  } catch {
    return false;
  }
}

/** Fetch the `sync-unlock` product metadata, or null when unavailable. */
export async function getSyncUnlockProduct() {
  const bridge = getStoreKitBridge();
  if (!hasMethod(bridge, "getProduct")) return null;
  try {
    const result = await bridge.getProduct({ productId: SYNC_UNLOCK_PRODUCT_ID });
    const raw = result?.product ?? (result && typeof result === "object" && result.id != null ? result : null);
    if (!raw || typeof raw !== "object") return null;
    return {
      id: String(raw.id ?? SYNC_UNLOCK_PRODUCT_ID),
      displayName: String(raw.displayName ?? ""),
      displayPrice: String(raw.displayPrice ?? ""),
      description: String(raw.description ?? ""),
    };
  } catch {
    return null;
  }
}

/** Purchase `sync-unlock`; resolves true only for a verified, finished purchase. */
export async function purchaseSyncUnlock() {
  const bridge = getStoreKitBridge();
  if (!hasMethod(bridge, "purchase")) return false;
  try {
    const result = await bridge.purchase({ productId: SYNC_UNLOCK_PRODUCT_ID });
    return coerceUnlocked(result);
  } catch {
    return false;
  }
}

/** Restore previous purchases via App Store sync; true when unlocked. */
export async function restoreSyncUnlock() {
  const bridge = getStoreKitBridge();
  if (!hasMethod(bridge, "restorePurchases")) return false;
  try {
    const result = await bridge.restorePurchases();
    return coerceUnlocked(result);
  } catch {
    return false;
  }
}

/** Check current StoreKit entitlements for `sync-unlock`. */
export async function isSyncUnlocked() {
  const bridge = getStoreKitBridge();
  if (!hasMethod(bridge, "isUnlocked")) return false;
  try {
    const result = await bridge.isUnlocked();
    return coerceUnlocked(result);
  } catch {
    return false;
  }
}
