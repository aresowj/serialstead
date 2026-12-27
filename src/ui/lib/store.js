/**
 * localStorage that never throws (Safari private mode, quotas, a jsdom test
 * without a storage global).
 *
 * It lives apart from `dom.js` on purpose: `i18n.js` needs the store while it
 * is initialising, and `dom.js` needs `t()` to format dates and counts. Keeping
 * the storage helper in its own leaf module lets both import it without an
 * import cycle (`dom.js` re-exports it, so existing callers are unchanged).
 */

export const store = {
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  },
};
