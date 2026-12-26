import "dotenv/config";
import express from "express";
import type { Request, Response } from "express";
import path from "path";
import fs from "fs";
import dns from "dns/promises";
import net from "net";
import { GoogleGenAI } from "@google/genai";
import {
  CURATED_MODELS,
  autoLoadFirstDownloadedModel,
  callLocalCompletion,
  cancelModelDownload,
  deleteDownloadedModel,
  ensureVisionModelForMedia,
  getGgufRuntimeStatus,
  getLoadedModelName,
  isLocalServerRunning,
  listHuggingFaceRepoGgufFiles,
  loadGgufModel,
  searchHuggingFaceGguf,
  startModelDownload,
  streamLocalCompletion,
  stripThinkingTags,
  unloadGgufModel,
} from "./server/ggufRuntime";
import type { LocalChatMessage, LocalContentPart } from "./server/ggufRuntime";
import { formatWebResultsForPrompt, searchWebFree } from "./server/webSearch";
import { extractMp4Keyframes } from "./server/mediaProcessor";
import {
  detectInstalledRuntimes,
  executeSandboxCommand,
  listSandboxFiles,
  writeSandboxFile,
} from "./server/commandRunner";
import {
  buildPersistentLibraryPromptBlock,
  deleteLibraryEntry,
  listLibraryEntries,
  upsertLibraryEntry,
} from "./server/libraryStore";
import {
  createAgentToolStreamFilter,
  extractCleanHtmlDocument,
  extractExplicitRememberRequest,
  isConversationalBuilderMessage,
} from "./server/agentTools";

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === "production";

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: { "User-Agent": "aistudio-build" },
  },
});

const audioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: { "User-Agent": "aistudio-build" },
  },
});

const ALLOWED_VOICES = new Set(["Kore", "Puck", "Charon", "Fenrir", "Zephyr"]);
const ALLOWED_ASPECT_RATIOS = new Set(["1:1", "16:9", "4:3", "3:4", "9:16"]);
const ALLOWED_ATTACHMENT_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "application/pdf",
  "audio/mp3",
  "audio/mpeg",
  "audio/wav",
  "audio/webm",
  "text/plain",
  "text/csv",
  "text/markdown",
  "application/json",
]);

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function formatApiError(err: unknown): { status: number; message: string; code: string } {
  const raw = err as { status?: number; message?: string; code?: string };
  const msg = typeof raw?.message === "string" ? raw.message : "Request failed.";
  const statusCandidate = typeof raw?.status === "number" ? raw.status : 500;

  if (!process.env.GEMINI_API_KEY) {
    return {
      status: 503,
      code: "MISSING_API_KEY",
      message:
        "No Cloud API key is configured. Use Local GGUF mode to download and run Hugging Face models directly with zero API key.",
    };
  }
  if (/API_KEY_INVALID|PERMISSION_DENIED/i.test(msg) || statusCandidate === 403) {
    return {
      status: 403,
      code: "API_KEY_ISSUE",
      message:
        "Cloud API key was rejected or lacks permission. Switch to Local GGUF mode or check Settings > Secrets.",
    };
  }
  if (/RESOURCE_EXHAUSTED|quota|429/i.test(msg) || statusCandidate === 429) {
    return {
      status: 429,
      code: "QUOTA_EXCEEDED",
      message:
        "Cloud quota limit reached or model requires billing. Use Local GGUF mode or update Settings > Secrets.",
    };
  }
  if (/NOT_FOUND|404/i.test(msg) || statusCandidate === 404) {
    return {
      status: 404,
      code: "MODEL_NOT_FOUND",
      message: "The requested model endpoint is unavailable right now.",
    };
  }
  return {
    status: statusCandidate >= 400 && statusCandidate < 600 ? statusCandidate : 500,
    code: "UPSTREAM_ERROR",
    message: msg.slice(0, 300),
  };
}

function isPrivateIpAddress(ip: string): boolean {
  const cleanIp = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  const version = net.isIP(cleanIp);
  if (version === 4) {
    const parts = cleanIp.split(".").map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    const lower = cleanIp.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (lower.startsWith("fe80")) return true;
    if (lower.startsWith("ff")) return true;
    return false;
  }
  return true;
}

async function validatePublicUrl(rawUrl: string): Promise<URL> {
  if (typeof rawUrl !== "string" || rawUrl.length > 2048) {
    throw new Error("Please enter a valid URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid URL format. Include https:// or http://.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "metadata.google.internal"
  ) {
    throw new Error("Private and local network URLs cannot be fetched.");
  }
  if (net.isIP(hostname) && isPrivateIpAddress(hostname)) {
    throw new Error("Private IP addresses cannot be fetched.");
  }
  const records = await dns.lookup(hostname, { all: true });
  if (!records.length || records.some((r) => isPrivateIpAddress(r.address))) {
    throw new Error("Target host resolves to a restricted network address.");
  }
  return parsed;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)));
}

function parseHtmlDocument(html: string, baseUrl: URL) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim()) : baseUrl.hostname;

  const descMatch =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([\s\S]*?)["']/i) ||
    html.match(/<meta[^>]+content=["']([\s\S]*?)["'][^>]+name=["']description["']/i);
  const description = descMatch ? decodeHtmlEntities(descMatch[1].replace(/\s+/g, " ").trim()) : "";

  const headings: string[] = [];
  const headingRegex = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi;
  let hm: RegExpExecArray | null;
  while ((hm = headingRegex.exec(html)) !== null && headings.length < 25) {
    const clean = decodeHtmlEntities(hm[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    if (clean.length > 2 && clean.length < 180) {
      headings.push(clean);
    }
  }

  const links: Array<{ text: string; url: string }> = [];
  const seenUrls = new Set<string>();
  const linkRegex = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = linkRegex.exec(html)) !== null && links.length < 30) {
    const href = lm[1].trim();
    if (!href || href.startsWith("#") || href.startsWith("javascript:") || href.startsWith("mailto:")) continue;
    try {
      const abs = new URL(href, baseUrl);
      if (abs.protocol !== "https:" && abs.protocol !== "http:") continue;
      if (seenUrls.has(abs.href)) continue;
      seenUrls.add(abs.href);
      const text = decodeHtmlEntities(lm[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()).slice(0, 120);
      links.push({ text: text || abs.hostname, url: abs.href });
    } catch {
      // ignore malformed href
    }
  }

  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<\/?(p|div|br|li|tr|h[1-6]|section|article|blockquote)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const lines = decodeHtmlEntities(stripped)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0);

  const text = lines.join("\n").slice(0, 20000);
  const wordCount = text ? text.split(/\s+/).filter(Boolean).length : 0;

  return { title, description, headings, links, text, wordCount };
}

function buildSystemInstruction(memories: unknown, extra?: string): string {
  const memList = Array.isArray(memories)
    ? memories
        .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        .slice(0, 40)
        .map((m, idx) => `${idx + 1}. ${m.trim()}`)
    : [];

  const parts = [
    "You are IGORA AI, an intelligent, practical, multilingual AI assistant created by Mashariq Allagosh Systems.",
    "Always detect and reply fluently in the exact language the user writes in (English, Arabic, Urdu, Hindi, Spanish, French, German, Chinese, Japanese, or any other language) unless explicitly asked to translate.",
    "Respond clearly, accurately, and directly in well-structured Markdown. Use clean code blocks with language identifiers when providing code.",
    "Be helpful across professional emails, software engineering, web research, Google Workspace documents/sheets/emails, terminal debugging, and image/video interpretation.",
  ];

  if (memList.length > 0) {
    parts.push(
      `Persistent User Memory (always respect and apply these facts when relevant):\n${memList.join("\n")}`,
    );
  }
  if (extra) {
    parts.push(extra);
  }
  return parts.join("\n\n");
}

function extractUrlCitations(interaction: any): Array<{ url: string; title?: string }> {
  const seen = new Set<string>();
  const sources: Array<{ url: string; title?: string }> = [];
  for (const step of interaction?.steps ?? []) {
    if (step?.type === "model_output") {
      for (const block of step?.content ?? []) {
        if (block?.type === "text") {
          for (const ann of block?.annotations ?? []) {
            if (ann?.type === "url_citation" && typeof ann.url === "string" && !seen.has(ann.url)) {
              if (/^https?:\/\//i.test(ann.url)) {
                seen.add(ann.url);
                sources.push({
                  url: ann.url,
                  title: typeof ann.title === "string" ? ann.title : undefined,
                });
              }
            }
          }
        }
      }
    }
  }
  return sources;
}

function extractJsonObject(raw: string): Record<string, any> | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function collectYouTubeRenderers(node: unknown, out: any[]) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectYouTubeRenderers(item, out);
    return;
  }
  const obj = node as Record<string, any>;
  if (obj.videoRenderer && typeof obj.videoRenderer === "object") {
    out.push(obj.videoRenderer);
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === "object") collectYouTubeRenderers(val, out);
  }
}

async function searchYouTubeDirect(query: string) {
  const res = await fetch(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
    {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) {
    throw new Error(`YouTube returned HTTP ${res.status}.`);
  }
  const html = await res.text();
  const match = html.match(/var ytInitialData = (\{[\s\S]*?\});<\/script>/);
  if (!match) {
    throw new Error("Could not parse YouTube search results.");
  }
  const data = JSON.parse(match[1]);
  const renderers: any[] = [];
  collectYouTubeRenderers(data, renderers);

  const seen = new Set<string>();
  const videos: Array<{
    title: string;
    url: string;
    channel?: string;
    duration?: string;
    views?: string;
    isYouTube: boolean;
  }> = [];

  for (const v of renderers) {
    const id = typeof v.videoId === "string" ? v.videoId : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title =
      v.title?.runs?.map((r: any) => r.text).join("") ||
      v.title?.simpleText ||
      `YouTube Video ${id}`;
    const channel =
      v.ownerText?.runs?.map((r: any) => r.text).join("") ||
      v.longBylineText?.runs?.map((r: any) => r.text).join("") ||
      "";
    const duration = v.lengthText?.simpleText || "";
    const views = v.shortViewCountText?.simpleText || v.viewCountText?.simpleText || "";
    videos.push({
      title,
      url: `https://www.youtube.com/watch?v=${id}`,
      channel,
      duration,
      views,
      isYouTube: true,
    });
    if (videos.length >= 12) break;
  }

  return videos;
}

const app = express();
app.use(express.json({ limit: "50mb" }));

// Origin-validated CORS so a GitHub Pages frontend (https://<user>.github.io) can connect
// cleanly to this Dual-GGUF + Sandboxed Terminal backend without wildcard CORS on auth routes.
const EXTRA_ALLOWED_ORIGINS = new Set(
  [
    ...(process.env.ALLOWED_ORIGINS || "").split(","),
    process.env.APP_URL || "",
  ]
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean),
);

function isAllowedCorsOrigin(origin: string): boolean {
  const clean = origin.trim().replace(/\/+$/, "");
  if (!clean) return false;
  if (EXTRA_ALLOWED_ORIGINS.has(clean)) return true;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol === "https:" && /^[a-z0-9-]+\.github\.io$/i.test(parsed.hostname)) {
      return true;
    }
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return true;
    }
    if (parsed.protocol === "https:" && parsed.hostname.endsWith(".app.github.dev")) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

app.use((req, res, next) => {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
  if (origin && isAllowedCorsOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,x-google-user-email");
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
  }
  next();
});

// Health check
app.get("/api/health", async (_req: Request, res: Response) => {
  const local = await getGgufRuntimeStatus();
  res.json({
    ok: true,
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    localServerStatus: local.serverStatus,
    loadedModelFile: local.loadedModelFile,
    visionModelFile: local.visionModelFile,
    visionServerStatus: local.visionServerStatus,
    dualLoaded: local.dualLoaded,
    visionReady: local.visionReady,
    thinkingReady: local.thinkingReady,
  });
});

// ==================== PERSISTENT LIBRARY & DATA STORE ====================

app.get("/api/library", async (_req: Request, res: Response) => {
  try {
    const [entries, files] = await Promise.all([
      listLibraryEntries(),
      listSandboxFiles().catch(() => []),
    ]);
    res.json({ entries, files });
  } catch (err) {
    res.status(500).json({ error: (err as Error)?.message || "Could not load library." });
  }
});

app.post("/api/library", async (req: Request, res: Response) => {
  try {
    const { title, category, content } = req.body ?? {};
    if (typeof content !== "string" || !content.trim()) {
      res.status(400).json({ error: "Enter content to save to the library." });
      return;
    }
    const validCategories = new Set(["Library", "Data", "Fact", "Snippet"]);
    const entry = await upsertLibraryEntry({
      title: typeof title === "string" ? title : undefined,
      category: validCategories.has(category) ? category : "Data",
      content,
    });
    res.json({ entry });
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Could not save library entry." });
  }
});

app.delete("/api/library/:id", async (req: Request, res: Response) => {
  try {
    await deleteLibraryEntry(String(req.params.id || ""));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Could not delete library entry." });
  }
});

// ==================== SANDBOXED COMMAND RUNNER ====================

function extractGoogleHeaderAuth(req: Request): {
  googleAccessToken?: string;
  googleUserEmail?: string;
} {
  const authHeader = req.headers.authorization;
  const googleAccessToken =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : undefined;
  const emailHeader = req.headers["x-google-user-email"];
  const googleUserEmail =
    typeof emailHeader === "string" && emailHeader.trim()
      ? emailHeader.trim().slice(0, 160)
      : undefined;
  return { googleAccessToken, googleUserEmail };
}

app.get("/api/tools/runtimes", (_req: Request, res: Response) => {
  res.json({ runtimes: detectInstalledRuntimes() });
});

app.get("/api/tools/files", async (_req: Request, res: Response) => {
  try {
    const files = await listSandboxFiles();
    res.json({ files });
  } catch (err) {
    res.status(500).json({ error: (err as Error)?.message || "Could not list sandbox files." });
  }
});

app.post("/api/tools/write", async (req: Request, res: Response) => {
  try {
    const { fileName, content } = req.body ?? {};
    if (typeof fileName !== "string" || typeof content !== "string") {
      res.status(400).json({ error: "fileName and content are required." });
      return;
    }
    const saved = await writeSandboxFile(fileName, content);
    res.json({ ok: true, fileName: saved });
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Could not write sandbox file." });
  }
});

app.post("/api/tools/run", async (req: Request, res: Response) => {
  const { command, subDir } = req.body ?? {};
  if (typeof command !== "string" || !command.trim()) {
    res.status(400).json({ error: "Enter a command to execute." });
    return;
  }
  const googleAuth = extractGoogleHeaderAuth(req);
  const result = await executeSandboxCommand(
    command,
    typeof subDir === "string" ? subDir : undefined,
    googleAuth,
  );
  res.status(result.ok ? 200 : 400).json(result);
});

// Free public web search endpoint (no API key required)
app.post("/api/web/search", async (req: Request, res: Response) => {
  const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
  if (!query) {
    res.status(400).json({ error: "Enter a search query." });
    return;
  }
  const results = await searchWebFree(query, 6);
  res.json({ query, results });
});

// ==================== LOCAL GGUF RUNTIME ROUTES (NO API KEY) ====================

app.get("/api/local/status", async (_req: Request, res: Response) => {
  try {
    const status = await getGgufRuntimeStatus();
    res.json({ ...status, curated: CURATED_MODELS });
  } catch (err) {
    res.status(500).json({ error: (err as Error)?.message || "Failed to read local GGUF status." });
  }
});

app.get("/api/local/hf/search", async (req: Request, res: Response) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q : "";
    const results = await searchHuggingFaceGguf(q);
    res.json({ results });
  } catch (err) {
    res.status(502).json({ error: (err as Error)?.message || "Hugging Face search failed." });
  }
});

app.get("/api/local/hf/files", async (req: Request, res: Response) => {
  try {
    const repo = typeof req.query.repo === "string" ? req.query.repo : "";
    const result = await listHuggingFaceRepoGgufFiles(repo);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Could not list repo GGUF files." });
  }
});

app.post("/api/local/download", (req: Request, res: Response) => {
  try {
    const { url, fileName, autoLoad } = req.body ?? {};
    if (typeof url !== "string" || !url.trim()) {
      res.status(400).json({ error: "Enter a Hugging Face, GitHub, or GitLab GGUF URL." });
      return;
    }
    const state = startModelDownload({
      url,
      fileName: typeof fileName === "string" ? fileName : undefined,
      autoLoad: autoLoad !== false,
    });
    res.json({ download: state });
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Could not start download." });
  }
});

app.post("/api/local/download/cancel", (_req: Request, res: Response) => {
  const state = cancelModelDownload();
  res.json({ download: state });
});

app.post("/api/local/load", async (req: Request, res: Response) => {
  try {
    const { fileName } = req.body ?? {};
    if (typeof fileName !== "string" || !fileName.trim()) {
      res.status(400).json({ error: "Select a downloaded GGUF file to load." });
      return;
    }
    const loaded = await loadGgufModel(fileName);
    res.json(loaded);
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Failed to load GGUF model." });
  }
});

app.post("/api/local/unload", async (req: Request, res: Response) => {
  const rawSlot = req.body?.slot;
  const slot = rawSlot === "vision" || rawSlot === "all" ? rawSlot : "primary";
  await unloadGgufModel(slot);
  res.json({ ok: true, slot });
});

app.delete("/api/local/models/:fileName", async (req: Request, res: Response) => {
  try {
    await deleteDownloadedModel(String(req.params.fileName || ""));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Could not delete model file." });
  }
});

app.post("/api/local/chat/stream", async (req: Request, res: Response) => {
  const { messages, attachments, memories, thinkingMode, useWebSearch, workspaceContext } = req.body ?? {};

  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: "Conversation messages are required." });
    return;
  }

  const googleAuth = extractGoogleHeaderAuth(req);

  // Detect visual media (JPG/PNG/WebP images or MP4/WebM/MOV videos)
  const rawAttachments = Array.isArray(attachments) ? attachments.slice(0, 4) : [];
  const hasVisualMedia = rawAttachments.some((att: any) => {
    const mime = typeof att?.mimeType === "string" ? att.mimeType.toLowerCase() : "";
    const name = typeof att?.name === "string" ? att.name.toLowerCase() : "";
    return (
      mime.startsWith("image/") ||
      mime.startsWith("video/") ||
      /\.(jpe?g|png|webp|gif|mp4|webm|mov)$/i.test(name)
    );
  });

  if (!isLocalServerRunning() && !hasVisualMedia) {
    res.status(409).json({
      code: "NO_LOCAL_MODEL_LOADED",
      error:
        "No local GGUF model is loaded yet. Load Qwen3 1.7B or download a Hugging Face model below.",
    });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const sendEvent = (payload: Record<string, unknown>) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) {
      controller.abort();
    }
  });

  try {
    let activeModelLabel = getLoadedModelName() || "Local GGUF";

    // Route JPG images & MP4 videos straight to the warm Vision GGUF slot (SmolVLM2 + mmproj)
    const imageParts: LocalContentPart[] = [];
    const textAttachmentParts: string[] = [];

    if (hasVisualMedia) {
      sendEvent({ type: "status", message: "Routing media to local Vision & Video GGUF..." });
      const vision = await ensureVisionModelForMedia();
      activeModelLabel = `${vision.modelFile} (Vision)`;
    }

    for (const att of rawAttachments) {
      const mime = typeof att?.mimeType === "string" ? att.mimeType.toLowerCase() : "";
      const data = typeof att?.data === "string" ? att.data : "";
      const name = typeof att?.name === "string" ? att.name.slice(0, 120) : "file";
      if (!data) continue;

      if (mime.startsWith("image/") || /\.(jpe?g|png|webp|gif)$/i.test(name)) {
        const safeMime = mime.startsWith("image/") ? mime : "image/jpeg";
        imageParts.push({
          type: "image_url",
          image_url: { url: `data:${safeMime};base64,${data}` },
        });
        textAttachmentParts.push(`[Attached image: ${name}]`);
      } else if (mime.startsWith("video/") || /\.(mp4|webm|mov)$/i.test(name)) {
        sendEvent({ type: "status", message: `Extracting video keyframes from ${name}...` });
        const extracted = await extractMp4Keyframes(data, name, 4);
        textAttachmentParts.push(`[${extracted.summary}]`);
        for (const frameB64 of extracted.framesBase64Jpeg) {
          imageParts.push({
            type: "image_url",
            image_url: { url: `data:image/jpeg;base64,${frameB64}` },
          });
        }
      } else if (mime.startsWith("text/") || mime === "application/json") {
        const decoded = Buffer.from(data, "base64").toString("utf8").slice(0, 20000);
        textAttachmentParts.push(`Attached file "${name}":\n\`\`\`\n${decoded}\n\`\`\``);
      } else {
        textAttachmentParts.push(`[Attached file: ${name} (${mime || "binary"})]`);
      }
    }

    // Live zero-API-key Web Search for Local GGUF
    let sources: Array<{ url: string; title?: string }> = [];
    let webContextBlock = "";
    const latestUserText =
      typeof messages[messages.length - 1]?.text === "string"
        ? messages[messages.length - 1].text.trim()
        : "";

    if (useWebSearch && latestUserText) {
      sendEvent({ type: "status", message: "Searching the live web..." });
      const results = await searchWebFree(latestUserText, 5);
      if (results.length > 0) {
        webContextBlock = formatWebResultsForPrompt(latestUserText, results);
        sources = results.map((r) => ({ url: r.url, title: r.title }));
      }
    }

    // Auto-persist explicit "remember / save to library" user directives immediately
    const savedMemorySet = new Set<string>();
    const explicitRemember = extractExplicitRememberRequest(latestUserText);
    if (explicitRemember) {
      try {
        const saved = await upsertLibraryEntry({
          title: explicitRemember.slice(0, 48),
          category: "Library",
          content: explicitRemember,
        });
        savedMemorySet.add(saved.content);
        sendEvent({ type: "memory_saved", entry: saved });
      } catch {
        // ignore save error
      }
    }

    // Persistent Server Library + Sandbox Files + Optional Google Workspace Context
    const libraryBlock = await buildPersistentLibraryPromptBlock();
    const wsBlock =
      typeof workspaceContext === "string" && workspaceContext.trim()
        ? `Connected Google Workspace Context:\n${workspaceContext.trim().slice(0, 16000)}`
        : "";

    const googleShellNote = googleAuth.googleAccessToken
      ? `Google Workspace is CONNECTED (${googleAuth.googleUserEmail || "authenticated"}). You can run read-only Google shell commands like <run_terminal>gws drive ls</run_terminal>, <run_terminal>gws gmail ls</run_terminal>, <run_terminal>gws docs read DOC_ID</run_terminal>, <run_terminal>gws sheets info SHEET_ID</run_terminal>, or <run_terminal>gcloud auth list</run_terminal>.`
      : `Google Workspace is currently signed out (you can still run <run_terminal>gcloud info</run_terminal>).`;

    const agentToolsGuide = !hasVisualMedia
      ? `AGENTIC TERMINAL & MEMORY TOOLS (use autonomously whenever running code, calculating, checking files, inspecting data, or querying Google Workspace helps answer accurately):
- Run a command in .igora-sandbox/ (supports python3, node, npm, npx, ls, cat, grep, find, git, ffmpeg, gws, gcloud):
  <run_terminal>python3 -c "print(2**10)"</run_terminal>
- Create or save a script/data file inside .igora-sandbox/:
  <write_file path="script.py">print("hello")</write_file>
- Permanently remember a user preference, library, API detail, or dataset note across future chats:
  <save_memory>User uses Tailwind CSS v4 and PostgreSQL for analytics</save_memory>
${googleShellNote}
Rules for tools: Only emit <run_terminal> or <write_file> when actually needed (never for simple greetings). When emitting <run_terminal> or <write_file>, output ONLY the XML tag first without guessing or repeating the answer beforehand; wait for [Terminal Output], then explain the real result clearly without repeating the XML tag.`
      : "";

    const extraSystem = [agentToolsGuide, libraryBlock, webContextBlock, wsBlock]
      .filter(Boolean)
      .join("\n\n");
    const systemInstruction = buildSystemInstruction(memories, extraSystem || undefined);

    const historyMessages: LocalChatMessage[] = messages.slice(-28).map((m: any) => ({
      role: (m?.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
      content: typeof m?.text === "string" ? m.text.slice(0, 32000) : "",
    }));

    if (historyMessages.length > 0 && (imageParts.length > 0 || textAttachmentParts.length > 0)) {
      const last = historyMessages[historyMessages.length - 1];
      const baseText = typeof last.content === "string" ? last.content : "";
      const combinedText = [...textAttachmentParts, baseText || "Analyze the attached media in detail."]
        .filter(Boolean)
        .join("\n\n");
      if (imageParts.length > 0) {
        last.content = [...imageParts, { type: "text", text: combinedText }];
      } else {
        last.content = combinedText;
      }
    }

    const promptCharCount =
      systemInstruction.length +
      historyMessages.reduce(
        (s, m) => s + (typeof m.content === "string" ? m.content.length : 1500),
        0,
      );

    sendEvent({ type: "meta", engineUsed: activeModelLabel });

    if (hasVisualMedia) {
      const result = await streamLocalCompletion({
        messages: [{ role: "system", content: systemInstruction }, ...historyMessages],
        thinkingMode: false,
        target: "vision",
        signal: controller.signal,
        onDelta: (delta) => sendEvent({ type: "delta", text: delta }),
      });

      sendEvent({
        type: "done",
        sources,
        engineUsed: activeModelLabel,
        estimatedInputTokens: Math.ceil(promptCharCount / 4),
        estimatedOutputTokens: estimateTokens(result.content),
      });
      res.end();
      return;
    }

    // Autonomous ChatGPT-style Agentic Terminal & Memory Loop (up to 3 steps)
    const convo: LocalChatMessage[] = [
      { role: "system", content: systemInstruction },
      ...historyMessages,
    ];
    let totalGeneratedChars = 0;

    for (let step = 0; step < 3; step++) {
      let stepStreamedAnyVisible = false;
      const filter = createAgentToolStreamFilter((visibleChunk) => {
        if (visibleChunk) {
          stepStreamedAnyVisible = true;
          sendEvent({ type: "delta", text: visibleChunk });
        }
      });

      const turnResult = await streamLocalCompletion({
        messages: convo,
        thinkingMode: Boolean(thinkingMode),
        target: "primary",
        signal: controller.signal,
        onThinking: (thought) => sendEvent({ type: "thinking", text: thought }),
        onDelta: (chunk) => filter.push(chunk),
      });

      totalGeneratedChars += turnResult.content.length + turnResult.thinking.length;
      const parsed = filter.flush();

      // Persist any <save_memory> tags emitted by the agent
      for (const note of parsed.memorySaves) {
        if (savedMemorySet.has(note)) continue;
        try {
          const saved = await upsertLibraryEntry({
            title: note.slice(0, 48),
            category: "Library",
            content: note,
          });
          savedMemorySet.add(saved.content);
          sendEvent({ type: "memory_saved", entry: saved });
        } catch {
          // ignore
        }
      }

      const hasActions = parsed.fileWrites.length > 0 || parsed.terminalCommands.length > 0;
      if (!hasActions || step === 2) {
        break;
      }

      const observationLines: string[] = [];

      // Execute file writes first so commands can run them immediately
      for (const fw of parsed.fileWrites) {
        try {
          const savedName = await writeSandboxFile(fw.path, fw.content);
          sendEvent({ type: "status", message: `Saved ${savedName} in .igora-sandbox/` });
          sendEvent({
            type: "tool_run",
            toolRun: {
              id: `run_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              command: `write ${savedName}`,
              ok: true,
              exitCode: 0,
              stdout: `Wrote ${fw.content.length} bytes to .igora-sandbox/${savedName}`,
              stderr: "",
              durationMs: 2,
              cwd: ".igora-sandbox",
            },
          });
          observationLines.push(`[File Written] .igora-sandbox/${savedName} (${fw.content.length} bytes)`);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : "Could not write file.";
          observationLines.push(`[File Write Error] ${fw.path}: ${errMsg}`);
        }
      }

      // Execute terminal commands safely
      for (const cmd of parsed.terminalCommands) {
        sendEvent({ type: "status", message: `Running terminal: ${cmd}` });
        const execResult = await executeSandboxCommand(cmd, undefined, googleAuth);
        sendEvent({
          type: "tool_run",
          toolRun: {
            id: `run_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            command: execResult.command,
            ok: execResult.ok,
            exitCode: execResult.exitCode,
            stdout: execResult.stdout,
            stderr: execResult.stderr,
            error: execResult.error,
            durationMs: execResult.durationMs,
            cwd: execResult.cwd,
          },
        });
        const outSummary = [
          `$ ${execResult.command} (exit ${execResult.exitCode ?? "err"})`,
          execResult.stdout ? `STDOUT:\n${execResult.stdout.slice(0, 4000)}` : "",
          execResult.stderr ? `STDERR:\n${execResult.stderr.slice(0, 2000)}` : "",
          execResult.error ? `ERROR: ${execResult.error}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        observationLines.push(outSummary);
      }

      if (stepStreamedAnyVisible) {
        sendEvent({ type: "delta", text: "\n\n" });
      }
      sendEvent({ type: "status", message: "Analyzing terminal output..." });

      convo.push({ role: "assistant", content: turnResult.content });
      convo.push({
        role: "user",
        content: `[Terminal Output]\n${observationLines.join("\n\n")}\n\nNow provide your clear final answer using these real results. Do not repeat XML tags.`,
      });
    }

    sendEvent({
      type: "done",
      sources,
      engineUsed: activeModelLabel,
      estimatedInputTokens: Math.ceil(promptCharCount / 4),
      estimatedOutputTokens: Math.max(1, Math.ceil(totalGeneratedChars / 4)),
    });
    res.end();
  } catch (err) {
    if ((err as Error)?.name !== "AbortError") {
      sendEvent({
        type: "error",
        error: (err as Error)?.message || "Local GGUF inference error.",
      });
    }
    res.end();
  }
});

// ==================== CLOUD CHAT STREAM (OPTIONAL) ====================

app.post("/api/chat/stream", async (req: Request, res: Response) => {
  const { messages, attachments, memories, speedMode, useWebSearch } = req.body ?? {};

  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: "Conversation messages are required." });
    return;
  }

  const thinkingLevel =
    speedMode === "deep" ? "high" : speedMode === "balanced" ? "medium" : "low";

  const trimmedHistory = messages.slice(-60).map((m: any) => ({
    role: m?.role === "assistant" ? "assistant" : "user",
    text: typeof m?.text === "string" ? m.text.slice(0, 80000) : "",
    attachmentSummary: typeof m?.attachmentSummary === "string" ? m.attachmentSummary.slice(0, 2000) : "",
  }));

  const transcriptBlocks: any[] = [];
  let promptCharCount = 0;

  if (trimmedHistory.length > 1) {
    for (let i = 0; i < trimmedHistory.length - 1; i++) {
      const turn = trimmedHistory[i];
      const textBody = turn.attachmentSummary
        ? `${turn.text}\n[Attached: ${turn.attachmentSummary}]`
        : turn.text;
      promptCharCount += textBody.length;
      if (turn.role === "user") {
        transcriptBlocks.push({
          type: "user_input",
          content: [{ type: "text", text: textBody || " " }],
        });
      } else {
        transcriptBlocks.push({
          type: "model_output",
          content: [{ type: "text", text: textBody || " " }],
        });
      }
    }
  }

  const latest = trimmedHistory[trimmedHistory.length - 1];
  const latestContent: any[] = [];

  if (Array.isArray(attachments)) {
    for (const att of attachments.slice(0, 6)) {
      const mimeType = typeof att?.mimeType === "string" ? att.mimeType.toLowerCase() : "";
      const data = typeof att?.data === "string" ? att.data : "";
      const name = typeof att?.name === "string" ? att.name.slice(0, 120) : "attachment";

      if (!ALLOWED_ATTACHMENT_MIMES.has(mimeType) || !data) continue;

      if (mimeType.startsWith("image/")) {
        latestContent.push({ type: "image", mime_type: mimeType, data });
        promptCharCount += 1024;
      } else if (mimeType === "application/pdf") {
        latestContent.push({ type: "document", mime_type: mimeType, data });
        promptCharCount += 2048;
      } else if (mimeType.startsWith("audio/")) {
        latestContent.push({ type: "audio", mime_type: mimeType, data });
        promptCharCount += 1024;
      } else {
        const decoded = Buffer.from(data, "base64").toString("utf-8").slice(0, 120000);
        latestContent.push({
          type: "text",
          text: `Attached file "${name}" (${mimeType}):\n\`\`\`\n${decoded}\n\`\`\``,
        });
        promptCharCount += decoded.length;
      }
    }
  }

  latestContent.push({
    type: "text",
    text: latest.text || "Analyze the attached files.",
  });
  promptCharCount += (latest.text || "").length;

  const inputPayload =
    transcriptBlocks.length > 0
      ? [...transcriptBlocks, { type: "user_input", content: latestContent }]
      : latestContent;

  const systemInstruction = buildSystemInstruction(memories);

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const sendEvent = (payload: Record<string, unknown>) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  try {
    const stream = await ai.interactions.create({
      model: "gemini-helium",
      input: inputPayload,
      system_instruction: systemInstruction,
      generation_config: { thinking_level: thinkingLevel },
      tools: useWebSearch ? [{ type: "google_search" }] : undefined,
      stream: true,
      store: false,
    });

    let fullText = "";
    const citations: Array<{ url: string; title?: string }> = [];
    const seenUrls = new Set<string>();

    for await (const event of stream as AsyncIterable<any>) {
      if (event?.event_type === "step.delta" && event?.delta?.type === "text" && event.delta.text) {
        fullText += event.delta.text;
        sendEvent({ type: "delta", text: event.delta.text });
      }
      if (event?.event_type === "interaction.completed" && event?.interaction) {
        for (const cite of extractUrlCitations(event.interaction)) {
          if (!seenUrls.has(cite.url)) {
            seenUrls.add(cite.url);
            citations.push(cite);
          }
        }
      }
    }

    sendEvent({
      type: "done",
      sources: citations,
      estimatedInputTokens: Math.ceil(promptCharCount / 4) + estimateTokens(systemInstruction),
      estimatedOutputTokens: estimateTokens(fullText),
    });
    res.end();
  } catch (err) {
    const formatted = formatApiError(err);
    sendEvent({ type: "error", error: formatted.message, code: formatted.code });
    res.end();
  }
});

// ==================== EMAIL STUDIO (LOCAL GGUF OR CLOUD) ====================

app.post("/api/email", async (req: Request, res: Response) => {
  const {
    mode,
    prompt,
    existingEmail,
    tone,
    length,
    recipientRole,
    quickAction,
    memories,
    engineMode,
  } = req.body ?? {};

  const safePrompt = typeof prompt === "string" ? prompt.trim().slice(0, 8000) : "";
  const safeExisting =
    typeof existingEmail === "string" ? existingEmail.trim().slice(0, 20000) : "";
  const safeTone = typeof tone === "string" ? tone.slice(0, 60) : "Executive";
  const safeLength = typeof length === "string" ? length.slice(0, 40) : "Standard";
  const safeRole = typeof recipientRole === "string" ? recipientRole.trim().slice(0, 120) : "";
  const safeQuick = typeof quickAction === "string" ? quickAction.trim().slice(0, 120) : "";

  if (!safePrompt && !safeExisting) {
    res.status(400).json({ error: "Describe the email you want to write or paste a draft to polish." });
    return;
  }

  const taskLines = [
    `Mode: ${mode === "polish" ? "Polish and rewrite an existing draft" : mode === "reply" ? "Write a professional reply" : "Draft a new professional email"}`,
    `Desired tone: ${safeTone}`,
    `Length: ${safeLength}`,
  ];
  if (safeRole) taskLines.push(`Recipient role/context: ${safeRole}`);
  if (safeQuick) taskLines.push(`Specific adjustment requested: ${safeQuick}`);
  if (safePrompt) taskLines.push(`Instructions:\n${safePrompt}`);
  if (safeExisting) taskLines.push(`Existing email / thread:\n${safeExisting}`);

  if (engineMode === "local") {
    try {
      const { content: raw } = await callLocalCompletion({
        systemPrompt: buildSystemInstruction(
          memories,
          `You are an elite executive communications writer. Write a polished, natural email in the same language as the user prompt, matching the JSON schema.`,
        ),
        userPrompt: taskLines.join("\n\n"),
        maxTokens: 1200,
        thinkingMode: false,
        jsonSchema: {
          type: "object",
          properties: {
            subject: { type: "string" },
            greeting: { type: "string" },
            body: { type: "string" },
            signOff: { type: "string" },
            summary: { type: "string" },
            suggestedSubjects: {
              type: "array",
              items: { type: "string" },
            },
          },
          required: ["subject", "greeting", "body", "signOff", "summary", "suggestedSubjects"],
        },
      });

      const parsed = extractJsonObject(raw);
      if (parsed && typeof parsed.body === "string") {
        res.json({
          subject: String(parsed.subject || "Email Draft"),
          greeting: String(parsed.greeting || "Hi,"),
          body: String(parsed.body || ""),
          signOff: String(parsed.signOff || "Best regards,\n[Your Name]"),
          summary: String(parsed.summary || `Generated with local GGUF (${safeTone}).`),
          suggestedSubjects: Array.isArray(parsed.suggestedSubjects)
            ? parsed.suggestedSubjects.map(String).slice(0, 4)
            : [],
        });
      } else {
        const subjectMatch = raw.match(/^Subject:\s*(.+)$/im);
        const cleanedBody = raw.replace(/^Subject:\s*.+$/im, "").trim();
        res.json({
          subject: subjectMatch ? subjectMatch[1].trim() : "Professional Email Draft",
          greeting: "Hello,",
          body: cleanedBody,
          signOff: "Best regards,\n[Your Name]",
          summary: `Generated locally via loaded GGUF (${safeTone} tone).`,
          suggestedSubjects: [],
        });
      }
      return;
    } catch (err) {
      res.status(409).json({ error: (err as Error)?.message || "Local GGUF email error." });
      return;
    }
  }

  try {
    const interaction = await ai.interactions.create({
      model: "gemini-helium",
      input: taskLines.join("\n\n"),
      system_instruction: buildSystemInstruction(
        memories,
        "You are an elite executive communications writer. Produce clear, human, natural-sounding professional emails with zero fluff or robotic cliches. Always respond matching the JSON schema.",
      ),
      generation_config: { thinking_level: "low" },
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: {
            subject: { type: "string", description: "Best email subject line." },
            greeting: { type: "string", description: "Opening salutation line." },
            body: { type: "string", description: "Main email body paragraphs separated by blank lines." },
            signOff: { type: "string", description: "Closing sign-off and placeholder name." },
            summary: { type: "string", description: "One-line summary of the tone and edits made." },
            suggestedSubjects: {
              type: "array",
              items: { type: "string" },
              description: "Three alternative crisp subject lines.",
            },
          },
          required: ["subject", "greeting", "body", "signOff", "summary", "suggestedSubjects"],
        },
      },
      store: false,
    });

    const parsed = JSON.parse(interaction.output_text?.trim() || "{}");
    res.json({
      subject: String(parsed.subject || ""),
      greeting: String(parsed.greeting || ""),
      body: String(parsed.body || ""),
      signOff: String(parsed.signOff || ""),
      summary: String(parsed.summary || ""),
      suggestedSubjects: Array.isArray(parsed.suggestedSubjects)
        ? parsed.suggestedSubjects.map(String).slice(0, 4)
        : [],
    });
  } catch (err) {
    const formatted = formatApiError(err);
    res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
  }
});

// ==================== LIVE APP BUILDER (STREAMING CHAT + FOLLOW-UPS + PRO BUILD) ====================

app.post("/api/code/stream", async (req: Request, res: Response) => {
  const { prompt, history, currentCode, engineMode, thinkingMode, useWebSearch, memories } =
    req.body ?? {};
  const safePrompt = typeof prompt === "string" ? prompt.trim().slice(0, 8000) : "";
  const safeCode = typeof currentCode === "string" ? currentCode.slice(0, 80000) : "";

  if (!safePrompt) {
    res.status(400).json({ error: "Enter a message or describe the app change you want to build." });
    return;
  }

  const hasExistingCode = safeCode.trim().length > 100;
  const isChatOnly = isConversationalBuilderMessage(safePrompt, hasExistingCode);

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const sendEvent = (payload: Record<string, unknown>) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });

  try {
    const recentHistory: LocalChatMessage[] = Array.isArray(history)
      ? history
          .slice(-10)
          .filter((h: any) => typeof h?.text === "string" && h.text.trim())
          .map((h: any) => ({
            role: (h.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
            content: String(h.text).slice(0, 1200),
          }))
      : [];

    // 1) CONVERSATIONAL FOLLOW-UP MODE (e.g. "thank you", "explain this", "what did you change?")
    if (isChatOnly) {
      sendEvent({ type: "mode", mode: "chat" });
      const titleMatch = safeCode.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const appTitle = titleMatch ? titleMatch[1].trim() : "Current Live App";
      const chatSystem = buildSystemInstruction(
        memories,
        `You are IGORA AI App Builder Assistant. The user is chatting with you inside the App Builder workspace (current live app: "${appTitle}").
Respond warmly, concisely, and naturally in the same language the user used.
- If they say "thank you" or compliment the app, reply politely and offer 1-2 helpful next-step ideas for improving the app.
- If they ask a question about how the app works, explain clearly based on the current code context below.
- Do NOT output a full HTML file unless they specifically ask to build or modify the app.
Current app snapshot (truncated):
${safeCode.slice(0, 3500)}`,
      );

      if (engineMode === "local") {
        if (!isLocalServerRunning()) {
          throw new Error(
            "No local GGUF model is loaded yet. Open Local GGUF & System to load Qwen3 1.7B.",
          );
        }
        const msgs: LocalChatMessage[] = [
          { role: "system", content: chatSystem },
          ...recentHistory,
          { role: "user", content: safePrompt },
        ];
        const result = await streamLocalCompletion({
          messages: msgs,
          thinkingMode: Boolean(thinkingMode),
          target: "primary",
          maxTokens: 700,
          temperature: 0.65,
          signal: controller.signal,
          onThinking: (t) => sendEvent({ type: "thinking", text: t }),
          onDelta: (d) => sendEvent({ type: "delta", text: d }),
        });
        sendEvent({
          type: "done",
          mode: "chat",
          explanation: result.content.trim() || "You're welcome! Let me know what you'd like to build or refine next.",
        });
        res.end();
        return;
      }

      // Cloud fallback conversational mode
      const stream = await ai.interactions.create({
        model: "gemini-helium",
        input: safePrompt,
        system_instruction: chatSystem,
        generation_config: { thinking_level: "low" },
        stream: true,
        store: false,
      });
      let full = "";
      for await (const event of stream as AsyncIterable<any>) {
        if (event?.event_type === "step.delta" && event?.delta?.type === "text" && event.delta.text) {
          full += event.delta.text;
          sendEvent({ type: "delta", text: event.delta.text });
        }
      }
      sendEvent({
        type: "done",
        mode: "chat",
        explanation: full.trim() || "You're welcome! Tell me what you'd like to adjust next.",
      });
      res.end();
      return;
    }

    // 2) PROFESSIONAL APP BUILD / FOLLOW-UP MODIFICATION MODE
    sendEvent({ type: "mode", mode: "build" });

    let webInfo = "";
    if (useWebSearch) {
      sendEvent({ type: "status", message: "Searching live web references..." });
      const results = await searchWebFree(safePrompt, 3).catch(() => []);
      if (results.length > 0) {
        webInfo = `\n\nReference context from live web search:\n${formatWebResultsForPrompt(safePrompt, results)}`;
      }
    }

    const libraryBlock = await buildPersistentLibraryPromptBlock();
    const proArchitectPrompt = `You are a Principal Frontend Architect & Product Designer inside IGORA AI App Builder.
Build a production-grade, visually refined, fully interactive single-file HTML5 web application.

QUALITY STANDARDS (CRITICAL):
- Include <script src="https://cdn.tailwindcss.com"></script> in <head>.
- Craft an intentional, cohesive visual hierarchy: clean typography, generous whitespace, crisp borders, subtle elevation, responsive grid/flex layout, and accessible high-contrast palette (no generic rainbow gradients or cramped boxes).
- Every single button, filter, tab, form, search input, metric, and toggle MUST work with clean inline vanilla JavaScript and real DOM state updates (persist user data with localStorage where helpful).
- Pre-populate realistic starter state so the app feels immediately alive and ready to use on first load.
- Never use alert(), prompt(), confirm(), or broken placeholder links.
- Keep your internal reasoning concise (3–6 brief bullet points on layout, palette, and JS state) so the code streams quickly.
${libraryBlock ? `\n${libraryBlock}\n` : ""}
OUTPUT FORMAT:
Return ONLY the complete valid <!doctype html> document from <!doctype html> to </html> with no markdown code fences around it.`;

    const isFollowUpModify = hasExistingCode && recentHistory.length > 0;
    const userTaskPrompt = isFollowUpModify
      ? `Follow-up modification request: ${safePrompt}${webInfo}\n\nKeep all working functionality from the existing app and cleanly apply the requested enhancement/fix.\n\nCurrent HTML:\n${safeCode.slice(0, 12000)}`
      : `Create a complete, professional, interactive web application for:\n${safePrompt}${webInfo}`;

    if (engineMode === "local") {
      if (!isLocalServerRunning()) {
        throw new Error(
          "No local GGUF model is loaded yet. Open Local GGUF & System to load Qwen3 1.7B.",
        );
      }

      sendEvent({
        type: "status",
        message: thinkingMode
          ? "Thinking through UI architecture..."
          : "Writing application code...",
      });

      let rawCode = "";
      let codeStarted = false;
      const msgs: LocalChatMessage[] = [
        { role: "system", content: proArchitectPrompt },
        ...recentHistory.slice(-4),
        { role: "user", content: userTaskPrompt },
      ];

      const result = await streamLocalCompletion({
        messages: msgs,
        thinkingMode: Boolean(thinkingMode),
        target: "primary",
        maxTokens: thinkingMode ? 1900 : 1550,
        temperature: 0.3,
        signal: controller.signal,
        onThinking: (thought) => sendEvent({ type: "thinking", text: thought }),
        onDelta: (chunk) => {
          rawCode += chunk;
          if (!codeStarted && rawCode.trim().length > 0) {
            codeStarted = true;
            sendEvent({ type: "status", message: "Generating live HTML, Tailwind & JS..." });
          } else if (rawCode.length % 350 < chunk.length) {
            sendEvent({
              type: "status",
              message: `Building app code (${Math.max(1, Math.round(rawCode.length / 100) / 10)} KB)...`,
            });
          }
        },
      });

      const finalHtml = extractCleanHtmlDocument(rawCode || result.content, safePrompt);
      const titleMatch = finalHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const parsedTitle = titleMatch
        ? titleMatch[1].replace(/\s+/g, " ").trim().slice(0, 60)
        : safePrompt.slice(0, 42);

      const summaryText = isFollowUpModify
        ? `Updated **${parsedTitle}** with your requested changes and refreshed the live Dev Server. Ask a follow-up to tweak layout, styling, or add more features.`
        : `Built **${parsedTitle}** and launched it in the live Dev Server. You can test it on the right, inspect the Code or Terminal tabs, or ask me for follow-up improvements.`;

      sendEvent({ type: "code", html: finalHtml, title: parsedTitle });
      sendEvent({ type: "delta", text: summaryText });
      sendEvent({
        type: "done",
        mode: "build",
        title: parsedTitle,
        html: finalHtml,
        explanation: summaryText,
      });
      res.end();
      return;
    }

    // Cloud mode
    sendEvent({ type: "status", message: "Generating production app..." });
    const interaction = await ai.interactions.create({
      model: "gemini-helium",
      input: userTaskPrompt,
      system_instruction: `${proArchitectPrompt}\nReturn strict JSON matching the schema.`,
      generation_config: { thinking_level: "medium" },
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: {
            title: { type: "string" },
            explanation: { type: "string" },
            html: { type: "string" },
          },
          required: ["title", "explanation", "html"],
        },
      },
      store: false,
    });
    const parsed = JSON.parse(interaction.output_text?.trim() || "{}");
    const finalHtml = extractCleanHtmlDocument(String(parsed.html || ""), safePrompt);
    const title = String(parsed.title || "IGORA Sandbox App").slice(0, 80);
    const explanation = String(parsed.explanation || `Built ${title} and updated the live Dev Server.`);
    sendEvent({ type: "code", html: finalHtml, title });
    sendEvent({ type: "delta", text: explanation });
    sendEvent({ type: "done", mode: "build", title, html: finalHtml, explanation });
    res.end();
  } catch (err) {
    if ((err as Error)?.name !== "AbortError") {
      sendEvent({
        type: "error",
        error: (err as Error)?.message || "App builder error.",
      });
    }
    res.end();
  }
});

app.post("/api/code", async (req: Request, res: Response) => {
  const { prompt, currentCode, mode, engineMode, thinkingMode, useWebSearch } = req.body ?? {};
  const safePrompt = typeof prompt === "string" ? prompt.trim().slice(0, 8000) : "";
  const safeCode = typeof currentCode === "string" ? currentCode.slice(0, 120000) : "";

  if (!safePrompt) {
    res.status(400).json({ error: "Describe the app or code change you want to build." });
    return;
  }

  // Handle conversational messages gracefully on the non-streaming endpoint too
  if (isConversationalBuilderMessage(safePrompt, safeCode.trim().length > 100)) {
    if (engineMode === "local") {
      try {
        const { content, thinking } = await callLocalCompletion({
          systemPrompt:
            "You are IGORA AI App Builder Assistant. Respond warmly and concisely in the user's language without outputting HTML.",
          userPrompt: safePrompt,
          maxTokens: 400,
          temperature: 0.65,
          thinkingMode: Boolean(thinkingMode),
        });
        res.json({
          mode: "chat",
          explanation: content || "You're welcome! Let me know what you'd like to build next.",
          thinking,
          html: safeCode || undefined,
        });
        return;
      } catch (err) {
        res.status(409).json({ error: (err as Error)?.message || "Local GGUF error." });
        return;
      }
    }
  }

  let webInfo = "";
  if (useWebSearch) {
    const results = await searchWebFree(safePrompt, 3).catch(() => []);
    if (results.length > 0) {
      webInfo = `\n\nReference context from live web search:\n${formatWebResultsForPrompt(safePrompt, results)}`;
    }
  }

  const instruction =
    "You are a Principal Frontend Architect inside IGORA AI App Builder. Build a complete, visually polished, responsive, self-contained single-file HTML5 web application using <script src=\"https://cdn.tailwindcss.com\"></script> and clean working inline vanilla JavaScript. Every button, form, state update, and interactive widget MUST actually work with zero broken links or placeholder alerts.";

  const input =
    mode === "modify" && safeCode
      ? `Update this existing single-file HTML app according to the user's request. Keep all existing working functionality while cleanly applying the requested changes.\n\nRequest: ${safePrompt}${webInfo}\n\nCurrent HTML:\n${safeCode}`
      : `Create a complete, polished, interactive single-file HTML5 web application for:\n${safePrompt}${webInfo}`;

  if (engineMode === "local") {
    try {
      const { content: raw, thinking } = await callLocalCompletion({
        systemPrompt: `${instruction}\nReturn ONLY the complete valid <!doctype html> document from <!doctype html> to </html>. Do not add markdown fences or prose around the HTML.`,
        userPrompt: input,
        maxTokens: thinkingMode ? 2200 : 1700,
        temperature: 0.35,
        thinkingMode: Boolean(thinkingMode),
      });

      const finalHtml = extractCleanHtmlDocument(raw, safePrompt);
      const titleMatch = finalHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const parsedTitle = titleMatch
        ? titleMatch[1].replace(/\s+/g, " ").trim().slice(0, 60)
        : safePrompt.slice(0, 42);

      res.json({
        mode: "build",
        title: parsedTitle || safePrompt.slice(0, 42),
        explanation: `Built **${parsedTitle || "your app"}** with ${getLoadedModelName() || "Local GGUF"} and loaded it into the live dev server.`,
        thinking,
        html: finalHtml,
      });
      return;
    } catch (err) {
      res.status(409).json({ error: (err as Error)?.message || "Local GGUF app builder error." });
      return;
    }
  }

  try {
    const interaction = await ai.interactions.create({
      model: "gemini-helium",
      input,
      system_instruction: `${instruction} Do not use external unverified image URLs or placeholder stubs. Return strict JSON matching the schema.`,
      generation_config: { thinking_level: "medium" },
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Short app title (2-5 words)." },
            explanation: { type: "string", description: "Brief summary of what was built or updated." },
            html: { type: "string", description: "Complete valid <!doctype html> document." },
          },
          required: ["title", "explanation", "html"],
        },
      },
      store: false,
    });

    const parsed = JSON.parse(interaction.output_text?.trim() || "{}");
    res.json({
      mode: "build",
      title: String(parsed.title || "IGORA Sandbox App").slice(0, 80),
      explanation: String(parsed.explanation || "App generated."),
      html: String(parsed.html || ""),
    });
  } catch (err) {
    const formatted = formatApiError(err);
    res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
  }
});

// ==================== IMAGE GENERATION & TTS ====================

app.post("/api/image", async (req: Request, res: Response) => {
  const { prompt, aspectRatio, sourceImage } = req.body ?? {};
  const safePrompt = typeof prompt === "string" ? prompt.trim().slice(0, 2000) : "";
  const safeRatio = ALLOWED_ASPECT_RATIOS.has(aspectRatio) ? aspectRatio : "1:1";

  if (!safePrompt) {
    res.status(400).json({ error: "Enter a prompt describing the image you want to create." });
    return;
  }

  try {
    const input =
      sourceImage && typeof sourceImage.data === "string" && typeof sourceImage.mimeType === "string"
        ? [
            {
              type: "image" as const,
              data: sourceImage.data,
              mime_type: sourceImage.mimeType,
            },
            { type: "text" as const, text: safePrompt },
          ]
        : safePrompt;

    const interaction = await ai.interactions.create({
      model: "gemini-3.1-flash-lite-image",
      input,
      response_format: {
        type: "image",
        aspect_ratio: safeRatio,
      },
      store: false,
    });

    const img = interaction.output_image;
    if (!img?.data) {
      res.status(502).json({ error: "Image model returned no image output. Try rephrasing your prompt." });
      return;
    }
    const mimeType = img.mime_type || "image/png";
    res.json({
      mimeType,
      dataUrl: `data:${mimeType};base64,${img.data}`,
    });
  } catch (err) {
    const formatted = formatApiError(err);
    res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
  }
});

app.post("/api/tts", async (req: Request, res: Response) => {
  const { text, voice, style } = req.body ?? {};
  const safeText = typeof text === "string" ? text.trim().slice(0, 4000) : "";
  const safeVoice = ALLOWED_VOICES.has(voice) ? voice : "Kore";
  const safeStyle =
    typeof style === "string" && style.trim()
      ? style.trim().slice(0, 120)
      : "Clear, calm, articulate assistant voice";

  if (!safeText) {
    res.status(400).json({ error: "Text is required for speech synthesis." });
    return;
  }

  try {
    const interaction = await audioAi.interactions.create({
      model: "gemini-3.8-flash-lite-tts",
      input: [
        {
          type: "text",
          text: safeText,
          annotations: [
            {
              type: "speech_metadata",
              style: safeStyle,
            },
          ],
        },
      ],
      response_format: { type: "audio" },
      generation_config: {
        speech_config: [
          {
            language: "en-US",
            voice: safeVoice,
          },
        ],
      },
      store: false,
    });

    const audio = interaction.output_audio;
    if (!audio?.data) {
      res.status(502).json({ error: "No audio returned by the speech model." });
      return;
    }
    res.json({
      mimeType: "audio/wav",
      audioDataUrl: `data:audio/wav;base64,${audio.data}`,
    });
  } catch (err) {
    const formatted = formatApiError(err);
    res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
  }
});

// ==================== YOUTUBE SEARCH (DIRECT + OPTIONAL AI SUMMARY) ====================

app.post("/api/youtube", async (req: Request, res: Response) => {
  const { query, engineMode } = req.body ?? {};
  const safeQuery = typeof query === "string" ? query.trim().slice(0, 300) : "";
  if (!safeQuery) {
    res.status(400).json({ error: "Enter a search query for YouTube." });
    return;
  }

  try {
    const videos = await searchYouTubeDirect(safeQuery);
    let summary = videos
      .slice(0, 5)
      .map(
        (v, idx) =>
          `${idx + 1}. **${v.title}**${v.channel ? ` — ${v.channel}` : ""}${v.duration ? ` (${v.duration})` : ""}`,
      )
      .join("\n");

    if (engineMode === "local" && isLocalServerRunning() && videos.length > 0) {
      try {
        const resLocal = await callLocalCompletion({
          systemPrompt: "Summarize these real YouTube search results concisely in Markdown.",
          userPrompt: `Query: ${safeQuery}\n\nResults:\n${videos
            .slice(0, 8)
            .map((v) => `- ${v.title} (${v.channel || "YouTube"}, ${v.duration || ""}) ${v.url}`)
            .join("\n")}`,
          maxTokens: 500,
          thinkingMode: false,
        });
        if (resLocal.content) summary = resLocal.content;
      } catch {
        // Keep clean structured list if local generation fails
      }
    }

    res.json({
      query: safeQuery,
      summary: summary || "No matching videos found.",
      videos,
    });
  } catch (err) {
    res.status(502).json({ error: (err as Error)?.message || "YouTube search failed." });
  }
});

// ==================== WEB SCRAPER & READER ====================

async function summarizeScrapedText(url: string, text: string, engineMode?: string): Promise<string> {
  if (text.length <= 40) return "";
  if (engineMode === "local") {
    if (!isLocalServerRunning()) return "";
    const out = await callLocalCompletion({
      systemPrompt: "Summarize webpage content clearly in concise bullet points.",
      userPrompt: `Summarize the key facts and structure of ${url}:\n\n${text.slice(0, 8000)}`,
      maxTokens: 600,
      thinkingMode: false,
    });
    return out.content;
  }
  if (!process.env.GEMINI_API_KEY) return "";
  const aiRes = await ai.interactions.create({
    model: "gemini-helium",
    input: `Summarize the key facts, takeaways, and structure of this webpage content:\n\nURL: ${url}\n\n${text.slice(0, 16000)}`,
    generation_config: { thinking_level: "low" },
    store: false,
  });
  return aiRes.output_text || "";
}

app.post("/api/scrape", async (req: Request, res: Response) => {
  const { url, summarize, engineMode } = req.body ?? {};
  let parsedUrl: URL;
  try {
    parsedUrl = await validatePublicUrl(String(url || ""));
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const upstream = await fetch(parsedUrl.href, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "User-Agent": "IGORA-AI-Reader/1.0 (+https://example.com)",
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
      },
    });

    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get("location");
      if (!location) {
        throw new Error(`Redirect response (HTTP ${upstream.status}) missing destination.`);
      }
      const redirectedUrl = await validatePublicUrl(new URL(location, parsedUrl).href);
      const retry = await fetch(redirectedUrl.href, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "User-Agent": "IGORA-AI-Reader/1.0",
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
        },
      });
      if (!retry.ok) {
        throw new Error(`Could not fetch redirected page (HTTP ${retry.status}).`);
      }
      const rawText = (await retry.text()).slice(0, 1_500_000);
      const parsed = parseHtmlDocument(rawText, redirectedUrl);
      const summary = summarize
        ? await summarizeScrapedText(redirectedUrl.href, parsed.text, engineMode).catch(() => "")
        : "";
      res.json({ url: redirectedUrl.href, ...parsed, summary });
      return;
    }

    if (!upstream.ok) {
      res.status(502).json({ error: `Target website returned HTTP ${upstream.status}.` });
      return;
    }

    const contentType = upstream.headers.get("content-type") || "";
    const rawBody = (await upstream.text()).slice(0, 1_500_000);
    const parsed = contentType.includes("text/plain")
      ? {
          title: parsedUrl.hostname,
          description: "",
          headings: [],
          links: [],
          text: rawBody.slice(0, 20000),
          wordCount: rawBody.split(/\s+/).filter(Boolean).length,
        }
      : parseHtmlDocument(rawBody, parsedUrl);

    const summary = summarize
      ? await summarizeScrapedText(parsedUrl.href, parsed.text, engineMode).catch(() => "")
      : "";

    res.json({ url: parsedUrl.href, ...parsed, summary });
  } catch (err) {
    const msg =
      (err as Error)?.name === "AbortError"
        ? "Timed out waiting for the target website (10s limit)."
        : (err as Error)?.message || "Failed to fetch webpage.";
    res.status(502).json({ error: msg });
  } finally {
    clearTimeout(timeout);
  }
});

// Mount Vite middleware in development or static dist in production
async function startServer() {
  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), "dist");
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get("*", (_req: Request, res: Response) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    }
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`IGORA AI server running on http://localhost:${PORT}`);
    setTimeout(() => {
      void autoLoadFirstDownloadedModel().catch((err) => {
        console.warn("Auto-load local GGUF skipped:", (err as Error)?.message);
      });
    }, 3000);
  });
}

startServer().catch((err) => {
  console.error("Failed to start IGORA AI server:", err);
  process.exit(1);
});
