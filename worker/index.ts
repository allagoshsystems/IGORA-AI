// Cloudflare Worker entry for IGORA AI (workers.dev)
// - Serves the compiled Vite SPA & image assets via env.ASSETS
// - Proxies /api/* and /sandbox-preview/* to env.IGORA_BACKEND_URL when configured
// - Runs 100% free on Cloudflare Workers AI (env.AI) out of the box:
//   * Streaming Chat + Autonomous Agent Web Search + Vision (Llama 3.1 8B Fast + Llama 3.2 Vision / LLaVA)
//   * Live App Builder + Code Explorer (Qwen 2.5 Coder 32B / Llama 3.1 8B Fast)
//   * Email Studio, Web Research / Reader, and FLUX.1 Schnell Image Generation

interface AssetsBinding {
  fetch(request: Request | string): Promise<Response>;
}

interface AiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

interface Env {
  ASSETS: AssetsBinding;
  AI?: AiBinding;
  IGORA_BACKEND_URL?: string;
  GEMINI_API_KEY?: string;
}

interface ChatTurn {
  role: "system" | "user" | "assistant";
  content: string;
}

interface EdgeAttachment {
  name?: string;
  mimeType?: string;
  data?: string;
}

interface EdgeFileEntry {
  content: string;
  updatedAt: number;
}

const CF_TEXT_MODELS = [
  "@cf/meta/llama-3.1-8b-instruct-fast",
  "@cf/meta/llama-3.1-8b-instruct",
] as const;

const CF_CODER_MODELS = [
  "@cf/qwen/qwen2.5-coder-32b-instruct",
  "@cf/meta/llama-3.1-8b-instruct-fast",
] as const;

const CF_VISION_MODELS = [
  "@cf/meta/llama-3.2-11b-vision-instruct",
  "@cf/llava-hf/llava-1.5-7b-hf",
] as const;

const CF_IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";

const STARTER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <script src="https://cdn.tailwindcss.com"></script>
  <title>IGORA Edge Preview</title>
</head>
<body class="bg-slate-50 text-slate-900 min-h-screen flex items-center justify-center p-6">
  <main class="max-w-lg w-full bg-white border border-slate-200 rounded-2xl p-7 shadow-sm">
    <p class="text-xs font-semibold uppercase tracking-wider text-teal-700">IGORA AI · Cloudflare Workers AI</p>
    <h1 class="mt-2 text-2xl font-bold tracking-tight text-slate-900">App Builder Ready</h1>
    <p class="mt-2 text-sm leading-relaxed text-slate-600">
      Describe any app on the left to build and preview it live on Cloudflare Workers AI.
    </p>
  </main>
</body>
</html>`;

// Lightweight per-isolate workspace map for App Builder Code Explorer & live preview
const edgeWorkspaces = new Map<string, Map<string, EdgeFileEntry>>();

function getOrCreateWorkspace(projectId: string): Map<string, EdgeFileEntry> {
  const safeId = projectId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "edge_app";
  let files = edgeWorkspaces.get(safeId);
  if (!files) {
    files = new Map<string, EdgeFileEntry>();
    files.set("index.html", { content: STARTER_HTML, updatedAt: Date.now() });
    edgeWorkspaces.set(safeId, files);
    if (edgeWorkspaces.size > 24) {
      const oldestKey = edgeWorkspaces.keys().next().value;
      if (oldestKey) edgeWorkspaces.delete(oldestKey);
    }
  }
  return files;
}

function sanitizeRelativePath(raw: string): string {
  const cleaned = raw.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!cleaned || cleaned.includes("..")) return "";
  return cleaned.slice(0, 180);
}

interface TreeNode {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number;
  children?: TreeNode[];
}

function buildWorkspaceTree(files: Map<string, EdgeFileEntry>): TreeNode[] {
  const root: TreeNode[] = [];
  const dirMap = new Map<string, TreeNode>();

  const sortedPaths = Array.from(files.keys()).sort();
  for (const fullPath of sortedPaths) {
    const entry = files.get(fullPath);
    if (!entry) continue;
    const parts = fullPath.split("/").filter(Boolean);
    let currentList = root;
    let accum = "";

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      accum = accum ? `${accum}/${part}` : part;
      const isLast = i === parts.length - 1;
      if (isLast && part !== ".keep") {
        currentList.push({
          name: part,
          path: accum,
          type: "file",
          size: entry.content.length,
        });
      } else if (!isLast) {
        let dirNode = dirMap.get(accum);
        if (!dirNode) {
          dirNode = { name: part, path: accum, type: "directory", children: [] };
          dirMap.set(accum, dirNode);
          currentList.push(dirNode);
        }
        currentList = dirNode.children!;
      }
    }
  }

  return root;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function normalizeBackendBase(raw?: string): string {
  const trimmed = (raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

async function proxyToBackend(request: Request, backendBase: string): Promise<Response> {
  const incomingUrl = new URL(request.url);
  const targetUrl = `${backendBase}${incomingUrl.pathname}${incomingUrl.search}`;

  const headers = new Headers();
  for (const key of ["content-type", "accept", "authorization", "x-google-user-email"]) {
    const val = request.headers.get(key);
    if (val) headers.set(key, val);
  }

  const method = request.method.toUpperCase();
  const init: RequestInit = {
    method,
    headers,
    redirect: "follow",
  };
  if (method !== "GET" && method !== "HEAD") {
    init.body = request.body;
  }

  try {
    const upstream = await fetch(targetUrl, init);
    const outHeaders = new Headers(upstream.headers);
    outHeaders.set("Cache-Control", "no-store");
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  } catch (err) {
    return jsonResponse(
      {
        error: `Could not reach IGORA_BACKEND_URL (${backendBase}): ${(err as Error)?.message || "Connection failed."}`,
      },
      502,
    );
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function base64ToBytes(base64: string): number[] {
  const clean = base64.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Array<number>(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function base64ToUtf8(base64: string): string {
  const bytes = new Uint8Array(base64ToBytes(base64));
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function searchWebEdge(query: string, maxResults = 5): Promise<Array<{ title: string; url: string; snippet: string }>> {
  const clean = query.trim().slice(0, 180);
  if (!clean) return [];
  const results: Array<{ title: string; url: string; snippet: string }> = [];
  const seen = new Set<string>();

  try {
    const ddgRes = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(clean)}`, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; IGORA-AI-Edge/1.0)",
        Accept: "text/html",
      },
    });
    if (ddgRes.ok) {
      const html = await ddgRes.text();
      const blocks = html.split(/class="result__body"/i).slice(1);
      for (const block of blocks) {
        if (results.length >= maxResults) break;
        const linkMatch = block.match(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
        if (!linkMatch) continue;
        let rawHref = decodeHtmlEntities(linkMatch[1]);
        const uddgMatch = rawHref.match(/[?&]uddg=([^&]+)/i);
        if (uddgMatch) {
          try {
            rawHref = decodeURIComponent(uddgMatch[1]);
          } catch {
            // keep rawHref
          }
        }
        if (!/^https?:\/\//i.test(rawHref) || seen.has(rawHref)) continue;
        const title = decodeHtmlEntities(linkMatch[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
        const snipMatch = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
        const snippet = snipMatch
          ? decodeHtmlEntities(snipMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
          : "";
        seen.add(rawHref);
        results.push({ title: title || rawHref, url: rawHref, snippet });
      }
    }
  } catch {
    // fallback to Wikipedia
  }

  if (results.length < 2) {
    try {
      const wikiRes = await fetch(
        `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(clean)}&limit=${maxResults}&format=json`,
        { headers: { "User-Agent": "IGORA-AI-Edge/1.0" } },
      );
      if (wikiRes.ok) {
        const data = (await wikiRes.json()) as [string, string[], string[], string[]];
        const titles = Array.isArray(data?.[1]) ? data[1] : [];
        const descs = Array.isArray(data?.[2]) ? data[2] : [];
        const urls = Array.isArray(data?.[3]) ? data[3] : [];
        for (let i = 0; i < titles.length && results.length < maxResults; i++) {
          const u = urls[i];
          if (!u || seen.has(u)) continue;
          seen.add(u);
          results.push({ title: titles[i] || u, url: u, snippet: descs[i] || "" });
        }
      }
    } catch {
      // ignore
    }
  }

  return results;
}

function isBlockedEdgeHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "localhost" ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h.startsWith("10.") ||
    h.startsWith("192.168.") ||
    h.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

// ==================== CLOUDFLARE WORKERS AI HELPERS ====================

function extractTextFromAiResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const obj = result as Record<string, unknown>;
  if (typeof obj.response === "string") return obj.response;
  if (typeof obj.description === "string") return obj.description;
  const choices = obj.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0] as Record<string, unknown> | undefined;
    const msg = first?.message as Record<string, unknown> | undefined;
    if (typeof msg?.content === "string") return msg.content;
    const delta = first?.delta as Record<string, unknown> | undefined;
    if (typeof delta?.content === "string") return delta.content;
  }
  return "";
}

async function runWorkersAiText(
  ai: AiBinding,
  messages: ChatTurn[],
  maxTokens = 1024,
  models: readonly string[] = CF_TEXT_MODELS,
): Promise<{ text: string; model: string }> {
  let lastError: unknown = null;
  for (const model of models) {
    try {
      const result = await ai.run(model, {
        messages,
        max_tokens: maxTokens,
        temperature: 0.45,
      });
      const text = extractTextFromAiResult(result).trim();
      if (text) return { text, model };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Cloudflare Workers AI text inference failed.");
}

async function streamWorkersAiText(
  ai: AiBinding,
  messages: ChatTurn[],
  onDelta: (chunk: string) => void,
  maxTokens = 1600,
  models: readonly string[] = CF_TEXT_MODELS,
): Promise<{ fullText: string; model: string }> {
  let lastError: unknown = null;

  for (const model of models) {
    try {
      const result = await ai.run(model, {
        messages,
        stream: true,
        max_tokens: maxTokens,
        temperature: 0.5,
      });

      // Handle non-streaming object fallback if model returns JSON directly
      if (!(result instanceof ReadableStream)) {
        const directText = extractTextFromAiResult(result);
        if (directText) {
          onDelta(directText);
          return { fullText: directText, model };
        }
        continue;
      }

      const reader = result.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let fullText = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const parsed = JSON.parse(payload) as Record<string, unknown>;
            const token =
              typeof parsed.response === "string"
                ? parsed.response
                : extractTextFromAiResult(parsed);
            if (token) {
              fullText += token;
              onDelta(token);
            }
          } catch {
            // ignore partial SSE frames
          }
        }
      }

      if (buffer.trim().startsWith("data:")) {
        const payload = buffer.trim().slice(5).trim();
        if (payload && payload !== "[DONE]") {
          try {
            const parsed = JSON.parse(payload) as Record<string, unknown>;
            const token =
              typeof parsed.response === "string"
                ? parsed.response
                : extractTextFromAiResult(parsed);
            if (token) {
              fullText += token;
              onDelta(token);
            }
          } catch {
            // ignore
          }
        }
      }

      if (fullText) {
        return { fullText, model };
      }
    } catch (err) {
      lastError = err;
    }
  }

  // Final non-streaming fallback
  const fallback = await runWorkersAiText(ai, messages, maxTokens, models).catch((err) => {
    throw lastError instanceof Error ? lastError : err;
  });
  if (fallback.text) {
    onDelta(fallback.text);
  }
  return { fullText: fallback.text, model: fallback.model };
}

async function runWorkersAiVision(
  ai: AiBinding,
  base64Image: string,
  prompt: string,
): Promise<{ text: string; model: string }> {
  const bytes = base64ToBytes(base64Image);
  let lastError: unknown = null;

  for (const model of CF_VISION_MODELS) {
    try {
      const result = await ai.run(model, {
        image: bytes,
        prompt: prompt || "Describe this image clearly and accurately.",
        max_tokens: 768,
      });
      const text = extractTextFromAiResult(result).trim();
      if (text) return { text, model };
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Cloudflare Workers AI vision model could not analyze this image.");
}

async function runWorkersAiImage(
  ai: AiBinding,
  prompt: string,
  aspectRatio: string,
): Promise<{ mimeType: string; dataUrl: string }> {
  const dimensions: Record<string, { width: number; height: number }> = {
    "1:1": { width: 1024, height: 1024 },
    "16:9": { width: 1024, height: 576 },
    "9:16": { width: 576, height: 1024 },
    "4:3": { width: 1024, height: 768 },
    "3:4": { width: 768, height: 1024 },
    "3:2": { width: 1024, height: 688 },
    "2:3": { width: 688, height: 1024 },
  };
  const dims = dimensions[aspectRatio] || dimensions["1:1"];

  const result = await ai.run(CF_IMAGE_MODEL, {
    prompt,
    num_steps: 4,
    width: dims.width,
    height: dims.height,
  });

  if (result && typeof result === "object" && "image" in result && typeof (result as { image?: unknown }).image === "string") {
    const b64 = (result as { image: string }).image;
    return { mimeType: "image/jpeg", dataUrl: `data:image/jpeg;base64,${b64}` };
  }

  if (result instanceof Uint8Array) {
    return { mimeType: "image/png", dataUrl: `data:image/png;base64,${uint8ArrayToBase64(result)}` };
  }

  if (result instanceof ReadableStream) {
    const buf = new Uint8Array(await new Response(result).arrayBuffer());
    return { mimeType: "image/png", dataUrl: `data:image/png;base64,${uint8ArrayToBase64(buf)}` };
  }

  throw new Error("Cloudflare FLUX.1 Schnell returned an unexpected image format.");
}

// Autonomous agent web-search classifier (decides whether live web lookup is genuinely needed)
async function decideAgentWebSearch(
  ai: AiBinding,
  userMessage: string,
  todayIso: string,
): Promise<string | null> {
  const trimmed = userMessage.trim();
  if (!trimmed || trimmed.length < 6) return null;
  if (/^(hi|hello|hey|thanks|thank you|ok|okay|yo|good morning|good night|bye|sup)[\s!.?]*$/i.test(trimmed)) {
    return null;
  }

  try {
    const { text } = await runWorkersAiText(
      ai,
      [
        {
          role: "system",
          content: [
            `Today is ${todayIso}. You are deciding whether you need to search the live web to answer the user accurately.`,
            "Reply ONLY with either:",
            "- NO_SEARCH (for greetings, coding, math, writing, creative tasks, general stable knowledge, or when you are already confident)",
            "- SEARCH: <short 3-7 word search query> (ONLY when the question asks for live/recent news, current prices, weather, sports scores, releases after 2024, or facts you must verify online)",
          ].join("\n"),
        },
        { role: "user", content: trimmed.slice(0, 400) },
      ],
      40,
    );
    const match = text.match(/SEARCH:\s*(.+)/i);
    if (!match) return null;
    const query = match[1].replace(/["'`\n\r]/g, " ").replace(/\s+/g, " ").trim().slice(0, 110);
    return query.length >= 3 ? query : null;
  } catch {
    return null;
  }
}

async function callGeminiEdge(apiKey: string, systemInstruction: string, userPrompt: string): Promise<string> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    }),
  });
  if (!res.ok) {
    throw new Error(`Gemini edge API returned HTTP ${res.status}.`);
  }
  const json = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  return (
    json.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || "")
      .join("")
      .trim() || ""
  );
}

function createSseResponse(handler: (send: (payload: Record<string, unknown>) => void) => Promise<void>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (payload: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      };
      try {
        await handler(send);
      } catch (err) {
        send({ type: "error", error: (err as Error)?.message || "Cloudflare Worker error." });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

function isConversationalBuilderFollowUp(prompt: string, hasExistingCode: boolean): boolean {
  const p = prompt.trim().toLowerCase();
  if (!p) return true;
  if (/^(hi|hello|hey|thanks|thank you|thx|awesome|nice|great|cool|ok|okay|got it|good job)[\s!.,?]*$/i.test(p)) {
    return true;
  }
  if (
    hasExistingCode &&
    /^(why|how does|what does|can you explain|explain|where is)\b/i.test(p) &&
    !/\b(build|create|make|add|change|update|fix|redesign|style|replace|remove|generate)\b/i.test(p)
  ) {
    return true;
  }
  return false;
}

function buildMemoryContext(memories: unknown): string {
  if (!Array.isArray(memories) || memories.length === 0) return "";
  const lines = memories
    .slice(0, 10)
    .map((m) => (typeof m === "string" ? m : typeof (m as { content?: unknown })?.content === "string" ? (m as { content: string }).content : ""))
    .filter(Boolean);
  if (lines.length === 0) return "";
  return `\nUser saved notes/preferences:\n${lines.map((l) => `- ${l.slice(0, 220)}`).join("\n")}`;
}

function getEdgeSetupMessage(): string {
  return [
    "This app is running on **Cloudflare Workers (`workers.dev`)**.",
    "",
    "Enable the free **Workers AI** binding (`\"ai\": { \"binding\": \"AI\" }` in `wrangler.jsonc`) or connect `IGORA_BACKEND_URL` in Worker Settings -> Variables.",
  ].join("\n");
}

function formatSourceDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    // 1. If user explicitly configured IGORA_BACKEND_URL, transparently proxy all /api/* and /sandbox-preview/*
    const backendBase = normalizeBackendBase(env.IGORA_BACKEND_URL);
    if (backendBase && (pathname.startsWith("/api/") || pathname.startsWith("/sandbox-preview/"))) {
      return proxyToBackend(request, backendBase);
    }

    const hasWorkersAi = Boolean(env.AI);

    // 2. Built-in Cloudflare Workers AI + Edge API routes
    if (pathname === "/api/health" && method === "GET") {
      return jsonResponse({
        ok: true,
        runtime: hasWorkersAi ? "cloudflare-workers-ai" : "cloudflare-worker",
        hasGeminiKey: Boolean(env.GEMINI_API_KEY),
        localServerStatus: hasWorkersAi ? "running" : "stopped",
        loadedModelFile: hasWorkersAi ? "Cloudflare AI · Llama 3.1 8B Fast" : null,
        visionModelFile: hasWorkersAi ? "Cloudflare AI · Llama 3.2 Vision" : null,
        visionServerStatus: hasWorkersAi ? "running" : "stopped",
        dualLoaded: hasWorkersAi,
        visionReady: hasWorkersAi,
        thinkingReady: true,
      });
    }

    if (pathname === "/api/local/status" && method === "GET") {
      return jsonResponse({
        binaryReady: hasWorkersAi,
        serverStatus: hasWorkersAi ? "running" : "stopped",
        loadedModelFile: hasWorkersAi ? "Cloudflare AI · Llama 3.1 8B Fast" : null,
        visionModelFile: hasWorkersAi ? "Cloudflare AI · Llama 3.2 Vision" : null,
        visionServerStatus: hasWorkersAi ? "running" : "stopped",
        dualLoaded: hasWorkersAi,
        visionReady: hasWorkersAi,
        thinkingReady: hasWorkersAi,
        hasVisionModelDownloaded: hasWorkersAi,
        serverLastError: hasWorkersAi
          ? ""
          : "Workers AI binding is not active yet. Redeploy with wrangler.jsonc AI binding enabled.",
        download: {
          active: false,
          fileName: "",
          sourceUrl: "",
          downloadedBytes: 0,
          totalBytes: 0,
          status: "idle",
          message: hasWorkersAi ? "Powered by Cloudflare Workers AI (Free Global GPU Tier)" : "",
        },
        models: hasWorkersAi
          ? [
              {
                fileName: "Cloudflare AI · Llama 3.1 8B Fast",
                sizeBytes: 0,
                modifiedAt: Date.now(),
                isVision: false,
                protected: true,
              },
              {
                fileName: "Cloudflare AI · Llama 3.2 Vision",
                sizeBytes: 0,
                modifiedAt: Date.now(),
                isVision: true,
                protected: true,
              },
              {
                fileName: "Cloudflare AI · Qwen 2.5 Coder 32B",
                sizeBytes: 0,
                modifiedAt: Date.now(),
                isVision: false,
                protected: true,
              },
              {
                fileName: "Cloudflare AI · FLUX.1 Schnell",
                sizeBytes: 0,
                modifiedAt: Date.now(),
                isVision: true,
                protected: true,
              },
            ]
          : [],
        memory: {
          totalRamBytes: 0,
          availableRamBytes: 0,
          maxSafeModelBytes: 0,
          cpuCores: 1,
        },
        curated: [],
      });
    }

    if (pathname === "/api/library") {
      if (method === "GET") {
        return jsonResponse({ entries: [], sandboxFiles: [] });
      }
      if (method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { title?: string; category?: string; content?: string };
        return jsonResponse({
          entry: {
            id: `edge_${Date.now().toString(36)}`,
            title: String(body.title || body.content || "Saved Note").slice(0, 80),
            category: body.category || "Library",
            content: String(body.content || ""),
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        });
      }
    }

    if (pathname === "/api/tools/runtimes" && method === "GET") {
      return jsonResponse({
        runtimes: [
          {
            name: "cloudflare-workers-ai",
            installed: hasWorkersAi,
            path: "workers.dev",
            version: hasWorkersAi
              ? "Cloudflare Workers AI (Llama 3.1 8B Fast · Qwen 2.5 Coder 32B · Llama 3.2 Vision · FLUX.1)"
              : "Cloudflare Workers Edge Runtime",
          },
        ],
        sandboxFiles: [],
      });
    }

    if (pathname === "/api/web/search" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { query?: string };
      const query = typeof body.query === "string" ? body.query.trim() : "";
      if (!query) return jsonResponse({ error: "Enter a search query." }, 400);
      const results = await searchWebEdge(query, 6);
      return jsonResponse({ query, results });
    }

    if ((pathname === "/api/web/fetch" || pathname === "/api/scrape") && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { url?: string; summarize?: boolean };
      const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
      try {
        const parsed = new URL(rawUrl);
        if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || isBlockedEdgeHostname(parsed.hostname)) {
          return jsonResponse({ error: "Only public HTTP/HTTPS URLs are allowed." }, 400);
        }
        const fetched = await fetch(parsed.href, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; IGORA-AI-Edge/1.0)" },
        });
        if (!fetched.ok) {
          return jsonResponse({ error: `Target site returned HTTP ${fetched.status}.` }, 502);
        }
        const html = await fetched.text();
        const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim()) : parsed.hostname;
        const text = decodeHtmlEntities(
          html
            .replace(/<script[\s\S]*?<\/script>/gi, " ")
            .replace(/<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim(),
        ).slice(0, 18000);

        let summary = "";
        if (body.summarize && env.AI && text) {
          try {
            const res = await runWorkersAiText(
              env.AI,
              [
                { role: "system", content: "Summarize this webpage clearly in concise bullet points." },
                { role: "user", content: `Title: ${title}\nURL: ${parsed.href}\n\nContent:\n${text.slice(0, 6000)}` },
              ],
              420,
            );
            summary = res.text;
          } catch {
            summary = "";
          }
        }

        return jsonResponse({
          url: parsed.href,
          title,
          description: "",
          headings: [],
          links: [],
          text,
          summary,
          wordCount: text ? text.split(/\s+/).length : 0,
        });
      } catch (err) {
        return jsonResponse({ error: (err as Error)?.message || "Could not fetch URL." }, 400);
      }
    }

    if (pathname === "/api/web/answer" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { query?: string; pageText?: string; pageTitle?: string };
      const query = typeof body.query === "string" ? body.query.trim() : "";
      if (!query) return jsonResponse({ error: "Enter a question or query." }, 400);
      const results = await searchWebEdge(query, 5);
      const sources = results.map((r) => ({
        url: r.url,
        title: r.title,
        domain: formatSourceDomain(r.url),
      }));
      const context = results.map((r, i) => `[${i + 1}] ${r.title} (${r.url})\n${r.snippet}`).join("\n\n");
      const promptBlock = `Question: ${query}\n\n${body.pageText ? `Page (${body.pageTitle || ""}):\n${String(body.pageText).slice(0, 5000)}\n\n` : ""}Web results:\n${context}`;

      if (env.AI) {
        const { text: answer } = await runWorkersAiText(
          env.AI,
          [
            {
              role: "system",
              content:
                "You are IGORA AI web research assistant on Cloudflare Workers AI. Answer clearly, accurately, and concisely using the verified web results below.",
            },
            { role: "user", content: promptBlock },
          ],
          900,
        );
        return jsonResponse({ answer, sources });
      }

      if (env.GEMINI_API_KEY) {
        const answer = await callGeminiEdge(
          env.GEMINI_API_KEY,
          "You are IGORA AI web research assistant. Answer clearly and concisely using the verified web snippets below.",
          promptBlock,
        );
        return jsonResponse({ answer, sources });
      }

      const summary =
        results.length > 0
          ? results.map((r, i) => `${i + 1}. **${r.title}**\n   ${r.snippet || r.url}`).join("\n\n")
          : "No web results found for that query.";
      return jsonResponse({ answer: summary, sources });
    }

    // ==================== STREAMING CHAT + VISION + AGENT WEB SEARCH ====================
    if ((pathname === "/api/local/chat/stream" || pathname === "/api/chat/stream") && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        messages?: Array<{ role?: string; text?: string }>;
        attachments?: EdgeAttachment[];
        memories?: unknown;
      };
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 4) : [];
      const latestText =
        typeof messages[messages.length - 1]?.text === "string"
          ? messages[messages.length - 1].text!.trim()
          : "";

      return createSseResponse(async (send) => {
        // 1. Primary path: Free Cloudflare Workers AI (env.AI)
        if (env.AI) {
          const todayIso = new Date().toISOString().slice(0, 10);
          const activities: Array<Record<string, unknown>> = [];
          const sources: Array<{ url: string; title?: string; domain?: string }> = [];

          // Parse image & text attachments
          let firstImageBase64 = "";
          const textAttachments: string[] = [];
          for (const att of rawAttachments) {
            const mime = typeof att?.mimeType === "string" ? att.mimeType.toLowerCase() : "";
            const name = typeof att?.name === "string" ? att.name.slice(0, 120) : "file";
            const data = typeof att?.data === "string" ? att.data : "";
            if (!data) continue;
            if (!firstImageBase64 && (mime.startsWith("image/") || /\.(jpe?g|png|webp|gif)$/i.test(name))) {
              firstImageBase64 = data;
            } else if (mime.startsWith("text/") || mime === "application/json" || /\.(txt|md|json|ts|tsx|js|py|html|css|csv)$/i.test(name)) {
              try {
                const decoded = base64ToUtf8(data).slice(0, 14000);
                textAttachments.push(`Attached file "${name}":\n\`\`\`\n${decoded}\n\`\`\``);
              } catch {
                textAttachments.push(`[Attached file: ${name}]`);
              }
            }
          }

          // Vision route when user attached an image
          if (firstImageBase64) {
            send({ type: "meta", engineUsed: "Cloudflare AI · Llama 3.2 Vision" });
            const visionAct = {
              id: `act_vis_${Date.now()}`,
              kind: "vision",
              label: "Analyzing uploaded image",
              detail: "Cloudflare Workers AI Vision",
              status: "running",
            };
            activities.push(visionAct);
            send({ type: "activity", activity: visionAct });

            const visionPrompt = latestText || "Describe this image in clear detail and highlight any visible text.";
            const visionRes = await runWorkersAiVision(env.AI, firstImageBase64, visionPrompt);

            visionAct.status = "done";
            send({ type: "activity", activity: { ...visionAct } });
            send({ type: "delta", text: visionRes.text });
            send({
              type: "done",
              sources: [],
              activities,
              todos: [],
              engineUsed: `Cloudflare AI · ${visionRes.model.split("/").pop()}`,
              estimatedOutputTokens: Math.max(1, Math.ceil(visionRes.text.length / 4)),
            });
            return;
          }

          send({ type: "meta", engineUsed: "Cloudflare AI · Llama 3.1 8B Fast" });

          // Autonomous agent-decided web search (only searches when the agent itself decides live verification is needed)
          let webContext = "";
          if (latestText && textAttachments.length === 0) {
            const searchQuery = await decideAgentWebSearch(env.AI, latestText, todayIso);
            if (searchQuery) {
              const searchAct = {
                id: `act_web_${Date.now()}`,
                kind: "web_search",
                label: `Searched web: ${searchQuery}`,
                detail: "Verifying live information...",
                status: "running",
              };
              activities.push(searchAct);
              send({ type: "activity", activity: searchAct });
              send({ type: "web_search_start", query: searchQuery });

              const found = await searchWebEdge(searchQuery, 5);
              for (const item of found) {
                sources.push({
                  url: item.url,
                  title: item.title,
                  domain: formatSourceDomain(item.url),
                });
              }

              searchAct.status = "done";
              searchAct.detail = `${sources.length} source${sources.length === 1 ? "" : "s"} found`;
              send({ type: "activity", activity: { ...searchAct } });
              if (sources.length > 0) {
                send({ type: "web_sources", sources });
                webContext = found
                  .map((r, i) => `[${i + 1}] ${r.title} (${r.url})\n${r.snippet}`)
                  .join("\n\n");
              }
            }
          }

          const systemLines = [
            `You are IGORA AI, a fast, helpful, accurate AI assistant running on Cloudflare Workers AI. Today's date is ${todayIso}.`,
            "Reply naturally in the exact language the user writes in. Use clean Markdown formatting when helpful.",
            buildMemoryContext(body.memories),
          ].filter(Boolean);

          if (webContext) {
            systemLines.push(
              `\nVerified live web search findings you just checked:\n${webContext}\n\nUse these verified findings to give an up-to-date, accurate answer.`,
            );
          }

          const turnMessages: ChatTurn[] = [{ role: "system", content: systemLines.join("\n") }];
          const recent = messages.slice(-12);
          for (let i = 0; i < recent.length; i++) {
            const m = recent[i];
            const role = m.role === "assistant" ? "assistant" : "user";
            let content = typeof m.text === "string" ? m.text : "";
            if (i === recent.length - 1 && role === "user" && textAttachments.length > 0) {
              content = `${content}\n\n${textAttachments.join("\n\n")}`.trim();
            }
            if (content) {
              turnMessages.push({ role, content });
            }
          }

          const { fullText, model } = await streamWorkersAiText(
            env.AI,
            turnMessages,
            (delta) => send({ type: "delta", text: delta }),
            1600,
          );

          send({
            type: "done",
            sources,
            activities,
            todos: [],
            engineUsed: `Cloudflare AI · ${model.split("/").pop()}`,
            estimatedOutputTokens: Math.max(1, Math.ceil(fullText.length / 4)),
          });
          return;
        }

        // 2. Optional Gemini API key fallback
        if (env.GEMINI_API_KEY && latestText) {
          send({ type: "meta", engineUsed: "IGORA Edge (Cloudflare + Gemini)" });
          const transcript = messages
            .slice(-10)
            .map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.text || ""}`)
            .join("\n\n");
          const reply = await callGeminiEdge(
            env.GEMINI_API_KEY,
            "You are IGORA AI running on Cloudflare Workers Edge. Respond clearly, helpfully, and in the exact language used by the user.",
            transcript,
          );
          send({ type: "delta", text: reply || "No response generated." });
          send({
            type: "done",
            sources: [],
            activities: [],
            todos: [],
            engineUsed: "IGORA Edge (Cloudflare + Gemini)",
            estimatedOutputTokens: Math.max(1, Math.ceil(reply.length / 4)),
          });
          return;
        }

        const msg = getEdgeSetupMessage();
        send({ type: "meta", engineUsed: "Cloudflare Workers Edge" });
        send({ type: "delta", text: msg });
        send({
          type: "done",
          sources: [],
          activities: [],
          todos: [],
          engineUsed: "Cloudflare Workers Edge",
          estimatedOutputTokens: Math.ceil(msg.length / 4),
        });
      });
    }

    // ==================== LIVE APP BUILDER (CLOUDFLARE WORKERS AI) ====================
    if (pathname === "/api/code/stream" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        prompt?: string;
        currentCode?: string;
        projectId?: string;
      };
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      const projectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : "edge_app";
      const workspace = getOrCreateWorkspace(projectId);
      const existingHtml = (typeof body.currentCode === "string" && body.currentCode.trim()) || workspace.get("index.html")?.content || "";

      return createSseResponse(async (send) => {
        // Conversational follow-ups in App Builder (e.g. "thanks", "how does this work?")
        if (isConversationalBuilderFollowUp(prompt, Boolean(existingHtml))) {
          send({ type: "mode", mode: "chat" });
          if (env.AI) {
            const { fullText } = await streamWorkersAiText(
              env.AI,
              [
                {
                  role: "system",
                  content:
                    "You are IGORA AI App Builder assistant on Cloudflare Workers AI. Reply briefly and helpfully to the user's message without regenerating code.",
                },
                { role: "user", content: prompt || "Hello" },
              ],
              (delta) => send({ type: "delta", text: delta }),
              400,
            );
            send({ type: "done", mode: "chat", explanation: fullText });
            return;
          }
          const reply = "You're welcome! Tell me any feature or design change you'd like to build next.";
          send({ type: "delta", text: reply });
          send({ type: "done", mode: "chat", explanation: reply });
          return;
        }

        send({ type: "mode", mode: "build" });

        if (env.AI && prompt) {
          const todos = [
            { id: "cf_plan", title: "Analyze requirements & UI structure", status: "in_progress" },
            { id: "cf_code", title: "Generate interactive HTML & Tailwind app", status: "pending" },
            { id: "cf_preview", title: "Sync index.html & live preview", status: "pending" },
          ];
          send({ type: "todos", todos: [...todos] });

          const readAct = {
            id: `act_read_${Date.now()}`,
            kind: "read_file",
            label: "Read index.html",
            detail: `${existingHtml.length} B`,
            targetPath: "index.html",
            status: "done",
          };
          send({ type: "activity", activity: readAct });

          todos[0].status = "done";
          todos[1].status = "in_progress";
          send({ type: "todos", todos: todos.map((t) => ({ ...t })) });

          const { text: htmlRaw, model } = await runWorkersAiText(
            env.AI,
            [
              {
                role: "system",
                content: [
                  "You are an expert frontend engineer inside IGORA App Builder.",
                  "Output ONLY a single, complete, self-contained HTML5 document starting with <!doctype html>.",
                  'Include <script src="https://cdn.tailwindcss.com"></script> in <head> and write clean, modern, responsive UI with full working JavaScript interactivity inside <script>.',
                  "Do NOT wrap in markdown code fences and do NOT output any prose before or after the HTML.",
                ].join("\n"),
              },
              {
                role: "user",
                content: `Build or update this web app based on the user request.\n\nUser request:\n${prompt}\n\nCurrent index.html (for reference when updating):\n${existingHtml.slice(0, 6000)}`,
              },
            ],
            3200,
            CF_CODER_MODELS,
          );

          const extractedMatch = htmlRaw.match(/<!doctype\s+html[\s\S]*<\/html>|<html[\s\S]*<\/html>/i);
          const cleanHtml = (extractedMatch ? extractedMatch[0] : htmlRaw)
            .replace(/^```(?:html)?\s*/i, "")
            .replace(/```\s*$/i, "")
            .trim();
          const finalHtml = /<!doctype\s+html|<html[\s>]/i.test(cleanHtml) ? cleanHtml : STARTER_HTML;

          workspace.set("index.html", { content: finalHtml, updatedAt: Date.now() });

          todos[1].status = "done";
          todos[2].status = "done";
          send({ type: "todos", todos: todos.map((t) => ({ ...t })) });

          const writeAct = {
            id: `act_write_${Date.now()}`,
            kind: "write_file",
            label: "Updated index.html",
            detail: `${finalHtml.length} B · ${model.split("/").pop()}`,
            targetPath: "index.html",
            status: "done",
          };
          send({ type: "activity", activity: writeAct });

          const titleMatch = finalHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
          const appTitle = titleMatch ? decodeHtmlEntities(titleMatch[1].trim()).slice(0, 60) : prompt.slice(0, 48);

          send({ type: "code", html: finalHtml, title: appTitle });
          const summary = `Built **${appTitle}** on Cloudflare Workers AI (\`${model.split("/").pop()}\`) and updated \`index.html\` in the live preview.`;
          send({ type: "delta", text: summary });
          send({
            type: "done",
            mode: "build",
            html: finalHtml,
            title: appTitle,
            explanation: summary,
            activities: [readAct, writeAct],
            todos,
          });
          return;
        }

        if (env.GEMINI_API_KEY && prompt) {
          const htmlRaw = await callGeminiEdge(
            env.GEMINI_API_KEY,
            'Return a single complete, self-contained HTML5 document using Tailwind CSS CDN (<script src="https://cdn.tailwindcss.com"></script>) with full working interactivity. Return ONLY raw HTML starting with <!doctype html>.',
            `Build request: ${prompt}\n\nExisting HTML:\n${existingHtml.slice(0, 6000)}`,
          );
          const cleanHtml = htmlRaw.replace(/^```(?:html)?\s*/i, "").replace(/```\s*$/i, "").trim();
          const finalHtml = /<!doctype\s+html|<html[\s>]/i.test(cleanHtml) ? cleanHtml : STARTER_HTML;
          workspace.set("index.html", { content: finalHtml, updatedAt: Date.now() });
          send({ type: "code", html: finalHtml, title: prompt.slice(0, 48) });
          const summary = "Generated and updated the live preview on Cloudflare Edge.";
          send({ type: "delta", text: summary });
          send({ type: "done", mode: "build", html: finalHtml, title: prompt.slice(0, 48), explanation: summary });
          return;
        }

        const msg = getEdgeSetupMessage();
        send({ type: "delta", text: msg });
        send({ type: "done", mode: "chat", explanation: msg });
      });
    }

    // ==================== EMAIL STUDIO ====================
    if (pathname === "/api/email" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        mode?: string;
        prompt?: string;
        existingEmail?: string;
        tone?: string;
        length?: string;
        recipientRole?: string;
        quickAction?: string;
      };
      const safePrompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 8000) : "";
      const safeExisting = typeof body.existingEmail === "string" ? body.existingEmail.trim().slice(0, 12000) : "";
      if (!safePrompt && !safeExisting) {
        return jsonResponse({ error: "Describe the email you want to write or paste a draft to polish." }, 400);
      }

      const taskBlock = [
        `Mode: ${body.mode === "polish" ? "Polish and rewrite an existing draft" : body.mode === "reply" ? "Write a professional reply" : "Draft a new professional email"}`,
        `Tone: ${body.tone || "Executive"}`,
        `Length: ${body.length || "Standard"}`,
        body.recipientRole ? `Recipient role: ${body.recipientRole}` : "",
        body.quickAction ? `Adjustment: ${body.quickAction}` : "",
        safePrompt ? `Instructions:\n${safePrompt}` : "",
        safeExisting ? `Existing email:\n${safeExisting}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      const systemPrompt =
        'You are an executive communications writer. Return ONLY valid JSON with keys: {"subject": string, "greeting": string, "body": string, "signOff": string, "summary": string, "suggestedSubjects": string[]}. Match the exact language of the user prompt.';

      if (env.AI) {
        const { text: raw } = await runWorkersAiText(
          env.AI,
          [
            { role: "system", content: systemPrompt },
            { role: "user", content: taskBlock },
          ],
          1100,
        );
        try {
          const match = raw.match(/\{[\s\S]*\}/);
          if (match) {
            const parsed = JSON.parse(match[0]) as Record<string, unknown>;
            return jsonResponse({
              subject: String(parsed.subject || "Email Draft"),
              greeting: String(parsed.greeting || "Hello,"),
              body: String(parsed.body || raw),
              signOff: String(parsed.signOff || "Best regards,\n[Your Name]"),
              summary: String(parsed.summary || "Generated on Cloudflare Workers AI."),
              suggestedSubjects: Array.isArray(parsed.suggestedSubjects)
                ? parsed.suggestedSubjects.map(String).slice(0, 4)
                : [],
            });
          }
        } catch {
          // fallback below
        }
        return jsonResponse({
          subject: "Email Draft",
          greeting: "Hello,",
          body: raw,
          signOff: "Best regards,\n[Your Name]",
          summary: "Generated on Cloudflare Workers AI.",
          suggestedSubjects: [],
        });
      }

      if (env.GEMINI_API_KEY) {
        const raw = await callGeminiEdge(env.GEMINI_API_KEY, systemPrompt, taskBlock);
        try {
          const match = raw.match(/\{[\s\S]*\}/);
          if (match) return jsonResponse(JSON.parse(match[0]));
        } catch {
          // fallback below
        }
        return jsonResponse({
          subject: "Draft Email",
          greeting: "Hello,",
          body: raw,
          signOff: "Best regards,\n[Your Name]",
          summary: "Generated via Cloudflare Workers Edge.",
          suggestedSubjects: [],
        });
      }

      return jsonResponse({ error: getEdgeSetupMessage() }, 503);
    }

    // ==================== IMAGE STUDIO (CLOUDFLARE FLUX.1 SCHNELL) ====================
    if (pathname === "/api/image" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { prompt?: string; aspectRatio?: string };
      const safePrompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 1500) : "";
      if (!safePrompt) {
        return jsonResponse({ error: "Enter a prompt describing the image you want to create." }, 400);
      }
      if (!env.AI) {
        return jsonResponse({ error: getEdgeSetupMessage() }, 503);
      }
      try {
        const img = await runWorkersAiImage(env.AI, safePrompt, typeof body.aspectRatio === "string" ? body.aspectRatio : "1:1");
        return jsonResponse(img);
      } catch (err) {
        return jsonResponse({ error: (err as Error)?.message || "Image generation failed on Cloudflare Workers AI." }, 502);
      }
    }

    // ==================== CODE EXPLORER WORKSPACE ROUTES ====================
    const builderMatch = pathname.match(/^\/api\/builder\/projects\/([^/]+)\/(tree|file|folder|run)$/);
    if (builderMatch) {
      const projectId = decodeURIComponent(builderMatch[1]);
      const action = builderMatch[2];
      const workspace = getOrCreateWorkspace(projectId);

      if (action === "tree" && method === "GET") {
        return jsonResponse({
          projectId,
          tree: buildWorkspaceTree(workspace),
          previewUrl: `/sandbox-preview/${encodeURIComponent(projectId)}/`,
        });
      }

      if (action === "file" && method === "GET") {
        const rel = sanitizeRelativePath(url.searchParams.get("path") || "index.html") || "index.html";
        const found = workspace.get(rel);
        if (!found) {
          return jsonResponse({ error: `File "${rel}" not found.` }, 404);
        }
        return jsonResponse({ path: rel, content: found.content, size: found.content.length });
      }

      if (action === "file" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { path?: string; content?: string };
        const rel = sanitizeRelativePath(typeof body.path === "string" ? body.path : "");
        if (!rel) return jsonResponse({ error: "Invalid file path." }, 400);
        const content = typeof body.content === "string" ? body.content : "";
        workspace.set(rel, { content, updatedAt: Date.now() });
        return jsonResponse({
          ok: true,
          path: rel,
          size: content.length,
          tree: buildWorkspaceTree(workspace),
        });
      }

      if (action === "folder" && method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { path?: string };
        const rel = sanitizeRelativePath(typeof body.path === "string" ? body.path : "");
        if (!rel) return jsonResponse({ error: "Invalid folder path." }, 400);
        workspace.set(`${rel}/.keep`, { content: "", updatedAt: Date.now() });
        return jsonResponse({
          ok: true,
          path: rel,
          tree: buildWorkspaceTree(workspace),
        });
      }

      if (action === "run" && method === "POST") {
        return jsonResponse({
          ok: true,
          exitCode: 0,
          stdout: "Cloudflare Workers runs in a serverless edge isolate (no local bash shell). Live preview updates automatically from index.html.",
          stderr: "",
          previewUrl: `/sandbox-preview/${encodeURIComponent(projectId)}/`,
        });
      }
    }

    if (pathname.startsWith("/sandbox-preview/")) {
      const previewMatch = pathname.match(/^\/sandbox-preview\/([^/]+)\/?(.*)$/);
      const projectId = previewMatch ? decodeURIComponent(previewMatch[1]) : "edge_app";
      const subPath = previewMatch && previewMatch[2] ? sanitizeRelativePath(previewMatch[2]) : "index.html";
      const workspace = getOrCreateWorkspace(projectId);
      const file = workspace.get(subPath) || workspace.get("index.html");
      const content = file?.content || STARTER_HTML;
      const contentType = subPath.endsWith(".css")
        ? "text/css; charset=utf-8"
        : subPath.endsWith(".js")
          ? "application/javascript; charset=utf-8"
          : subPath.endsWith(".json")
            ? "application/json; charset=utf-8"
            : "text/html; charset=utf-8";
      return new Response(content, {
        status: 200,
        headers: { "Content-Type": contentType, "Cache-Control": "no-store" },
      });
    }

    if (pathname.startsWith("/api/")) {
      return jsonResponse(
        {
          error:
            "This endpoint requires the self-hosted IGORA Node backend. Set IGORA_BACKEND_URL in Cloudflare Worker Variables to proxy it.",
        },
        503,
      );
    }

    // 3. Serve static Vite bundle + images + SPA fallback cleanly from Cloudflare Assets
    return env.ASSETS.fetch(request);
  },
};
