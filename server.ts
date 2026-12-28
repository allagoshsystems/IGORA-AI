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
  ensurePrimaryModelReady,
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
  readSandboxFile,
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
  parseTodoItemsFromText,
} from "./server/agentTools";
import {
  buildProjectContextSummary,
  createProjectFolder,
  deleteProjectEntry,
  ensureProjectWorkspace,
  listProjectTree,
  readProjectFile,
  resolvePreviewAsset,
  sanitizeProjectId,
  writeProjectFile,
} from "./server/builderWorkspace";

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
      parsed.protocol === "https:" &&
      (parsed.hostname.endsWith(".workers.dev") || parsed.hostname.endsWith(".pages.dev"))
    ) {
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
  const { messages, attachments, memories, thinkingMode, workspaceContext } = req.body ?? {};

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
    try {
      const reloaded = await ensurePrimaryModelReady();
      if (!reloaded) {
        res.status(409).json({
          code: "NO_LOCAL_MODEL_LOADED",
          error:
            "Built-in Qwen3 1.7B GGUF model is still auto-provisioning on startup. Retry in a few seconds.",
        });
        return;
      }
    } catch {
      res.status(409).json({
        code: "NO_LOCAL_MODEL_LOADED",
        error:
          "Built-in Qwen3 1.7B GGUF model is still loading on the server. Retry in a few seconds.",
      });
      return;
    }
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

    // Agent-initiated live web search sources (strictly decided by the agent itself — zero blind message search)
    const sources: Array<{ url: string; title?: string; domain?: string }> = [];
    const seenSourceUrls = new Set<string>();
    const latestUserText =
      typeof messages[messages.length - 1]?.text === "string"
        ? messages[messages.length - 1].text.trim()
        : "";
    const todayIso = new Date().toISOString().slice(0, 10);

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

    sendEvent({ type: "meta", engineUsed: activeModelLabel });

    // Autonomous Agent Self-Check (runs on isolated idSlot: 1 so Slot 0 conversation KV cache stays hot!)
    let initialWebContextBlock = "";
    const activities: Array<{
      id: string;
      kind: "read_file" | "write_file" | "edit_file" | "mkdir" | "web_search" | "run_terminal" | "deploy";
      label: string;
      detail?: string;
      targetPath?: string;
      status: "running" | "done" | "error";
      sources?: Array<{ url: string; title?: string; domain?: string }>;
    }> = [];
    let todos: Array<{
      id: string;
      title: string;
      status: "pending" | "in_progress" | "done" | "failed";
    }> = [];

    const upsertActivity = (item: (typeof activities)[number]) => {
      const idx = activities.findIndex((a) => a.id === item.id);
      if (idx === -1) {
        activities.push(item);
      } else {
        activities[idx] = item;
      }
      sendEvent({ type: "activity", activity: item });
    };

    const emitTodos = () => {
      if (todos.length > 0) {
        sendEvent({ type: "todos", todos: todos.map((t) => ({ ...t })) });
      }
    };

    if (!hasVisualMedia && latestUserText) {
      try {
        const recentTurnsText = messages
          .slice(-3)
          .map((m: any) => `${m?.role === "assistant" ? "A" : "U"}: ${String(m?.text || "").slice(0, 220)}`)
          .join("\n");
        const decisionRes = await callLocalCompletion({
          systemPrompt: `Date:${todayIso}. Need live web search? true ONLY for current news, weather, live prices, latest versions, recent events; false for greetings, thanks, math, coding, explanations, timeless facts. JSON {need_search,query}.`,
          userPrompt: recentTurnsText,
          maxTokens: 32,
          temperature: 0,
          thinkingMode: false,
          idSlot: 1,
          jsonSchema: {
            type: "object",
            properties: {
              need_search: { type: "boolean" },
              query: { type: "string" },
            },
            required: ["need_search", "query"],
            additionalProperties: false,
          },
        });
        const parsedDecision = JSON.parse(decisionRes.content || "{}") as {
          need_search?: boolean;
          query?: string;
        };
        const decidedQuery =
          parsedDecision.need_search && typeof parsedDecision.query === "string"
            ? parsedDecision.query.trim().slice(0, 160)
            : "";

        if (parsedDecision.need_search && decidedQuery) {
          const searchActId = `act_web_${Date.now()}`;
          upsertActivity({
            id: searchActId,
            kind: "web_search",
            label: `Searching web "${decidedQuery}"`,
            detail: "Wait a minute, let me check...",
            status: "running",
          });
          sendEvent({ type: "web_search_start", query: decidedQuery });
          sendEvent({
            type: "status",
            message: `Wait a minute, let me check "${decidedQuery}"...`,
          });
          const results = await searchWebFree(decidedQuery, 5);
          if (results.length > 0) {
            for (const r of results) {
              if (!seenSourceUrls.has(r.url)) {
                seenSourceUrls.add(r.url);
                let domain = "";
                try {
                  domain = new URL(r.url).hostname.replace(/^www\./i, "");
                } catch {
                  domain = "";
                }
                sources.push({ url: r.url, title: r.title, domain });
              }
            }
            upsertActivity({
              id: searchActId,
              kind: "web_search",
              label: `Searched web "${decidedQuery}"`,
              detail: `${sources.length} source${sources.length === 1 ? "" : "s"}`,
              status: "done",
              sources: [...sources],
            });
            sendEvent({ type: "web_sources", query: decidedQuery, sources });
            initialWebContextBlock =
              `Live web check for "${decidedQuery}" (${todayIso}). Use these verified results directly:\n` +
              formatWebResultsForPrompt(decidedQuery, results);
          } else {
            upsertActivity({
              id: searchActId,
              kind: "web_search",
              label: `Searched web "${decidedQuery}"`,
              detail: "No results",
              status: "done",
            });
            sendEvent({ type: "web_sources", query: decidedQuery, sources });
          }
        }
      } catch {
        // Non-fatal: proceed directly with agent's own knowledge
      }
    }

    const googleShellNote = googleAuth.googleAccessToken
      ? `Google Workspace CONNECTED (${googleAuth.googleUserEmail || "user"}). Commands: <run_terminal>gws drive ls</run_terminal>, <run_terminal>gws gmail ls</run_terminal>, <run_terminal>gcloud auth list</run_terminal>.`
      : "";

    const agentToolsGuide = !hasVisualMedia
      ? `Date: ${todayIso}. Keep thinking brief (1-2 short sentences) so replies start fast.
Tools (emit XML ONLY when needed):
- Read sandbox file: <read_file>file.txt</read_file>
- Write/edit sandbox file: <write_file path="file.py">code</write_file>
- Run terminal (.igora-sandbox: python3, node, npm, ls, cat, grep, git, gws, gcloud): <run_terminal>cmd</run_terminal>
- Extra web check: <web_search>query</web_search>
- Plan multi-step checklist (optional for complex tasks): <todo>Step 1 | Step 2 | Step 3</todo>
- Remember fact: <save_memory>fact</save_memory>
${googleShellNote}
If no tool is needed, answer directly with zero XML tags.`
      : "";

    const extraSystem = [agentToolsGuide, libraryBlock, initialWebContextBlock, wsBlock]
      .filter(Boolean)
      .join("\n\n");
    const systemInstruction = buildSystemInstruction(memories, extraSystem || undefined);

    const historyMessages: LocalChatMessage[] = messages.slice(-16).map((m: any) => ({
      role: (m?.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
      content: typeof m?.text === "string" ? m.text.slice(0, 16000) : "",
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
        activities,
        todos,
        engineUsed: activeModelLabel,
        estimatedInputTokens: Math.ceil(promptCharCount / 4),
        estimatedOutputTokens: estimateTokens(result.content),
      });
      res.end();
      return;
    }

    // Autonomous ChatGPT-style Agentic Loop (File Read/Edit, Web Search, Terminal, Todos & Memory)
    const convo: LocalChatMessage[] = [
      { role: "system", content: systemInstruction },
      ...historyMessages,
    ];
    let totalGeneratedChars = 0;

    for (let step = 0; step < 3; step++) {
      let stepStreamedAnyVisible = false;
      const filter = createAgentToolStreamFilter(
        (visibleChunk) => {
          if (visibleChunk) {
            stepStreamedAnyVisible = true;
            sendEvent({ type: "delta", text: visibleChunk });
          }
        },
        (toolKind) => {
          if (toolKind === "web_search") {
            sendEvent({ type: "status", message: "Wait a minute, let me check the web..." });
          } else if (toolKind === "read_file") {
            sendEvent({ type: "status", message: "Reading file..." });
          } else if (toolKind === "write_file") {
            sendEvent({ type: "status", message: "Editing file..." });
          } else if (toolKind === "run_terminal") {
            sendEvent({ type: "status", message: "Running terminal command..." });
          } else if (toolKind === "todo") {
            sendEvent({ type: "status", message: "Planning steps..." });
          }
        },
        (toolKind, innerText) => {
          if (toolKind === "todo") {
            const parsedSteps = parseTodoItemsFromText(innerText);
            if (parsedSteps.length > 0) {
              todos = parsedSteps.map((title, idx) => ({
                id: `todo_${idx}_${Date.now()}`,
                title,
                status: idx === 0 ? "in_progress" : "pending",
              }));
              emitTodos();
            }
          } else if (toolKind === "todo_done" && todos.length > 0) {
            const doneNames = parseTodoItemsFromText(innerText).map((s) => s.toLowerCase());
            let changed = false;
            for (const item of todos) {
              if (doneNames.some((d) => item.title.toLowerCase().includes(d) || d.includes(item.title.toLowerCase()))) {
                item.status = "done";
                changed = true;
              }
            }
            if (changed) {
              const nextPending = todos.find((t) => t.status === "pending");
              if (nextPending && !todos.some((t) => t.status === "in_progress")) {
                nextPending.status = "in_progress";
              }
              emitTodos();
            }
          }
        },
      );

      const turnResult = await streamLocalCompletion({
        messages: convo,
        thinkingMode: Boolean(thinkingMode),
        target: "primary",
        idSlot: 0,
        maxTokens: 1600,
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

      const hasActions =
        parsed.fileReads.length > 0 ||
        parsed.fileWrites.length > 0 ||
        parsed.terminalCommands.length > 0 ||
        parsed.webSearches.length > 0;
      if (!hasActions || step === 2) {
        break;
      }

      const observationLines: string[] = [];

      // 1. Read sandbox files (<read_file>)
      for (const readPath of parsed.fileReads) {
        const actId = `act_read_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
        upsertActivity({
          id: actId,
          kind: "read_file",
          label: `Reading ${readPath}`,
          targetPath: readPath,
          status: "running",
        });
        try {
          const fileData = await readSandboxFile(readPath);
          upsertActivity({
            id: actId,
            kind: "read_file",
            label: `Read ${fileData.path}`,
            detail: `${fileData.size} B`,
            targetPath: fileData.path,
            status: "done",
          });
          observationLines.push(`[File Content: ${fileData.path}]\n${fileData.content.slice(0, 4000)}`);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : "Could not read file.";
          upsertActivity({
            id: actId,
            kind: "read_file",
            label: `Read ${readPath}`,
            detail: errMsg,
            targetPath: readPath,
            status: "error",
          });
          observationLines.push(`[File Read Error] ${readPath}: ${errMsg}`);
        }
      }

      // 2. Execute agent-initiated web searches (<web_search>)
      for (const query of parsed.webSearches) {
        const actId = `act_web_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
        upsertActivity({
          id: actId,
          kind: "web_search",
          label: `Searching web "${query}"`,
          detail: "Wait a minute, let me check...",
          status: "running",
        });
        sendEvent({ type: "web_search_start", query });
        sendEvent({ type: "status", message: `Wait a minute, let me check "${query}"...` });
        const results = await searchWebFree(query, 5);
        if (results.length > 0) {
          for (const r of results) {
            if (!seenSourceUrls.has(r.url)) {
              seenSourceUrls.add(r.url);
              let domain = "";
              try {
                domain = new URL(r.url).hostname.replace(/^www\./i, "");
              } catch {
                domain = "";
              }
              sources.push({ url: r.url, title: r.title, domain });
            }
          }
          upsertActivity({
            id: actId,
            kind: "web_search",
            label: `Searched web "${query}"`,
            detail: `${sources.length} source${sources.length === 1 ? "" : "s"}`,
            status: "done",
            sources: [...sources],
          });
          sendEvent({ type: "web_sources", query, sources });
          observationLines.push(formatWebResultsForPrompt(query, results));
        } else {
          upsertActivity({
            id: actId,
            kind: "web_search",
            label: `Searched web "${query}"`,
            detail: "No results",
            status: "done",
          });
          sendEvent({ type: "web_sources", query, sources });
          observationLines.push(`[Web Search Results for "${query}"] No live results were returned.`);
        }
      }

      // 3. Execute file writes/edits (<write_file>)
      for (const fw of parsed.fileWrites) {
        const actId = `act_write_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
        try {
          const saved = await writeSandboxFile(fw.path, fw.content);
          upsertActivity({
            id: actId,
            kind: saved.created ? "write_file" : "edit_file",
            label: saved.created ? `Created ${saved.name}` : `Edited ${saved.name}`,
            detail: `${saved.bytes} B`,
            targetPath: saved.name,
            status: "done",
          });
          sendEvent({ type: "status", message: `${saved.created ? "Created" : "Edited"} ${saved.name}` });
          sendEvent({
            type: "tool_run",
            toolRun: {
              id: `run_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              command: `write ${saved.name}`,
              ok: true,
              exitCode: 0,
              stdout: `Wrote ${saved.bytes} bytes to .igora-sandbox/${saved.name}`,
              stderr: "",
              durationMs: 2,
              cwd: ".igora-sandbox",
            },
          });
          observationLines.push(`[File ${saved.created ? "Created" : "Edited"}] .igora-sandbox/${saved.name} (${saved.bytes} bytes)`);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : "Could not write file.";
          upsertActivity({
            id: actId,
            kind: "write_file",
            label: `Edit ${fw.path}`,
            detail: errMsg,
            targetPath: fw.path,
            status: "error",
          });
          observationLines.push(`[File Write Error] ${fw.path}: ${errMsg}`);
        }
      }

      // 4. Execute terminal commands safely (<run_terminal>)
      for (const cmd of parsed.terminalCommands) {
        const actId = `act_cmd_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
        upsertActivity({
          id: actId,
          kind: "run_terminal",
          label: `Running ${cmd}`,
          status: "running",
        });
        sendEvent({ type: "status", message: `Running: ${cmd}` });
        const execResult = await executeSandboxCommand(cmd, undefined, googleAuth);
        upsertActivity({
          id: actId,
          kind: "run_terminal",
          label: `Ran ${execResult.command}`,
          detail: execResult.ok ? `exit 0 · ${execResult.durationMs}ms` : `exit ${execResult.exitCode ?? "err"}`,
          status: execResult.ok ? "done" : "error",
        });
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
          execResult.stdout ? `STDOUT:\n${execResult.stdout.slice(0, 3000)}` : "",
          execResult.stderr ? `STDERR:\n${execResult.stderr.slice(0, 1500)}` : "",
          execResult.error ? `ERROR: ${execResult.error}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        observationLines.push(outSummary);
      }

      // Advance todo checklist progress after completing a tool step
      if (todos.length > 0) {
        const activeIdx = todos.findIndex((t) => t.status === "in_progress");
        if (activeIdx !== -1) {
          todos[activeIdx].status = "done";
          if (activeIdx + 1 < todos.length) {
            todos[activeIdx + 1].status = "in_progress";
          }
          emitTodos();
        }
      }

      if (stepStreamedAnyVisible) {
        sendEvent({ type: "delta", text: "\n\n" });
      }
      sendEvent({
        type: "status",
        message:
          parsed.webSearches.length > 0
            ? "Reviewing web sources..."
            : parsed.fileReads.length > 0
              ? "Reviewing file contents..."
              : "Analyzing results...",
      });

      convo.push({ role: "assistant", content: turnResult.content });
      const observationHeader =
        parsed.webSearches.length > 0 && parsed.terminalCommands.length === 0
          ? "[Web Search Results]"
          : parsed.fileReads.length > 0
            ? "[File & Tool Results]"
            : "[Tool Output]";
      convo.push({
        role: "user",
        content: `${observationHeader}\n${observationLines.join("\n\n")}\n\nProvide your clear, accurate final answer using these verified results. Do not repeat XML tags.`,
      });
    }

    if (todos.length > 0) {
      todos = todos.map((t) => (t.status === "failed" ? t : { ...t, status: "done" }));
      emitTodos();
    }

    sendEvent({
      type: "done",
      sources,
      activities,
      todos,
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
  const { messages, attachments, memories, speedMode } = req.body ?? {};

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
      tools: [{ type: "google_search" }],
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

// ==================== MULTI-FILE BUILDER WORKSPACE & LIVE DEV SERVER ====================

app.get("/api/builder/projects/:projectId/tree", async (req: Request, res: Response) => {
  try {
    const projectId = sanitizeProjectId(String(req.params.projectId || "default_app"));
    const tree = await listProjectTree(projectId);
    res.json({
      projectId,
      tree,
      previewUrl: `/sandbox-preview/${encodeURIComponent(projectId)}/`,
    });
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Could not load project files." });
  }
});

app.get("/api/builder/projects/:projectId/file", async (req: Request, res: Response) => {
  try {
    const projectId = sanitizeProjectId(String(req.params.projectId || "default_app"));
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    const file = await readProjectFile(projectId, relPath);
    res.json(file);
  } catch (err) {
    res.status(404).json({ error: (err as Error)?.message || "Could not read project file." });
  }
});

app.post("/api/builder/projects/:projectId/file", async (req: Request, res: Response) => {
  try {
    const projectId = sanitizeProjectId(String(req.params.projectId || "default_app"));
    const { path: relPath, content } = req.body ?? {};
    if (typeof relPath !== "string" || !relPath.trim()) {
      res.status(400).json({ error: "File path is required." });
      return;
    }
    const saved = await writeProjectFile(projectId, relPath, typeof content === "string" ? content : "");
    const tree = await listProjectTree(projectId);
    res.json({
      ok: true,
      ...saved,
      tree,
      previewUrl: `/sandbox-preview/${encodeURIComponent(projectId)}/`,
    });
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Could not save project file." });
  }
});

app.post("/api/builder/projects/:projectId/folder", async (req: Request, res: Response) => {
  try {
    const projectId = sanitizeProjectId(String(req.params.projectId || "default_app"));
    const { path: relPath } = req.body ?? {};
    if (typeof relPath !== "string" || !relPath.trim()) {
      res.status(400).json({ error: "Folder path is required." });
      return;
    }
    const created = await createProjectFolder(projectId, relPath);
    const tree = await listProjectTree(projectId);
    res.json({ ok: true, path: created, tree });
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Could not create folder." });
  }
});

app.delete("/api/builder/projects/:projectId/entry", async (req: Request, res: Response) => {
  try {
    const projectId = sanitizeProjectId(String(req.params.projectId || "default_app"));
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    const removed = await deleteProjectEntry(projectId, relPath);
    const tree = await listProjectTree(projectId);
    res.json({ ok: true, path: removed, tree });
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Could not delete entry." });
  }
});

app.post("/api/builder/projects/:projectId/run", async (req: Request, res: Response) => {
  try {
    const projectId = sanitizeProjectId(String(req.params.projectId || "default_app"));
    await ensureProjectWorkspace(projectId);
    const { command } = req.body ?? {};
    if (typeof command !== "string" || !command.trim()) {
      res.status(400).json({ error: "Enter a command to execute." });
      return;
    }
    const googleAuth = extractGoogleHeaderAuth(req);
    const result = await executeSandboxCommand(command, `apps/${projectId}`, googleAuth);
    const tree = await listProjectTree(projectId);
    res.status(result.ok ? 200 : 400).json({ ...result, tree });
  } catch (err) {
    res.status(400).json({ error: (err as Error)?.message || "Could not execute project command." });
  }
});

// Real HTTP Live Dev Server serving multi-file project workspaces safely
app.get("/sandbox-preview/:projectId", async (req: Request, res: Response) => {
  const projectId = sanitizeProjectId(String(req.params.projectId || "default_app"));
  await ensureProjectWorkspace(projectId);
  if (!req.originalUrl.split("?")[0].endsWith("/")) {
    const query = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
    res.redirect(302, `/sandbox-preview/${encodeURIComponent(projectId)}/${query}`);
    return;
  }
  const asset = resolvePreviewAsset(projectId, "index.html");
  if (!asset) {
    res.status(404).type("text/plain").send("index.html not found in project workspace.");
    return;
  }
  res.setHeader("Cache-Control", "no-store, must-revalidate");
  res.setHeader("Content-Type", asset.contentType);
  res.sendFile(asset.filePath);
});

app.get("/sandbox-preview/:projectId/*", async (req: Request, res: Response) => {
  const projectId = sanitizeProjectId(String(req.params.projectId || "default_app"));
  await ensureProjectWorkspace(projectId);
  const wildcard = typeof req.params[0] === "string" ? req.params[0] : "index.html";
  const asset = resolvePreviewAsset(projectId, wildcard || "index.html");
  if (!asset) {
    res.status(404).type("text/plain").send("File not found in project workspace.");
    return;
  }
  res.setHeader("Cache-Control", "no-store, must-revalidate");
  res.setHeader("Content-Type", asset.contentType);
  res.sendFile(asset.filePath);
});

// ==================== LIVE APP BUILDER (AUTONOMOUS MULTI-FILE + COMMANDS + DEPLOY + WEB LOGIC) ====================

app.post("/api/code/stream", async (req: Request, res: Response) => {
  const { projectId: rawProjectId, prompt, history, currentCode, engineMode, thinkingMode, memories } =
    req.body ?? {};
  const safePrompt = typeof prompt === "string" ? prompt.trim().slice(0, 8000) : "";
  const safeCode = typeof currentCode === "string" ? currentCode.slice(0, 80000) : "";
  const projectId = sanitizeProjectId(typeof rawProjectId === "string" ? rawProjectId : "default_app");
  const previewUrl = `/sandbox-preview/${encodeURIComponent(projectId)}/`;
  const googleAuth = extractGoogleHeaderAuth(req);

  if (!safePrompt) {
    res.status(400).json({ error: "Enter a message or describe the app change you want to build." });
    return;
  }

  await ensureProjectWorkspace(projectId, safeCode || undefined);
  const projectSnapshot = await buildProjectContextSummary(projectId);
  const hasExistingCode =
    safeCode.trim().length > 100 || projectSnapshot.indexHtml.trim().length > 100;
  const isChatOnly =
    isConversationalBuilderMessage(safePrompt, hasExistingCode) &&
    !/\b(folder|directory|mkdir|file|run|command|terminal|npm|node|python|deploy|server)\b/i.test(
      safePrompt,
    );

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

    const todayIso = new Date().toISOString().slice(0, 10);
    const sources: Array<{ url: string; title?: string; domain?: string }> = [];
    const seenSourceUrls = new Set<string>();
    const activities: Array<{
      id: string;
      kind: "read_file" | "write_file" | "edit_file" | "mkdir" | "web_search" | "run_terminal" | "deploy";
      label: string;
      detail?: string;
      targetPath?: string;
      status: "running" | "done" | "error";
      sources?: Array<{ url: string; title?: string; domain?: string }>;
    }> = [];
    let todos: Array<{
      id: string;
      title: string;
      status: "pending" | "in_progress" | "done" | "failed";
    }> = [];

    const upsertActivity = (item: (typeof activities)[number]) => {
      const idx = activities.findIndex((a) => a.id === item.id);
      if (idx === -1) {
        activities.push(item);
      } else {
        activities[idx] = item;
      }
      sendEvent({ type: "activity", activity: item });
    };

    const emitTodos = () => {
      if (todos.length > 0) {
        sendEvent({ type: "todos", todos: todos.map((t) => ({ ...t })) });
      }
    };

    const setTodoStepStatus = (idx: number, status: "pending" | "in_progress" | "done" | "failed") => {
      if (idx >= 0 && idx < todos.length) {
        todos[idx].status = status;
        emitTodos();
      }
    };

    const performAgentWebSearch = async (query: string): Promise<string> => {
      const cleanQ = query.trim().slice(0, 160);
      if (!cleanQ) return "";
      const actId = `act_web_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
      upsertActivity({
        id: actId,
        kind: "web_search",
        label: `Searching web "${cleanQ}"`,
        detail: "Wait a minute, let me check...",
        status: "running",
      });
      sendEvent({ type: "web_search_start", query: cleanQ });
      sendEvent({ type: "status", message: `Wait a minute, let me check "${cleanQ}"...` });
      const results = await searchWebFree(cleanQ, 4).catch(() => []);
      if (results.length > 0) {
        for (const r of results) {
          if (!seenSourceUrls.has(r.url)) {
            seenSourceUrls.add(r.url);
            let domain = "";
            try {
              domain = new URL(r.url).hostname.replace(/^www\./i, "");
            } catch {
              domain = "";
            }
            sources.push({ url: r.url, title: r.title, domain });
          }
        }
        upsertActivity({
          id: actId,
          kind: "web_search",
          label: `Searched web "${cleanQ}"`,
          detail: `${sources.length} source${sources.length === 1 ? "" : "s"}`,
          status: "done",
          sources: [...sources],
        });
        sendEvent({ type: "web_sources", query: cleanQ, sources });
        return formatWebResultsForPrompt(cleanQ, results);
      }
      upsertActivity({
        id: actId,
        kind: "web_search",
        label: `Searched web "${cleanQ}"`,
        detail: "No results",
        status: "done",
      });
      sendEvent({ type: "web_sources", query: cleanQ, sources });
      return `[Web Search Results for "${cleanQ}"] No live results returned.`;
    };

    if (engineMode === "local" && !isLocalServerRunning()) {
      const reloaded = await ensurePrimaryModelReady().catch(() => null);
      if (!reloaded) {
        throw new Error(
          "Built-in Qwen3 1.7B GGUF model is still loading on startup. Retry in a few seconds.",
        );
      }
    }

    // 1) CONVERSATIONAL FOLLOW-UP MODE (e.g. "thank you", "explain app.js", "what files exist?")
    if (isChatOnly) {
      sendEvent({ type: "mode", mode: "chat" });
      const titleMatch = projectSnapshot.indexHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const appTitle = titleMatch ? titleMatch[1].trim() : "Current Live App";
      const chatSystem = buildSystemInstruction(
        memories,
        `IGORA App Builder Assistant (project: "${appTitle}"). Keep thinking brief (1 short sentence). Reply warmly and concisely in the user's language. Suggest 1–2 quick improvements if thanked. Do NOT dump full code unless asked.

FILES:
${projectSnapshot.treeText}

SNAPSHOT:
${projectSnapshot.keyFilesSnippet.slice(0, 2000)}`,
      );

      if (engineMode === "local") {
        const msgs: LocalChatMessage[] = [
          { role: "system", content: chatSystem },
          ...recentHistory,
          { role: "user", content: safePrompt },
        ];
        const result = await streamLocalCompletion({
          messages: msgs,
          thinkingMode: Boolean(thinkingMode),
          target: "primary",
          idSlot: 0,
          maxTokens: 500,
          temperature: 0.65,
          signal: controller.signal,
          onThinking: (t) => sendEvent({ type: "thinking", text: t }),
          onDelta: (d) => sendEvent({ type: "delta", text: d }),
        });
        sendEvent({
          type: "done",
          mode: "chat",
          sources,
          activities,
          todos,
          tree: projectSnapshot.tree,
          previewUrl,
          explanation:
            result.content.trim() ||
            "You're welcome! Let me know what you'd like to build or refine next.",
        });
        res.end();
        return;
      }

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
        sources,
        activities,
        todos,
        tree: projectSnapshot.tree,
        previewUrl,
        explanation: full.trim() || "You're welcome! Tell me what you'd like to adjust next.",
      });
      res.end();
      return;
    }

    // 2) AUTONOMOUS MULTI-FILE BUILD / COMMAND / DEPLOY MODE
    sendEvent({ type: "mode", mode: "build" });

    // Initialize live Google AI Studio-style checklist immediately
    let usingCustomTodos = false;
    todos = [
      { id: "step_plan", title: "Inspect workspace & plan changes", status: "in_progress" },
      { id: "step_edit", title: "Create & edit project files", status: "pending" },
      { id: "step_verify", title: "Verify code & run checks", status: "pending" },
      { id: "step_deploy", title: "Deploy live Dev Server", status: "pending" },
    ];
    emitTodos();

    // Show live file-read activity for existing key files inspected before editing
    if (projectSnapshot.indexHtml) {
      upsertActivity({
        id: `act_init_read_${Date.now()}`,
        kind: "read_file",
        label: "Read index.html",
        detail: `${projectSnapshot.indexHtml.length} B`,
        targetPath: "index.html",
        status: "done",
      });
    }

    // Agent-decided lightweight logic/reference web check (isolated idSlot: 1 so Slot 0 KV cache stays hot!)
    let webLogicBlock = "";
    if (engineMode === "local") {
      try {
        const decision = await callLocalCompletion({
          systemPrompt: `Date:${todayIso}. Need live web search ONLY for live facts/formulas/unknown APIs? UI/code/CSS/JS/files/commands=false. JSON {need_search,query}.`,
          userPrompt: safePrompt,
          maxTokens: 28,
          temperature: 0,
          thinkingMode: false,
          idSlot: 1,
          jsonSchema: {
            type: "object",
            properties: {
              need_search: { type: "boolean" },
              query: { type: "string" },
            },
            required: ["need_search", "query"],
            additionalProperties: false,
          },
        });
        const parsedDecision = JSON.parse(decision.content || "{}") as {
          need_search?: boolean;
          query?: string;
        };
        if (parsedDecision.need_search && typeof parsedDecision.query === "string" && parsedDecision.query.trim()) {
          const formatted = await performAgentWebSearch(parsedDecision.query);
          if (formatted) {
            webLogicBlock = `\nWeb Reference (${todayIso}):\n${formatted}\n`;
          }
        }
      } catch {
        // Non-fatal: continue directly with agent's built-in engineering knowledge
      }
    }

    const libraryBlock = await buildPersistentLibraryPromptBlock();

    const builderSystemPrompt = `IGORA App Builder Agent (${todayIso}). Live Dev Server: ${previewUrl}.
Keep thinking ultra-brief (2-3 short lines max) so builds start immediately.

WORKSPACE TOOLS (emit XML):
- Checklist: <todo>Step 1 | Step 2 | Step 3</todo>
- Read file: <read_file>src/app.js</read_file>
- Create folder: <mkdir>src/components</mkdir>
- Create/edit file: <write_file path="styles/main.css">/* css */</write_file>
- Run command (node, npm, python3, ls, grep, git): <run_terminal>node --check src/app.js</run_terminal>
- Web lookup (only if needed): <web_search>query</web_search>
- Deploy Dev Server: <deploy_dev_server>Ready</deploy_dev_server>

RULES:
- Organize clean multi-file apps (index.html with Tailwind CDN + ./styles/main.css + ./src/app.js).
- Clean, interactive UI, realistic data, zero alert()/prompt()/confirm().
- After tool tags, write a brief plain summary (no XML tags).
${libraryBlock ? `\n${libraryBlock}\n` : ""}${webLogicBlock}
PROJECT FILES:
${projectSnapshot.treeText}

KEY FILES:
${projectSnapshot.keyFilesSnippet.slice(0, 2800)}`;

    if (engineMode === "local") {
      const convo: LocalChatMessage[] = [
        { role: "system", content: builderSystemPrompt },
        ...recentHistory.slice(-4),
        { role: "user", content: safePrompt },
      ];

      let anyFilesWritten = false;
      let anyCommandsRun = false;
      let deployed = false;
      let latestWrittenJs: string[] = [];
      let totalVisibleSummary = "";
      let lastRawContent = "";

      for (let step = 0; step < 3; step++) {
        sendEvent({
          type: "status",
          message:
            step === 0
              ? thinkingMode
                ? "Planning architecture..."
                : "Building project files..."
              : "Continuing workspace updates...",
        });

        let stepVisible = "";
        const filter = createAgentToolStreamFilter(
          (chunk) => {
            if (chunk) {
              stepVisible += chunk;
              if (!/^\s*<!doctype\s+html/i.test(stepVisible) && !/^\s*<html[\s>]/i.test(stepVisible)) {
                sendEvent({ type: "delta", text: chunk });
              }
            }
          },
          (toolKind) => {
            if (toolKind === "read_file") {
              sendEvent({ type: "status", message: "Reading project file..." });
            } else if (toolKind === "mkdir") {
              if (!usingCustomTodos) {
                setTodoStepStatus(0, "done");
                setTodoStepStatus(1, "in_progress");
              }
              sendEvent({ type: "status", message: "Creating folder..." });
            } else if (toolKind === "write_file") {
              if (!usingCustomTodos) {
                setTodoStepStatus(0, "done");
                setTodoStepStatus(1, "in_progress");
              }
              sendEvent({ type: "status", message: "Editing project file..." });
            } else if (toolKind === "run_terminal") {
              if (!usingCustomTodos) {
                setTodoStepStatus(1, "done");
                setTodoStepStatus(2, "in_progress");
              }
              sendEvent({ type: "status", message: "Running project command..." });
            } else if (toolKind === "web_search") {
              sendEvent({ type: "status", message: "Wait a minute, let me check the web..." });
            } else if (toolKind === "deploy_dev_server") {
              if (!usingCustomTodos) {
                setTodoStepStatus(2, "done");
                setTodoStepStatus(3, "in_progress");
              }
              sendEvent({ type: "status", message: "Deploying live Dev Server..." });
            }
          },
          (toolKind, innerText) => {
            if (toolKind === "todo") {
              const customSteps = parseTodoItemsFromText(innerText);
              if (customSteps.length >= 2) {
                usingCustomTodos = true;
                todos = customSteps.map((title, idx) => ({
                  id: `todo_custom_${idx}_${Date.now()}`,
                  title,
                  status: idx === 0 ? "in_progress" : "pending",
                }));
                emitTodos();
              }
            } else if (toolKind === "todo_done" && todos.length > 0) {
              const doneNames = parseTodoItemsFromText(innerText).map((s) => s.toLowerCase());
              for (const item of todos) {
                if (doneNames.some((d) => item.title.toLowerCase().includes(d) || d.includes(item.title.toLowerCase()))) {
                  item.status = "done";
                }
              }
              const nextPending = todos.find((t) => t.status === "pending");
              if (nextPending && !todos.some((t) => t.status === "in_progress")) {
                nextPending.status = "in_progress";
              }
              emitTodos();
            }
          },
        );

        const turnResult = await streamLocalCompletion({
          messages: convo,
          thinkingMode: Boolean(thinkingMode),
          target: "primary",
          idSlot: 0,
          maxTokens: step === 0 ? 2000 : 1100,
          temperature: 0.25,
          signal: controller.signal,
          onThinking: (thought) => sendEvent({ type: "thinking", text: thought }),
          onDelta: (chunk) => filter.push(chunk),
        });

        lastRawContent = turnResult.content;
        const parsed = filter.flush();
        if (parsed.visibleText && !/<!doctype\s+html|<html[\s>]/i.test(parsed.visibleText)) {
          totalVisibleSummary = [totalVisibleSummary, parsed.visibleText].filter(Boolean).join("\n\n");
        }

        const observations: string[] = [];

        // 1. Read project files (<read_file>)
        for (const readPath of parsed.fileReads) {
          const actId = `act_read_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
          upsertActivity({
            id: actId,
            kind: "read_file",
            label: `Reading ${readPath}`,
            targetPath: readPath,
            status: "running",
          });
          try {
            const file = await readProjectFile(projectId, readPath);
            upsertActivity({
              id: actId,
              kind: "read_file",
              label: `Read ${file.path}`,
              detail: `${file.size} B`,
              targetPath: file.path,
              status: "done",
            });
            observations.push(`[File Content: ${file.path}]\n${file.content.slice(0, 3500)}`);
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : "Could not read file.";
            upsertActivity({
              id: actId,
              kind: "read_file",
              label: `Read ${readPath}`,
              detail: errMsg,
              targetPath: readPath,
              status: "error",
            });
            observations.push(`[File Read Error] ${readPath}: ${errMsg}`);
          }
        }

        // 2. Mid-build autonomous web searches (<web_search>)
        for (const q of parsed.webSearches) {
          const webRes = await performAgentWebSearch(q);
          observations.push(webRes);
        }

        // 3. Create folders (<mkdir>)
        for (const dir of parsed.foldersToCreate) {
          const actId = `act_mkdir_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
          try {
            const created = await createProjectFolder(projectId, dir);
            anyFilesWritten = true;
            upsertActivity({
              id: actId,
              kind: "mkdir",
              label: `Created folder ${created}/`,
              targetPath: created,
              status: "done",
            });
            sendEvent({
              type: "workspace_action",
              action: {
                id: actId,
                kind: "mkdir",
                path: created,
                detail: "Created folder",
              },
            });
            observations.push(`[Folder Created] ${created}/`);
          } catch (err) {
            upsertActivity({
              id: actId,
              kind: "mkdir",
              label: `Create folder ${dir}`,
              detail: (err as Error)?.message,
              status: "error",
            });
            observations.push(`[Folder Error] ${dir}: ${(err as Error)?.message}`);
          }
        }

        // 4. Write or edit files (<write_file path="...">)
        for (const fw of parsed.fileWrites) {
          const actId = `act_file_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
          try {
            const cleanContent = fw.content
              .replace(/^```[a-zA-Z]*\r?\n/, "")
              .replace(/\r?\n```\s*$/, "");
            const saved = await writeProjectFile(projectId, fw.path, cleanContent);
            anyFilesWritten = true;
            if (/\.m?js$/i.test(saved.path)) {
              latestWrittenJs.push(saved.path);
            }
            upsertActivity({
              id: actId,
              kind: saved.created ? "write_file" : "edit_file",
              label: saved.created ? `Created ${saved.path}` : `Edited ${saved.path}`,
              detail: `${saved.bytes} B`,
              targetPath: saved.path,
              status: "done",
            });
            sendEvent({
              type: "workspace_action",
              action: {
                id: actId,
                kind: "write_file",
                path: saved.path,
                detail: `${saved.created ? "Created" : "Edited"} · ${saved.bytes} B`,
              },
            });
            observations.push(`[File ${saved.created ? "Created" : "Edited"}] ${saved.path} (${saved.bytes} bytes)`);
          } catch (err) {
            upsertActivity({
              id: actId,
              kind: "edit_file",
              label: `Edit ${fw.path}`,
              detail: (err as Error)?.message,
              targetPath: fw.path,
              status: "error",
            });
            observations.push(`[File Write Error] ${fw.path}: ${(err as Error)?.message}`);
          }
        }

        if (anyFilesWritten && !usingCustomTodos) {
          setTodoStepStatus(0, "done");
          setTodoStepStatus(1, "done");
          setTodoStepStatus(2, "in_progress");
        }

        let allCommandsOk = true;
        // 5. Execute commands inside project workspace (<run_terminal>)
        for (const cmd of parsed.terminalCommands) {
          anyCommandsRun = true;
          const actId = `act_cmd_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
          upsertActivity({
            id: actId,
            kind: "run_terminal",
            label: `Running ${cmd}`,
            status: "running",
          });
          sendEvent({ type: "status", message: `Running: ${cmd}` });
          const execResult = await executeSandboxCommand(cmd, `apps/${projectId}`, googleAuth);
          if (!execResult.ok) allCommandsOk = false;
          upsertActivity({
            id: actId,
            kind: "run_terminal",
            label: `Ran ${execResult.command}`,
            detail: execResult.ok ? `exit 0 · ${execResult.durationMs}ms` : `exit ${execResult.exitCode ?? "err"}`,
            status: execResult.ok ? "done" : "error",
          });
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
          observations.push(
            [
              `$ ${execResult.command} (exit ${execResult.exitCode ?? "err"})`,
              execResult.stdout ? `STDOUT:\n${execResult.stdout.slice(0, 2500)}` : "",
              execResult.stderr ? `STDERR:\n${execResult.stderr.slice(0, 1200)}` : "",
              execResult.error ? `ERROR: ${execResult.error}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
          );
        }

        if (parsed.deployRequested) {
          deployed = true;
        }

        if (usingCustomTodos && todos.length > 0) {
          const activeIdx = todos.findIndex((t) => t.status === "in_progress");
          if (activeIdx !== -1 && activeIdx + 1 < todos.length) {
            todos[activeIdx].status = "done";
            todos[activeIdx + 1].status = "in_progress";
            emitTodos();
          }
        }

        // Refresh explorer tree live whenever files/folders/commands ran
        if (
          parsed.foldersToCreate.length > 0 ||
          parsed.fileWrites.length > 0 ||
          parsed.terminalCommands.length > 0
        ) {
          const liveTree = await listProjectTree(projectId);
          sendEvent({ type: "workspace_tree", tree: liveTree, previewUrl });
        }

        const alreadyDeployedCleanly =
          parsed.deployRequested &&
          allCommandsOk &&
          parsed.webSearches.length === 0 &&
          parsed.fileReads.length === 0;
        const needsFollowUp =
          !alreadyDeployedCleanly &&
          (parsed.fileReads.length > 0 ||
            parsed.webSearches.length > 0 ||
            (parsed.terminalCommands.length > 0 && (!allCommandsOk || !anyFilesWritten)) ||
            (parsed.foldersToCreate.length > 0 && parsed.fileWrites.length === 0));

        if (!needsFollowUp || step === 2) {
          break;
        }

        convo.push({ role: "assistant", content: turnResult.content });
        convo.push({
          role: "user",
          content: `[Workspace Results]\n${observations.join("\n\n")}\n\nContinue: create/edit files with <write_file path="...">, deploy with <deploy_dev_server>Ready</deploy_dev_server>, or write a brief final summary (no XML tags).`,
        });
      }

      // Smart Fallback: if model output a full raw HTML document without <write_file>, write it to index.html
      if (!anyFilesWritten && /<!doctype\s+html|<html[\s>]/i.test(lastRawContent)) {
        const extractedHtml = extractCleanHtmlDocument(lastRawContent, safePrompt);
        const saved = await writeProjectFile(projectId, "index.html", extractedHtml);
        anyFilesWritten = true;
        upsertActivity({
          id: `act_html_${Date.now()}`,
          kind: saved.created ? "write_file" : "edit_file",
          label: saved.created ? `Created ${saved.path}` : `Edited ${saved.path}`,
          detail: `${saved.bytes} B`,
          targetPath: saved.path,
          status: "done",
        });
        sendEvent({
          type: "workspace_action",
          action: {
            id: `act_${Date.now()}_html`,
            kind: "write_file",
            path: saved.path,
            detail: `${saved.bytes} B`,
          },
        });
      }

      // Automatic syntax check if JS files were written and no command was run yet
      if (latestWrittenJs.length > 0 && !anyCommandsRun) {
        const targetJs = latestWrittenJs[0];
        if (!usingCustomTodos) setTodoStepStatus(2, "in_progress");
        const actId = `act_chk_${Date.now()}`;
        upsertActivity({
          id: actId,
          kind: "run_terminal",
          label: `Checking ${targetJs}`,
          status: "running",
        });
        const checkRes = await executeSandboxCommand(`node --check ${targetJs}`, `apps/${projectId}`, googleAuth);
        upsertActivity({
          id: actId,
          kind: "run_terminal",
          label: `Ran node --check ${targetJs}`,
          detail: checkRes.ok ? `exit 0 · ${checkRes.durationMs}ms` : `exit ${checkRes.exitCode ?? "err"}`,
          status: checkRes.ok ? "done" : "error",
        });
        sendEvent({
          type: "tool_run",
          toolRun: {
            id: `run_${Date.now()}_chk`,
            command: checkRes.command,
            ok: checkRes.ok,
            exitCode: checkRes.exitCode,
            stdout: checkRes.stdout || (checkRes.ok ? "Syntax check passed (0 errors)." : ""),
            stderr: checkRes.stderr,
            error: checkRes.error,
            durationMs: checkRes.durationMs,
            cwd: checkRes.cwd,
          },
        });
      }

      const finalSnapshot = await buildProjectContextSummary(projectId);
      const finalHtml = finalSnapshot.indexHtml || safeCode;
      const titleMatch = finalHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const parsedTitle = titleMatch
        ? titleMatch[1].replace(/\s+/g, " ").trim().slice(0, 60)
        : safePrompt.slice(0, 42);

      if (anyFilesWritten || deployed) {
        upsertActivity({
          id: `act_deploy_${Date.now()}`,
          kind: "deploy",
          label: "Deployed live Dev Server",
          detail: parsedTitle,
          status: "done",
        });
        sendEvent({
          type: "workspace_action",
          action: {
            id: `act_${Date.now()}_deploy`,
            kind: "deploy",
            path: previewUrl,
            detail: "Dev Server live",
          },
        });
        sendEvent({
          type: "deploy",
          previewUrl,
          title: parsedTitle,
          tree: finalSnapshot.tree,
        });
        sendEvent({
          type: "code",
          html: finalHtml,
          title: parsedTitle,
          previewUrl,
          tree: finalSnapshot.tree,
        });
      } else {
        sendEvent({
          type: "workspace_tree",
          tree: finalSnapshot.tree,
          previewUrl,
        });
      }

      // Mark all todo checklist steps completed cleanly
      if (todos.length > 0) {
        todos = todos.map((t) => (t.status === "failed" ? t : { ...t, status: "done" }));
        emitTodos();
      }

      const finalExplanation =
        totalVisibleSummary.trim() ||
        (anyFilesWritten
          ? `Built & deployed **${parsedTitle}** to the live Dev Server. Click any file above to inspect it in **Code Explorer**, or ask for follow-up edits.`
          : `Completed your workspace request for **${parsedTitle}**.`);

      if (!totalVisibleSummary.trim()) {
        sendEvent({ type: "delta", text: finalExplanation });
      }

      sendEvent({
        type: "done",
        mode: "build",
        title: parsedTitle,
        html: finalHtml,
        previewUrl,
        tree: finalSnapshot.tree,
        sources,
        activities,
        todos,
        explanation: finalExplanation,
      });
      res.end();
      return;
    }

    // Cloud mode (multi-file structured output)
    sendEvent({ type: "status", message: "Generating multi-file workspace..." });
    const interaction = await ai.interactions.create({
      model: "gemini-helium",
      input: `${safePrompt}\n\nCurrent files:\n${projectSnapshot.treeText}`,
      system_instruction: `${builderSystemPrompt}\nReturn strict JSON with title, explanation, folders (string[]), and files ({path, content}[]).`,
      generation_config: { thinking_level: "medium" },
      tools: [{ type: "google_search" }],
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: {
            title: { type: "string" },
            explanation: { type: "string" },
            folders: { type: "array", items: { type: "string" } },
            files: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  path: { type: "string" },
                  content: { type: "string" },
                },
                required: ["path", "content"],
              },
            },
          },
          required: ["title", "explanation", "files"],
        },
      },
      store: false,
    });

    const parsed = JSON.parse(interaction.output_text?.trim() || "{}");
    if (Array.isArray(parsed.folders)) {
      for (const dir of parsed.folders.slice(0, 8)) {
        if (typeof dir === "string" && dir.trim()) {
          const created = await createProjectFolder(projectId, dir).catch(() => null);
          if (created) {
            sendEvent({
              type: "workspace_action",
              action: { id: `act_${Date.now()}_${created}`, kind: "mkdir", path: created, detail: "Created folder" },
            });
          }
        }
      }
    }
    if (Array.isArray(parsed.files)) {
      for (const f of parsed.files.slice(0, 10)) {
        if (typeof f?.path === "string" && typeof f?.content === "string") {
          const saved = await writeProjectFile(projectId, f.path, f.content).catch(() => null);
          if (saved) {
            sendEvent({
              type: "workspace_action",
              action: {
                id: `act_${Date.now()}_${saved.path}`,
                kind: "write_file",
                path: saved.path,
                detail: `${saved.bytes} bytes`,
              },
            });
          }
        }
      }
    }

    const cloudSnapshot = await buildProjectContextSummary(projectId);
    const finalHtml = cloudSnapshot.indexHtml || safeCode;
    const title = String(parsed.title || "IGORA Studio App").slice(0, 80);
    const explanation = String(parsed.explanation || `Built & deployed ${title} to the live Dev Server.`);
    sendEvent({ type: "deploy", previewUrl, title, tree: cloudSnapshot.tree });
    sendEvent({ type: "code", html: finalHtml, title, previewUrl, tree: cloudSnapshot.tree });
    sendEvent({ type: "delta", text: explanation });
    sendEvent({
      type: "done",
      mode: "build",
      title,
      html: finalHtml,
      previewUrl,
      tree: cloudSnapshot.tree,
      sources,
      explanation,
    });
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
