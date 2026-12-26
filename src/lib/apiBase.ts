const API_BASE_STORAGE_KEY = "igora_ai_backend_url_v1";

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function isStaticPagesHost(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname.toLowerCase();
  return host.endsWith(".github.io") || host === "github.io";
}

export function getApiBaseUrl(): string {
  if (typeof window !== "undefined") {
    try {
      const stored = window.localStorage.getItem(API_BASE_STORAGE_KEY);
      if (stored) {
        const clean = normalizeBaseUrl(stored);
        if (clean) return clean;
      }
    } catch {
      // ignore storage read error
    }
  }
  const envUrl =
    typeof import.meta !== "undefined" && import.meta.env?.VITE_API_BASE_URL
      ? String(import.meta.env.VITE_API_BASE_URL)
      : "";
  return normalizeBaseUrl(envUrl);
}

export function setApiBaseUrl(url: string): string {
  const clean = normalizeBaseUrl(url);
  if (typeof window !== "undefined") {
    try {
      if (clean) {
        window.localStorage.setItem(API_BASE_STORAGE_KEY, clean);
      } else {
        window.localStorage.removeItem(API_BASE_STORAGE_KEY);
      }
    } catch {
      // ignore storage write error
    }
  }
  return clean;
}

export function apiUrl(path: string): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const base = getApiBaseUrl();
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

export function assetUrl(relativePath: string): string {
  const clean = relativePath.replace(/^\/+/, "");
  const base =
    typeof import.meta !== "undefined" && typeof import.meta.env?.BASE_URL === "string"
      ? import.meta.env.BASE_URL
      : "/";
  const normalizedBase = base.endsWith("/") ? base : `${base}/`;
  return `${normalizedBase}${clean}`;
}
