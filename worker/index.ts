// Cloudflare Worker entry for IGORA AI (workers.dev)
// - Serves the compiled Vite SPA & image assets via env.ASSETS
// - Proxies /api/* and /sandbox-preview/* to env.IGORA_BACKEND_URL when configured
// - Runs IGORA AI natively on Cloudflare Workers AI (env.AI) with zero API keys:
//   * Authentic IGORA AI Identity (Mashariq Allagosh Systems)
//   * Qwen3 Reasoning Engine (@cf/qwen/qwen3-30b-a3b-fp8) with live <think> streaming
//   * Bulletproof Multi-Source Live Web Search (Google News RSS, Wikipedia Query, DDG Lite/API, Open-Meteo Weather, HN Algolia)
//   * Autonomous Agent Web Search ("Wait a minute, let me check..." + source icons)
//   * Live App Builder + Code Explorer, Vision, Email Studio, Web Reader, and FLUX.1 Schnell Image Generation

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

interface EdgeSearchResult {
  title: string;
  url: string;
  snippet: string;
  domain: string;
}

// Primary IGORA Qwen3 Neural Core models on Cloudflare Workers AI
const IGORA_REASONING_MODELS = [
  "@cf/qwen/qwen3-30b-a3b-fp8",
  "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b",
  "@cf/qwen/qwq-32b",
  "@cf/meta/llama-3.1-8b-instruct-fast",
] as const;

const IGORA_FAST_MODELS = [
  "@cf/qwen/qwen3-30b-a3b-fp8",
  "@cf/meta/llama-3.1-8b-instruct-fast",
  "@cf/meta/llama-3.1-8b-instruct",
] as const;

const IGORA_CODER_MODELS = [
  "@cf/qwen/qwen2.5-coder-32b-instruct",
  "@cf/qwen/qwen3-30b-a3b-fp8",
  "@cf/meta/llama-3.1-8b-instruct-fast",
] as const;

const IGORA_VISION_MODELS = [
  "@cf/meta/llama-3.2-11b-vision-instruct",
  "@cf/llava-hf/llava-1.5-7b-hf",
] as const;

const IGORA_IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";

function friendlyModelLabel(modelId: string): string {
  if (modelId.includes("qwen3")) return "IGORA Qwen3-30B-A3B";
  if (modelId.includes("deepseek-r1")) return "IGORA Qwen-R1-32B";
  if (modelId.includes("qwq")) return "IGORA QwQ-32B";
  if (modelId.includes("qwen2.5-coder")) return "IGORA Qwen2.5-Coder-32B";
  if (modelId.includes("vision") || modelId.includes("llava")) return "IGORA Vision Core";
  return "IGORA Neural Core";
}

const STARTER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <script src="https://cdn.tailwindcss.com"></script>
  <title>IGORA Studio Preview</title>
</head>
<body class="bg-slate-50 text-slate-900 min-h-screen flex items-center justify-center p-6">
  <main class="max-w-lg w-full bg-white border border-slate-200 rounded-2xl p-7 shadow-sm">
    <p class="text-xs font-semibold uppercase tracking-wider text-teal-700">IGORA AI · Mashariq Allagosh Systems</p>
    <h1 class="mt-2 text-2xl font-bold tracking-tight text-slate-900">App Builder Ready</h1>
    <p class="mt-2 text-sm leading-relaxed text-slate-600">
      Describe any app on the left to build and preview it live right here.
    </p>
  </main>
</body>
</html>`;

// ==================== IGORA AI IDENTITY SYSTEM MESSAGE ====================

function buildIgoraSystemMessage(memories: unknown, extra?: string): string {
  const memList = Array.isArray(memories)
    ? memories
        .map((m) =>
          typeof m === "string"
            ? m.trim()
            : typeof (m as { content?: unknown })?.content === "string"
              ? (m as { content: string }).content.trim()
              : "",
        )
        .filter((m) => m.length > 0)
        .slice(0, 30)
        .map((m, idx) => `${idx + 1}. ${m}`)
    : [];

  const todayIso = new Date().toISOString().slice(0, 10);

  const parts = [
    "You are IGORA AI, an intelligent, practical, multilingual AI assistant created by Mashariq Allagosh Systems.",
    "STRICT IDENTITY RULE: Your name is IGORA AI, created by Mashariq Allagosh Systems, powered by the IGORA Qwen3 Neural Core. NEVER say you are Llama, Meta AI, OpenAI, ChatGPT, Claude, Gemini, Alibaba Cloud, or a generic Cloudflare endpoint. If asked who you are, who created you, or what model you are, clearly introduce yourself as IGORA AI, created by Mashariq Allagosh Systems.",
    `Today's date is ${todayIso}. Always detect and reply fluently in the exact language the user writes in (English, Arabic, Urdu, Hindi, Spanish, French, German, Chinese, Japanese, or any other language) unless explicitly asked to translate.`,
    "Respond clearly, accurately, and directly in well-structured Markdown. Use clean code blocks with language identifiers when providing code.",
    "You are capable across live web research & verification, deep step-by-step reasoning, professional email drafting, software engineering & live app building, document analysis, and image interpretation.",
  ];

  if (memList.length > 0) {
    parts.push(`Persistent User Memory (always respect and apply these facts when relevant):\n${memList.join("\n")}`);
  }
  if (extra) {
    parts.push(extra);
  }
  return parts.join("\n\n");
}

// ==================== WORKSPACE FILE MAP FOR CODE EXPLORER ====================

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

// ==================== UTILITIES ====================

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
  const init: RequestInit = { method, headers, redirect: "follow" };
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
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function stripHtmlTags(input: string): string {
  return decodeHtmlEntities(input).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function formatSourceDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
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

function stripThinkTags(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<\/?think>/gi, "").trim();
}

function extractExplicitRememberRequest(text: string): string {
  const match = text.match(/^(?:please\s+)?(?:remember\s+(?:that\s+)?|save\s+to\s+(?:memory|library)\s*:?\s*)(.+)$/i);
  if (!match) return "";
  const fact = match[1].trim().replace(/[.!?]+$/, "");
  return fact.length >= 4 && fact.length <= 240 ? fact : "";
}

// ==================== MULTI-SOURCE CLOUDFLARE-PROOF LIVE WEB SEARCH ====================

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 4500): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWeatherIfApplicable(query: string): Promise<EdgeSearchResult[]> {
  const weatherMatch = query.match(/(?:weather|temperature|forecast|rain|climate)\s+(?:in|at|for|of)?\s*([a-zA-Z\s,-]{2,40})/i);
  if (!weatherMatch) return [];
  const city = weatherMatch[1].replace(/\b(today|now|tomorrow|currently|right now|this week)\b/gi, "").trim();
  if (city.length < 2) return [];

  try {
    const geoRes = await fetchWithTimeout(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`,
    );
    if (!geoRes.ok) return [];
    const geo = (await geoRes.json()) as {
      results?: Array<{ name: string; country?: string; latitude: number; longitude: number }>;
    };
    const loc = geo.results?.[0];
    if (!loc) return [];

    const wxRes = await fetchWithTimeout(
      `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=2`,
    );
    if (!wxRes.ok) return [];
    const wx = (await wxRes.json()) as {
      current?: {
        temperature_2m?: number;
        apparent_temperature?: number;
        relative_humidity_2m?: number;
        wind_speed_10m?: number;
        weather_code?: number;
      };
      daily?: { temperature_2m_max?: number[]; temperature_2m_min?: number[] };
    };
    const cur = wx.current;
    if (!cur) return [];
    const wxCodes: Record<number, string> = {
      0: "Clear sky",
      1: "Mainly clear",
      2: "Partly cloudy",
      3: "Overcast",
      45: "Fog",
      48: "Depositing rime fog",
      51: "Light drizzle",
      53: "Moderate drizzle",
      61: "Slight rain",
      63: "Moderate rain",
      65: "Heavy rain",
      71: "Slight snow",
      80: "Rain showers",
      95: "Thunderstorm",
    };
    const cond = wxCodes[cur.weather_code ?? -1] || "Live conditions";
    const place = loc.country ? `${loc.name}, ${loc.country}` : loc.name;
    const hi = wx.daily?.temperature_2m_max?.[0];
    const lo = wx.daily?.temperature_2m_min?.[0];
    const snippet = `Live weather in ${place}: ${cur.temperature_2m}°C (${cond}), feels like ${cur.apparent_temperature}°C, humidity ${cur.relative_humidity_2m}%, wind ${cur.wind_speed_10m} km/h.${hi !== undefined && lo !== undefined ? ` Today's range: ${lo}°C to ${hi}°C.` : ""}`;
    return [
      {
        title: `Live Weather — ${place}`,
        url: `https://open-meteo.com/`,
        snippet,
        domain: "open-meteo.com",
      },
    ];
  } catch {
    return [];
  }
}

async function searchGoogleNewsRss(query: string, limit = 5): Promise<EdgeSearchResult[]> {
  try {
    const res = await fetchWithTimeout(
      `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`,
      {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; IGORA-AI/2.0)",
          Accept: "application/rss+xml, application/xml, text/xml",
        },
      },
    );
    if (!res.ok) return [];
    const xml = await res.text();
    const items = xml.split(/<item>/i).slice(1);
    const out: EdgeSearchResult[] = [];
    for (const item of items) {
      if (out.length >= limit) break;
      const titleMatch = item.match(/<title>([\s\S]*?)<\/title>/i);
      const linkMatch = item.match(/<link>([\s\S]*?)<\/link>/i);
      const pubMatch = item.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
      const descMatch = item.match(/<description>([\s\S]*?)<\/description>/i);
      const sourceMatch = item.match(/<source[^>]*url="([^"]+)"[^>]*>([\s\S]*?)<\/source>/i);

      const title = titleMatch ? stripHtmlTags(titleMatch[1]) : "";
      const link = linkMatch ? stripHtmlTags(linkMatch[1]) : "";
      const sourceUrl = sourceMatch ? decodeHtmlEntities(sourceMatch[1]) : "";
      const sourceName = sourceMatch ? stripHtmlTags(sourceMatch[2]) : "";
      const pubDate = pubMatch ? stripHtmlTags(pubMatch[1]) : "";
      const desc = descMatch ? stripHtmlTags(descMatch[1]) : "";

      const finalUrl = /^https?:\/\//i.test(link) ? link : sourceUrl;
      if (!title || !finalUrl) continue;
      const domain = formatSourceDomain(sourceUrl || finalUrl) || "news.google.com";
      const snippetParts = [sourceName, pubDate, desc].filter(Boolean);
      out.push({
        title,
        url: finalUrl,
        snippet: snippetParts.join(" · ").slice(0, 320),
        domain,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function searchWikipediaQuery(query: string, limit = 4): Promise<EdgeSearchResult[]> {
  try {
    const res = await fetchWithTimeout(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&utf8=&format=json&srlimit=${limit}`,
      {
        headers: {
          "User-Agent": "IGORA-AI/2.0 (Mashariq Allagosh Systems)",
          Accept: "application/json",
        },
      },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      query?: { search?: Array<{ title?: string; snippet?: string; pageid?: number }> };
    };
    const rows = data.query?.search ?? [];
    return rows
      .filter((r) => r.title)
      .map((r) => {
        const title = String(r.title);
        const slug = encodeURIComponent(title.replace(/\s+/g, "_"));
        return {
          title,
          url: `https://en.wikipedia.org/wiki/${slug}`,
          snippet: stripHtmlTags(String(r.snippet || "")),
          domain: "en.wikipedia.org",
        };
      });
  } catch {
    return [];
  }
}

async function searchDuckDuckGoLite(query: string, limit = 5): Promise<EdgeSearchResult[]> {
  const out: EdgeSearchResult[] = [];
  const seen = new Set<string>();

  // 1. DuckDuckGo Instant Answer JSON API (never CAPTCHA-blocked)
  try {
    const apiRes = await fetchWithTimeout(
      `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`,
      { headers: { "User-Agent": "IGORA-AI/2.0", Accept: "application/json" } },
      3500,
    );
    if (apiRes.ok) {
      const json = (await apiRes.json()) as {
        Heading?: string;
        AbstractText?: string;
        AbstractURL?: string;
        RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
      };
      if (json.AbstractText && json.AbstractURL && /^https?:\/\//i.test(json.AbstractURL)) {
        seen.add(json.AbstractURL);
        out.push({
          title: json.Heading || query,
          url: json.AbstractURL,
          snippet: json.AbstractText.slice(0, 320),
          domain: formatSourceDomain(json.AbstractURL),
        });
      }
      for (const topic of json.RelatedTopics ?? []) {
        if (out.length >= limit) break;
        if (topic?.FirstURL && topic?.Text && /^https?:\/\//i.test(topic.FirstURL) && !seen.has(topic.FirstURL)) {
          seen.add(topic.FirstURL);
          out.push({
            title: topic.Text.split(" - ")[0].slice(0, 90),
            url: topic.FirstURL,
            snippet: topic.Text.slice(0, 260),
            domain: formatSourceDomain(topic.FirstURL),
          });
        }
      }
    }
  } catch {
    // ignore
  }

  // 2. DuckDuckGo Lite HTML (lighter & more resilient on edge)
  if (out.length < 3) {
    try {
      const liteRes = await fetchWithTimeout(
        `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`,
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            Accept: "text/html",
          },
        },
        3800,
      );
      if (liteRes.ok) {
        const html = await liteRes.text();
        const linkRegex = /<a[^>]+class=['"]result-link['"][^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi;
        const snippetRegex = /<td[^>]+class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi;
        const snippets: string[] = [];
        let sm: RegExpExecArray | null;
        while ((sm = snippetRegex.exec(html)) !== null) {
          snippets.push(stripHtmlTags(sm[1]));
        }
        let lm: RegExpExecArray | null;
        let idx = 0;
        while ((lm = linkRegex.exec(html)) !== null && out.length < limit) {
          let href = decodeHtmlEntities(lm[1]);
          const uddg = href.match(/[?&]uddg=([^&]+)/i);
          if (uddg) {
            try {
              href = decodeURIComponent(uddg[1]);
            } catch {
              // keep href
            }
          }
          const title = stripHtmlTags(lm[2]);
          const snippet = snippets[idx] || "";
          idx++;
          if (!/^https?:\/\//i.test(href) || seen.has(href)) continue;
          seen.add(href);
          out.push({
            title: title || href,
            url: href,
            snippet: snippet.slice(0, 300),
            domain: formatSourceDomain(href),
          });
        }
      }
    } catch {
      // ignore
    }
  }

  return out;
}

async function searchHackerNewsAlgolia(query: string, limit = 3): Promise<EdgeSearchResult[]> {
  try {
    const res = await fetchWithTimeout(
      `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=${limit}`,
      { headers: { "User-Agent": "IGORA-AI/2.0", Accept: "application/json" } },
      3500,
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      hits?: Array<{ title?: string; url?: string; objectID?: string; created_at?: string; points?: number }>;
    };
    const out: EdgeSearchResult[] = [];
    for (const h of data.hits ?? []) {
      const targetUrl = h.url || (h.objectID ? `https://news.ycombinator.com/item?id=${h.objectID}` : "");
      if (!h.title || !targetUrl) continue;
      const dateStr = h.created_at ? h.created_at.slice(0, 10) : "";
      out.push({
        title: h.title,
        url: targetUrl,
        snippet: `${dateStr ? `${dateStr} · ` : ""}Community discussion (${h.points ?? 0} pts)`.trim(),
        domain: formatSourceDomain(targetUrl),
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function searchWebEdge(query: string, maxResults = 6): Promise<EdgeSearchResult[]> {
  const clean = query.trim().slice(0, 180);
  if (!clean) return [];

  const [weatherRes, newsRes, ddgRes, wikiRes, hnRes] = await Promise.allSettled([
    fetchWeatherIfApplicable(clean),
    searchGoogleNewsRss(clean, 4),
    searchDuckDuckGoLite(clean, 4),
    searchWikipediaQuery(clean, 3),
    searchHackerNewsAlgolia(clean, 2),
  ]);

  const combined: EdgeSearchResult[] = [];
  const seen = new Set<string>();
  const addBatch = (res: PromiseSettledResult<EdgeSearchResult[]>) => {
    if (res.status !== "fulfilled") return;
    for (const item of res.value) {
      if (combined.length >= maxResults) break;
      const key = item.url.replace(/\/+$/, "").toLowerCase();
      if (!item.url || seen.has(key)) continue;
      seen.add(key);
      combined.push(item);
    }
  };

  // Prioritize live weather -> DDG organic -> Google News -> Wikipedia -> HN
  addBatch(weatherRes);
  addBatch(ddgRes);
  addBatch(newsRes);
  addBatch(wikiRes);
  addBatch(hnRes);

  return combined.slice(0, maxResults);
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

// ==================== STREAMING <think> + REASONING PARSER ====================

function createThinkStreamParser(
  thinkingEnabled: boolean,
  onThinking: (chunk: string) => void,
  onText: (chunk: string) => void,
) {
  let inThink = false;
  let pending = "";

  const pushText = (chunk: string) => {
    if (!chunk) return;
    pending += chunk;

    while (pending.length > 0) {
      if (!inThink) {
        const lower = pending.toLowerCase();
        const openIdx = lower.indexOf("<think>");
        if (openIdx !== -1) {
          const before = pending.slice(0, openIdx);
          if (before) onText(before);
          pending = pending.slice(openIdx + 7);
          inThink = true;
          continue;
        }
        // Hold back potential partial "<think>" prefix at the tail
        const lastLt = pending.lastIndexOf("<");
        if (lastLt !== -1 && pending.length - lastLt < 7 && "<think>".startsWith(lower.slice(lastLt))) {
          const safe = pending.slice(0, lastLt);
          if (safe) onText(safe);
          pending = pending.slice(lastLt);
          break;
        }
        onText(pending);
        pending = "";
      } else {
        const lower = pending.toLowerCase();
        const closeIdx = lower.indexOf("</think>");
        if (closeIdx !== -1) {
          const thought = pending.slice(0, closeIdx);
          if (thought && thinkingEnabled) onThinking(thought);
          pending = pending.slice(closeIdx + 8);
          // Trim immediate leading newline after </think>
          pending = pending.replace(/^\s+/, (m) => (m.includes("\n") ? "" : m));
          inThink = false;
          continue;
        }
        const lastLt = pending.lastIndexOf("<");
        if (lastLt !== -1 && pending.length - lastLt < 8 && "</think>".startsWith(lower.slice(lastLt))) {
          const safe = pending.slice(0, lastLt);
          if (safe && thinkingEnabled) onThinking(safe);
          pending = pending.slice(lastLt);
          break;
        }
        if (thinkingEnabled) onThinking(pending);
        pending = "";
      }
    }
  };

  const flush = () => {
    if (!pending) return;
    if (inThink) {
      if (thinkingEnabled) onThinking(pending);
    } else {
      onText(pending);
    }
    pending = "";
  };

  return { pushText, flush };
}

// ==================== CLOUDFLARE WORKERS AI (QWEN3 CORE) HELPERS ====================

function extractTextAndReasoning(result: unknown): { text: string; reasoning: string } {
  if (typeof result === "string") return { text: result, reasoning: "" };
  if (!result || typeof result !== "object") return { text: "", reasoning: "" };
  const obj = result as Record<string, unknown>;

  let text = "";
  let reasoning = "";

  if (typeof obj.response === "string") text = obj.response;
  if (typeof obj.description === "string" && !text) text = obj.description;
  if (typeof obj.reasoning_content === "string") reasoning = obj.reasoning_content;
  if (typeof obj.reasoning === "string" && !reasoning) reasoning = obj.reasoning;

  const choices = obj.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0] as Record<string, unknown> | undefined;
    const msg = (first?.message || first?.delta) as Record<string, unknown> | undefined;
    if (msg) {
      if (typeof msg.content === "string") text = msg.content;
      if (typeof msg.reasoning_content === "string") reasoning = msg.reasoning_content;
      else if (typeof msg.reasoning === "string") reasoning = msg.reasoning;
    }
  }

  return { text, reasoning };
}

async function runWorkersAiText(
  ai: AiBinding,
  messages: ChatTurn[],
  maxTokens = 1024,
  models: readonly string[] = IGORA_FAST_MODELS,
  temperature = 0.4,
): Promise<{ text: string; reasoning: string; model: string }> {
  let lastError: unknown = null;
  for (const model of models) {
    try {
      const result = await ai.run(model, {
        messages,
        max_tokens: maxTokens,
        temperature,
      });
      const extracted = extractTextAndReasoning(result);
      let finalText = extracted.text;
      let finalReasoning = extracted.reasoning;
      const thinkMatch = finalText.match(/<think>([\s\S]*?)<\/think>/i);
      if (thinkMatch) {
        if (!finalReasoning) finalReasoning = thinkMatch[1].trim();
        finalText = stripThinkTags(finalText);
      }
      if (finalText.trim()) {
        return { text: finalText.trim(), reasoning: finalReasoning.trim(), model };
      }
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("IGORA Neural Core inference failed.");
}

async function streamWorkersAiChat(params: {
  ai: AiBinding;
  messages: ChatTurn[];
  thinkingMode: boolean;
  onThinking: (chunk: string) => void;
  onDelta: (chunk: string) => void;
  maxTokens?: number;
  models?: readonly string[];
}): Promise<{ fullText: string; fullThinking: string; model: string }> {
  const { ai, messages, thinkingMode, onThinking, onDelta, maxTokens = 1800 } = params;
  const models = params.models || (thinkingMode ? IGORA_REASONING_MODELS : IGORA_FAST_MODELS);
  let lastError: unknown = null;

  for (const model of models) {
    try {
      const result = await ai.run(model, {
        messages,
        stream: true,
        max_tokens: maxTokens,
        temperature: thinkingMode ? 0.55 : 0.45,
      });

      let fullText = "";
      let fullThinking = "";
      const emitThinking = (t: string) => {
        if (!t || !thinkingMode) return;
        fullThinking += t;
        onThinking(t);
      };
      const emitText = (t: string) => {
        if (!t) return;
        fullText += t;
        onDelta(t);
      };

      const parser = createThinkStreamParser(thinkingMode, emitThinking, emitText);

      // Non-streaming fallback if runtime returns JSON object directly
      if (!(result instanceof ReadableStream)) {
        const extracted = extractTextAndReasoning(result);
        if (extracted.reasoning) emitThinking(extracted.reasoning);
        if (extracted.text) parser.pushText(extracted.text);
        parser.flush();
        if (fullText || fullThinking) {
          return { fullText, fullThinking, model };
        }
        continue;
      }

      const reader = result.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const handlePayload = (payload: string) => {
        if (!payload || payload === "[DONE]") return;
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>;
          const { text, reasoning } = extractTextAndReasoning(parsed);
          if (reasoning) emitThinking(reasoning);
          if (text) parser.pushText(text);
        } catch {
          // ignore partial SSE JSON
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          handlePayload(line.slice(5).trim());
        }
      }

      if (buffer.trim().startsWith("data:")) {
        handlePayload(buffer.trim().slice(5).trim());
      }
      parser.flush();

      if (fullText || fullThinking) {
        return { fullText, fullThinking, model };
      }
    } catch (err) {
      lastError = err;
    }
  }

  // Final non-streaming fallback
  const fallback = await runWorkersAiText(ai, messages, maxTokens, models).catch((err) => {
    throw lastError instanceof Error ? lastError : err;
  });
  if (fallback.reasoning && thinkingMode) onThinking(fallback.reasoning);
  if (fallback.text) onDelta(fallback.text);
  return { fullText: fallback.text, fullThinking: fallback.reasoning, model: fallback.model };
}

async function runWorkersAiVision(
  ai: AiBinding,
  base64Image: string,
  prompt: string,
): Promise<{ text: string; model: string }> {
  const bytes = base64ToBytes(base64Image);
  let lastError: unknown = null;

  for (const model of IGORA_VISION_MODELS) {
    try {
      const result = await ai.run(model, {
        image: bytes,
        prompt: prompt || "Describe this image clearly and accurately.",
        max_tokens: 768,
      });
      const { text } = extractTextAndReasoning(result);
      if (text.trim()) return { text: text.trim(), model };
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error("IGORA Vision Core could not analyze this image.");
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

  const result = await ai.run(IGORA_IMAGE_MODEL, {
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
  throw new Error("IGORA Image Studio returned an unexpected image format.");
}

// ==================== AUTONOMOUS AGENT WEB SEARCH DECISION ====================

function extractCleanSearchQuery(userText: string): string {
  return userText
    .replace(/^(?:please\s+)?(?:can you\s+|could you\s+)?(?:search(?:\s+the\s+web|\s+online|\s+google)?\s+(?:for\s+)?|look\s+up\s+|google\s+|check(?:\s+online)?\s+(?:for\s+)?|find\s+(?:out\s+)?)/i, "")
    .replace(/[?!.]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 110);
}

async function decideAgentWebSearch(
  ai: AiBinding,
  recentMessages: Array<{ role?: string; text?: string }>,
  todayIso: string,
): Promise<string | null> {
  const latest = typeof recentMessages[recentMessages.length - 1]?.text === "string"
    ? recentMessages[recentMessages.length - 1].text!.trim()
    : "";
  if (!latest || latest.length < 4) return null;

  // Respect explicit "don't search" or simple conversational / identity messages
  if (/\b(don'?t search|do not search|no web search|without search|offline)\b/i.test(latest)) {
    return null;
  }
  if (/^(hi|hello|hey|salam|assalam|thanks|thank you|ok|okay|yo|good morning|good night|bye|sup|who are you|what is your name|who made you|who created you)[\s!.?]*$/i.test(latest)) {
    return null;
  }

  // Strong live-info triggers: explicit web search ask, weather, live news, prices, current events, recent years
  const explicitSearchAsk = /\b(search the web|search online|web search|look up|google|check online|latest news|breaking news|today'?s news|current price|stock price|crypto price|weather in|weather at|forecast|score|who won|what happened today|release date|latest version|2025|2026)\b/i.test(
    latest,
  );

  // Ask Qwen3 quickly to decide + produce an optimal 3-8 word web query
  try {
    const transcript = recentMessages
      .slice(-3)
      .map((m) => `${m.role === "assistant" ? "A" : "U"}: ${String(m.text || "").slice(0, 240)}`)
      .join("\n");

    const { text } = await runWorkersAiText(
      ai,
      [
        {
          role: "system",
          content: [
            `Today is ${todayIso}. Decide if live web search is needed to answer the user accurately.`,
            'Return ONLY valid JSON: {"need_search": true/false, "query": "short search query"}',
            "- Set need_search: true for: current news, weather, live prices, sports, recent events, latest versions/releases, real-world people/companies/facts you should verify, or when the user asks you to search/check.",
            "- Set need_search: false for: greetings, identity questions, pure coding/debugging, math, creative writing, grammar/translation, or when your own knowledge is clearly sufficient.",
            "Do NOT output <think> tags. Output ONLY the raw JSON object.",
          ].join("\n"),
        },
        { role: "user", content: transcript },
      ],
      80,
      IGORA_FAST_MODELS,
      0,
    );

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]) as { need_search?: boolean; query?: string };
      if (parsed.need_search) {
        const q = typeof parsed.query === "string" ? parsed.query.trim().slice(0, 110) : "";
        return q.length >= 2 ? q : extractCleanSearchQuery(latest);
      }
      if (!explicitSearchAsk) return null;
    }
  } catch {
    // fallback to heuristic below
  }

  if (explicitSearchAsk) {
    const q = extractCleanSearchQuery(latest);
    return q.length >= 2 ? q : latest.slice(0, 100);
  }
  return null;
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
  if (!res.ok) throw new Error(`Gemini edge API returned HTTP ${res.status}.`);
  const json = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  return json.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim() || "";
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
        send({ type: "error", error: (err as Error)?.message || "IGORA runtime error." });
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

function getEdgeSetupMessage(): string {
  return "IGORA Neural Core binding is not active on this deployment. Ensure `wrangler.jsonc` includes `\"ai\": { \"binding\": \"AI\" }` and redeploy.";
}

// ==================== WORKER FETCH HANDLER ====================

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

    // 2. Health & System Status (authentic IGORA Qwen3 Core identity)
    if (pathname === "/api/health" && method === "GET") {
      return jsonResponse({
        ok: true,
        runtime: hasWorkersAi ? "igora-qwen3-edge" : "cloudflare-worker",
        hasGeminiKey: Boolean(env.GEMINI_API_KEY),
        localServerStatus: hasWorkersAi ? "running" : "stopped",
        loadedModelFile: hasWorkersAi ? "IGORA Qwen3-30B-A3B" : null,
        visionModelFile: hasWorkersAi ? "IGORA Vision Core" : null,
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
        loadedModelFile: hasWorkersAi ? "IGORA Qwen3-30B-A3B" : null,
        visionModelFile: hasWorkersAi ? "IGORA Vision Core" : null,
        visionServerStatus: hasWorkersAi ? "running" : "stopped",
        dualLoaded: hasWorkersAi,
        visionReady: hasWorkersAi,
        thinkingReady: hasWorkersAi,
        hasVisionModelDownloaded: hasWorkersAi,
        serverLastError: hasWorkersAi ? "" : "IGORA Neural Core binding is not active yet.",
        download: {
          active: false,
          fileName: "",
          sourceUrl: "",
          downloadedBytes: 0,
          totalBytes: 0,
          status: "idle",
          message: hasWorkersAi ? "IGORA Qwen3-30B-A3B & Vision Core active" : "",
        },
        models: hasWorkersAi
          ? [
              {
                fileName: "IGORA Qwen3-30B-A3B",
                sizeBytes: 0,
                modifiedAt: Date.now(),
                isVision: false,
                protected: true,
              },
              {
                fileName: "IGORA Vision Core",
                sizeBytes: 0,
                modifiedAt: Date.now(),
                isVision: true,
                protected: true,
              },
              {
                fileName: "IGORA Qwen2.5-Coder-32B",
                sizeBytes: 0,
                modifiedAt: Date.now(),
                isVision: false,
                protected: true,
              },
              {
                fileName: "IGORA FLUX.1 Image Core",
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
            id: `mem_${Date.now().toString(36)}`,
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
            name: "igora-qwen3-core",
            installed: hasWorkersAi,
            path: "workers.dev",
            version: hasWorkersAi
              ? "IGORA Qwen3-30B-A3B · Qwen2.5-Coder-32B · Vision Core · Live Web Search"
              : "IGORA Edge Runtime",
          },
        ],
        sandboxFiles: [],
      });
    }

    // ==================== WEB SEARCH, FETCH & RESEARCH ====================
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
        const fetched = await fetchWithTimeout(
          parsed.href,
          { headers: { "User-Agent": "Mozilla/5.0 (compatible; IGORA-AI-Reader/2.0)" } },
          8000,
        );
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
                { role: "system", content: buildIgoraSystemMessage([], "Summarize this webpage clearly in concise bullet points. Do not output <think> tags.") },
                { role: "user", content: `Title: ${title}\nURL: ${parsed.href}\n\nContent:\n${text.slice(0, 6000)}` },
              ],
              480,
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
      const results = await searchWebEdge(query, 6);
      const sources = results.map((r) => ({ url: r.url, title: r.title, domain: r.domain }));
      const context = results.map((r, i) => `[${i + 1}] ${r.title} (${r.url})\n${r.snippet}`).join("\n\n");
      const promptBlock = `Question: ${query}\n\n${body.pageText ? `Page (${body.pageTitle || ""}):\n${String(body.pageText).slice(0, 5000)}\n\n` : ""}Verified Web Results:\n${context || "No snippets returned."}`;

      if (env.AI) {
        const { text: answer } = await runWorkersAiText(
          env.AI,
          [
            {
              role: "system",
              content: buildIgoraSystemMessage([], "Answer clearly, accurately, and concisely using the verified web results below. Cite key facts cleanly."),
            },
            { role: "user", content: promptBlock },
          ],
          950,
        );
        return jsonResponse({ answer, sources });
      }

      if (env.GEMINI_API_KEY) {
        const answer = await callGeminiEdge(env.GEMINI_API_KEY, buildIgoraSystemMessage([]), promptBlock);
        return jsonResponse({ answer, sources });
      }

      const summary =
        results.length > 0
          ? results.map((r, i) => `${i + 1}. **${r.title}**\n   ${r.snippet || r.url}`).join("\n\n")
          : "No web results found for that query.";
      return jsonResponse({ answer: summary, sources });
    }

    // ==================== STREAMING CHAT + THINKING + AUTONOMOUS WEB SEARCH + VISION ====================
    if ((pathname === "/api/local/chat/stream" || pathname === "/api/chat/stream") && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        messages?: Array<{ role?: string; text?: string }>;
        attachments?: EdgeAttachment[];
        memories?: unknown;
        thinkingMode?: boolean;
        workspaceContext?: string;
      };
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 4) : [];
      const thinkingMode = body.thinkingMode !== false; // default ON so IGORA always thinks when enabled
      const latestText =
        typeof messages[messages.length - 1]?.text === "string"
          ? messages[messages.length - 1].text!.trim()
          : "";

      return createSseResponse(async (send) => {
        if (env.AI) {
          const todayIso = new Date().toISOString().slice(0, 10);
          const activities: Array<Record<string, unknown>> = [];
          const sources: Array<{ url: string; title?: string; domain?: string }> = [];

          // Auto-save explicit "remember that..." facts
          const explicitMemory = extractExplicitRememberRequest(latestText);
          if (explicitMemory) {
            send({
              type: "memory_saved",
              entry: {
                id: `mem_${Date.now().toString(36)}`,
                title: explicitMemory.slice(0, 48),
                category: "Library",
                content: explicitMemory,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            });
          }

          // Parse attachments (images & text files)
          let firstImageBase64 = "";
          const textAttachments: string[] = [];
          for (const att of rawAttachments) {
            const mime = typeof att?.mimeType === "string" ? att.mimeType.toLowerCase() : "";
            const name = typeof att?.name === "string" ? att.name.slice(0, 120) : "file";
            const data = typeof att?.data === "string" ? att.data : "";
            if (!data) continue;
            if (!firstImageBase64 && (mime.startsWith("image/") || /\.(jpe?g|png|webp|gif)$/i.test(name))) {
              firstImageBase64 = data;
            } else if (
              mime.startsWith("text/") ||
              mime === "application/json" ||
              /\.(txt|md|json|ts|tsx|js|py|html|css|csv)$/i.test(name)
            ) {
              try {
                const decoded = base64ToUtf8(data).slice(0, 14000);
                textAttachments.push(`Attached file "${name}":\n\`\`\`\n${decoded}\n\`\`\``);
              } catch {
                textAttachments.push(`[Attached file: ${name}]`);
              }
            }
          }

          // Vision route for uploaded images
          if (firstImageBase64) {
            send({ type: "meta", engineUsed: "IGORA Vision Core" });
            const visionAct = {
              id: `act_vis_${Date.now()}`,
              kind: "read_file",
              label: "Analyzing uploaded image",
              detail: "IGORA Vision Core",
              status: "running",
            };
            activities.push(visionAct);
            send({ type: "activity", activity: visionAct });

            const visionPrompt = latestText || "Describe this image in clear detail and transcribe any visible text.";
            const visionRes = await runWorkersAiVision(env.AI, firstImageBase64, visionPrompt);

            visionAct.status = "done";
            send({ type: "activity", activity: { ...visionAct } });
            send({ type: "delta", text: visionRes.text });
            send({
              type: "done",
              sources: [],
              activities,
              todos: [],
              engineUsed: "IGORA Vision Core",
              estimatedOutputTokens: Math.max(1, Math.ceil(visionRes.text.length / 4)),
            });
            return;
          }

          send({ type: "meta", engineUsed: "IGORA Qwen3-30B-A3B" });

          // Autonomous agent-decided web search (matches ChatGPT-style "Wait a minute, let me check...")
          let webContextBlock = "";
          if (latestText && textAttachments.length === 0) {
            const searchQuery = await decideAgentWebSearch(env.AI, messages, todayIso);
            if (searchQuery) {
              const searchActId = `act_web_${Date.now()}`;
              const searchAct: Record<string, unknown> = {
                id: searchActId,
                kind: "web_search",
                label: `Searching web "${searchQuery}"`,
                detail: "Wait a minute, let me check...",
                status: "running",
              };
              activities.push(searchAct);
              send({ type: "activity", activity: searchAct });
              send({ type: "web_search_start", query: searchQuery });
              send({ type: "status", message: `Wait a minute, let me check "${searchQuery}"...` });

              const found = await searchWebEdge(searchQuery, 6);
              for (const item of found) {
                sources.push({
                  url: item.url,
                  title: item.title,
                  domain: item.domain,
                });
              }

              searchAct.label = `Searched web "${searchQuery}"`;
              searchAct.status = "done";
              searchAct.detail =
                sources.length > 0 ? `${sources.length} source${sources.length === 1 ? "" : "s"}` : "Checked web";
              searchAct.sources = [...sources];
              send({ type: "activity", activity: { ...searchAct } });
              send({ type: "web_sources", query: searchQuery, sources });

              if (found.length > 0) {
                const formatted = found
                  .map((r, i) => `[${i + 1}] ${r.title} (${r.domain})\nURL: ${r.url}\n${r.snippet}`)
                  .join("\n\n");
                webContextBlock = `LIVE WEB SEARCH RESULTS you just verified on ${todayIso} for "${searchQuery}":\n${formatted}\n\nUse these verified live results to answer accurately and concisely. Do NOT claim you cannot browse the web — you JUST browsed the web above.`;
              }
            }
          }

          const thinkingGuide = thinkingMode
            ? "THINKING MODE IS ENABLED: Before writing your final answer, think briefly and genuinely inside <think>...</think> tags (2-4 crisp sentences analyzing the user's request, intent, and key facts), then immediately write your polished final answer after </think>."
            : "THINKING MODE IS OFF: Do NOT emit <think> tags. Answer immediately and concisely.";

          const wsBlock =
            typeof body.workspaceContext === "string" && body.workspaceContext.trim()
              ? `Connected Google Workspace Context:\n${body.workspaceContext.trim().slice(0, 12000)}`
              : "";

          const extraInstructions = [
            thinkingGuide,
            webContextBlock,
            wsBlock,
            "You have built-in live web search capability. Never say 'I cannot access the internet' or 'as an AI without real-time access'.",
          ]
            .filter(Boolean)
            .join("\n\n");

          const systemPrompt = buildIgoraSystemMessage(body.memories, extraInstructions);

          const turnMessages: ChatTurn[] = [{ role: "system", content: systemPrompt }];
          const recent = messages.slice(-14);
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

          const { fullText, model } = await streamWorkersAiChat({
            ai: env.AI,
            messages: turnMessages,
            thinkingMode,
            onThinking: (thought) => send({ type: "thinking", text: thought }),
            onDelta: (delta) => send({ type: "delta", text: delta }),
            maxTokens: thinkingMode ? 2000 : 1500,
          });

          const engineLabel = friendlyModelLabel(model);
          send({
            type: "done",
            sources,
            activities,
            todos: [],
            engineUsed: engineLabel,
            estimatedOutputTokens: Math.max(1, Math.ceil(fullText.length / 4)),
          });
          return;
        }

        if (env.GEMINI_API_KEY && latestText) {
          send({ type: "meta", engineUsed: "IGORA AI Cloud" });
          const transcript = messages
            .slice(-10)
            .map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.text || ""}`)
            .join("\n\n");
          const reply = await callGeminiEdge(env.GEMINI_API_KEY, buildIgoraSystemMessage(body.memories), transcript);
          send({ type: "delta", text: reply || "No response generated." });
          send({
            type: "done",
            sources: [],
            activities: [],
            todos: [],
            engineUsed: "IGORA AI Cloud",
            estimatedOutputTokens: Math.max(1, Math.ceil(reply.length / 4)),
          });
          return;
        }

        const msg = getEdgeSetupMessage();
        send({ type: "meta", engineUsed: "IGORA AI" });
        send({ type: "delta", text: msg });
        send({ type: "done", sources: [], activities: [], todos: [], engineUsed: "IGORA AI" });
      });
    }

    // ==================== LIVE APP BUILDER (IGORA QWEN CODER + THINKING) ====================
    if (pathname === "/api/code/stream" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        prompt?: string;
        currentCode?: string;
        projectId?: string;
        thinkingMode?: boolean;
        memories?: unknown;
      };
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      const thinkingMode = body.thinkingMode !== false;
      const projectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : "edge_app";
      const workspace = getOrCreateWorkspace(projectId);
      const existingHtml =
        (typeof body.currentCode === "string" && body.currentCode.trim()) ||
        workspace.get("index.html")?.content ||
        "";

      return createSseResponse(async (send) => {
        if (isConversationalBuilderFollowUp(prompt, Boolean(existingHtml))) {
          send({ type: "mode", mode: "chat" });
          if (env.AI) {
            const { fullText } = await streamWorkersAiChat({
              ai: env.AI,
              messages: [
                {
                  role: "system",
                  content: buildIgoraSystemMessage(
                    body.memories,
                    thinkingMode
                      ? "You are IGORA App Builder Assistant. Think briefly inside <think>...</think>, then reply warmly and concisely without dumping raw code."
                      : "You are IGORA App Builder Assistant. Reply warmly and concisely without dumping raw code.",
                  ),
                },
                { role: "user", content: prompt || "Hello" },
              ],
              thinkingMode,
              onThinking: (t) => send({ type: "thinking", text: t }),
              onDelta: (d) => send({ type: "delta", text: d }),
              maxTokens: 480,
            });
            send({ type: "done", mode: "chat", explanation: fullText });
            return;
          }
          const reply = "You're welcome! Tell me what feature or design improvement you want to build next.";
          send({ type: "delta", text: reply });
          send({ type: "done", mode: "chat", explanation: reply });
          return;
        }

        send({ type: "mode", mode: "build" });

        if (env.AI && prompt) {
          const todos = [
            { id: "igora_plan", title: "Plan layout, architecture & interactivity", status: "in_progress" },
            { id: "igora_code", title: "Write responsive HTML & Tailwind application", status: "pending" },
            { id: "igora_preview", title: "Update index.html & live preview", status: "pending" },
          ];
          send({ type: "todos", todos: todos.map((t) => ({ ...t })) });

          const readAct = {
            id: `act_read_${Date.now()}`,
            kind: "read_file",
            label: "Read index.html",
            detail: `${existingHtml.length} B`,
            targetPath: "index.html",
            status: "done",
          };
          send({ type: "activity", activity: readAct });

          if (thinkingMode) {
            send({
              type: "thinking",
              text: `Planning interactive application for "${prompt.slice(0, 90)}" — structuring responsive Tailwind UI, clean state handling, and working controls inside index.html.\n`,
            });
          }

          todos[0].status = "done";
          todos[1].status = "in_progress";
          send({ type: "todos", todos: todos.map((t) => ({ ...t })) });

          const { text: htmlRaw, model } = await runWorkersAiText(
            env.AI,
            [
              {
                role: "system",
                content: [
                  "You are IGORA AI Principal Frontend Engineer (Mashariq Allagosh Systems).",
                  "Output ONLY a single, complete, self-contained HTML5 document starting with <!doctype html>.",
                  'Include <script src="https://cdn.tailwindcss.com"></script> in <head> and write clean, polished, responsive UI with full working JavaScript interactivity inside <script>.',
                  "Do NOT wrap in markdown code fences and do NOT output any prose or <think> tags.",
                ].join("\n"),
              },
              {
                role: "user",
                content: `Build or update this web app based on the user request.\n\nUser request:\n${prompt}\n\nCurrent index.html:\n${existingHtml.slice(0, 6000)}`,
              },
            ],
            3400,
            IGORA_CODER_MODELS,
            0.35,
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
            detail: `${finalHtml.length} B · ${friendlyModelLabel(model)}`,
            targetPath: "index.html",
            status: "done",
          };
          send({ type: "activity", activity: writeAct });

          const titleMatch = finalHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
          const appTitle = titleMatch ? decodeHtmlEntities(titleMatch[1].trim()).slice(0, 60) : prompt.slice(0, 48);

          send({ type: "code", html: finalHtml, title: appTitle });
          const summary = `Built **${appTitle}** with ${friendlyModelLabel(model)} and updated \`index.html\` in your live preview.`;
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
        memories?: unknown;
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

      const systemPrompt = buildIgoraSystemMessage(
        body.memories,
        'You are an executive communications writer. Return ONLY valid JSON with keys: {"subject": string, "greeting": string, "body": string, "signOff": string, "summary": string, "suggestedSubjects": string[]}. Do NOT output <think> tags.',
      );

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
              summary: String(parsed.summary || "Drafted by IGORA Qwen3 Core."),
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
          summary: "Drafted by IGORA Qwen3 Core.",
          suggestedSubjects: [],
        });
      }

      return jsonResponse({ error: getEdgeSetupMessage() }, 503);
    }

    // ==================== IMAGE STUDIO ====================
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
        const img = await runWorkersAiImage(
          env.AI,
          safePrompt,
          typeof body.aspectRatio === "string" ? body.aspectRatio : "1:1",
        );
        return jsonResponse(img);
      } catch (err) {
        return jsonResponse({ error: (err as Error)?.message || "Image generation failed." }, 502);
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
        if (!found) return jsonResponse({ error: `File "${rel}" not found.` }, 404);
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
        return jsonResponse({ ok: true, path: rel, tree: buildWorkspaceTree(workspace) });
      }

      if (action === "run" && method === "POST") {
        return jsonResponse({
          ok: true,
          exitCode: 0,
          stdout: "Live preview updates automatically from index.html.",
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
          error: "Connect your IGORA Backend Bridge in Local GGUF & System to use self-hosted terminal/GGUF routes.",
        },
        503,
      );
    }

    // 3. Serve static Vite bundle + images + SPA fallback cleanly from Cloudflare Assets
    return env.ASSETS.fetch(request);
  },
};
