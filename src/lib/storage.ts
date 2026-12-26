import type {
  ChatSession,
  EmailDraft,
  GeneratedImageItem,
  MemoryItem,
  SandboxProject,
  SystemSettings,
} from "../types";

export const STORAGE_KEYS = {
  chats: "igora_chats_v1",
  memories: "igora_memories_v1",
  emails: "igora_emails_v1",
  projects: "igora_projects_v1",
  images: "igora_images_v1",
  settings: "igora_settings_v1",
} as const;

export const DEFAULT_SETTINGS: SystemSettings = {
  theme: "light",
  engineMode: "local",
  speedMode: "fast",
  thinkingMode: true,
  voiceModeAutoSpeak: false,
  ttsEngine: "browser",
  ttsVoice: "Kore",
  autoCleanImagesOnLimit: true,
  localLlm: {
    enabled: true,
    localTarget: "server",
    endpoint: "http://localhost:8080/v1",
    modelName: "Qwen3-1.7B-Q4_K_M.gguf",
    apiKey: "",
  },
};

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function createId(prefix = "id"): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function safeReadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function safeWriteJson<T>(key: string, value: T): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function loadAllData() {
  return {
    chats: safeReadJson<ChatSession[]>(STORAGE_KEYS.chats, []),
    memories: safeReadJson<MemoryItem[]>(STORAGE_KEYS.memories, []),
    emails: safeReadJson<EmailDraft[]>(STORAGE_KEYS.emails, []),
    projects: safeReadJson<SandboxProject[]>(STORAGE_KEYS.projects, []),
    images: safeReadJson<GeneratedImageItem[]>(STORAGE_KEYS.images, []),
    settings: {
      ...DEFAULT_SETTINGS,
      ...safeReadJson<Partial<SystemSettings>>(STORAGE_KEYS.settings, {}),
      localLlm: {
        ...DEFAULT_SETTINGS.localLlm,
        ...(safeReadJson<Partial<SystemSettings>>(STORAGE_KEYS.settings, {}).localLlm ?? {}),
      },
    },
  };
}

export function getStorageBreakdown(): {
  totalBytes: number;
  items: Array<{ label: string; key: string; bytes: number }>;
} {
  const entries = [
    { label: "Chat history & branches", key: STORAGE_KEYS.chats },
    { label: "Persistent memory", key: STORAGE_KEYS.memories },
    { label: "Email drafts", key: STORAGE_KEYS.emails },
    { label: "App builder projects", key: STORAGE_KEYS.projects },
    { label: "Generated images cache", key: STORAGE_KEYS.images },
    { label: "Workspace preferences", key: STORAGE_KEYS.settings },
  ];

  let totalBytes = 0;
  const items = entries.map((e) => {
    const raw = localStorage.getItem(e.key) ?? "";
    const bytes = new Blob([raw]).size;
    totalBytes += bytes;
    return { ...e, bytes };
  });

  return { totalBytes, items };
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, idx);
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

export function formatNumber(n: number): string {
  return new Intl.NumberFormat("en-US").format(n);
}

export function downloadTextFile(filename: string, content: string, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function exportEmailsToCsv(emails: EmailDraft[]): string {
  const escape = (v: string) => `"${(v || "").replace(/"/g, '""')}"`;
  const header = ["Date", "Mode", "Tone", "Length", "Subject", "Body", "Summary"].join(",");
  const rows = emails.map((e) =>
    [
      new Date(e.createdAt).toISOString(),
      e.mode,
      e.tone,
      e.length,
      e.subject,
      `${e.greeting}\n\n${e.body}\n\n${e.signOff}`,
      e.summary,
    ]
      .map(escape)
      .join(","),
  );
  return [header, ...rows].join("\n");
}

export function formatClientFetchError(err: unknown, fallback = "Request failed."): string {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (!msg) return fallback;
  if (/failed to fetch|networkerror|load failed|network request failed/i.test(msg)) {
    return "Could not connect to the IGORA AI server. Check your connection and try again.";
  }
  return msg;
}

