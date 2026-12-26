const API_BASE_STORAGE_KEY = "igora_ai_backend_url_v1";

export const STATIC_PAGES_405_HELP =
  "GitHub Pages is a static host (it returns HTTP 405 for POST API requests). Connect your running IGORA Dual-GGUF + Terminal backend URL in the banner above (GitHub Codespaces, Cloud Run, or your local Docker container at http://localhost:3000) — or open Local GGUF & System to set IGORA Backend Bridge or External Local GGUF URL.";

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

// Allow bookmarking or sharing https://<user>.github.io/<repo>/?backend=https://your-server
function readBackendFromQueryParam(): string {
  if (typeof window === "undefined") return "";
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get("backend") || params.get("api");
    if (!raw) return "";
    const clean = normalizeBaseUrl(raw);
    if (clean) {
      window.localStorage.setItem(API_BASE_STORAGE_KEY, clean);
      params.delete("backend");
      params.delete("api");
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
      window.history.replaceState({}, "", nextUrl);
    }
    return clean;
  } catch {
    return "";
  }
}

export function getApiBaseUrl(): string {
  const fromQuery = readBackendFromQueryParam();
  if (fromQuery) return fromQuery;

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

export function isPagesWithoutBackend(): boolean {
  return isStaticPagesHost() && !getApiBaseUrl();
}

export function inferGhcrDockerCommand(): string {
  if (typeof window !== "undefined") {
    const host = window.location.hostname.toLowerCase();
    if (host.endsWith(".github.io")) {
      const owner = host.slice(0, -".github.io".length);
      const repo = window.location.pathname.split("/").filter(Boolean)[0] || owner;
      if (owner && repo) {
        return `docker run -p 3000:3000 ghcr.io/${owner}/${repo.toLowerCase()}:latest`;
      }
    }
  }
  return "docker run -p 3000:3000 ghcr.io/<your-user>/<your-repo>:latest";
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
