// Cloudflare Worker entry for IGORA AI (workers.dev)
// - Serves the compiled Vite SPA & image assets via env.ASSETS
// - Proxies /api/* and /sandbox-preview/* to env.IGORA_BACKEND_URL when configured
// - Provides built-in edge web search, health, status, and optional GEMINI_API_KEY edge streaming with zero HTTP 405 errors

interface AssetsBinding {
  fetch(request: Request | string): Promise<Response>;
}

interface Env {
  ASSETS: AssetsBinding;
  IGORA_BACKEND_URL?: string;
  GEMINI_API_KEY?: string;
}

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
    <p class="text-xs font-semibold uppercase tracking-wider text-teal-700">IGORA AI · Cloudflare Workers</p>
    <h1 class="mt-2 text-2xl font-bold tracking-tight text-slate-900">App Builder Ready</h1>
    <p class="mt-2 text-sm leading-relaxed text-slate-600">
      Describe any app on the left to build and preview it live right here.
    </p>
  </main>
</body>
</html>`;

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

async function searchWebEdge(query: string, maxResults = 5): Promise<Array<{ title: string; url: string; snippet: string }>> {
  const clean = query.trim().slice(0, 180);
  if (!clean) return [];
  const results: Array<{ title: string; url: string; snippet: string }> = [];
  const seen = new Set<string>();

  // 1. DuckDuckGo HTML lightweight search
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

  // 2. Wikipedia open search fallback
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
  if (
    h === "localhost" ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h.startsWith("10.") ||
    h.startsWith("192.168.") ||
    h.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  ) {
    return true;
  }
  return false;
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

function getEdgeSetupMessage(): string {
  return [
    "This app is running live on **Cloudflare Workers (`workers.dev`)**.",
    "",
    "To run the full **Dual-GGUF (Qwen3 1.7B + SmolVLM2 500M) + Sandboxed Terminal** engine or cloud inference from your Worker:",
    "1. **Connect Dual-GGUF Backend:** Open **Local GGUF & System** and paste your running IGORA server URL in **IGORA Backend Bridge** (or set `IGORA_BACKEND_URL` in Cloudflare Worker Settings -> Variables).",
    "2. **Or Enable Direct Edge AI:** Add a `GEMINI_API_KEY` secret in **Cloudflare Dashboard -> Workers -> Settings -> Variables and Secrets** and redeploy.",
  ].join("\n");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    // 1. If user configured IGORA_BACKEND_URL, transparently proxy all /api/* and /sandbox-preview/*
    const backendBase = normalizeBackendBase(env.IGORA_BACKEND_URL);
    if (backendBase && (pathname.startsWith("/api/") || pathname.startsWith("/sandbox-preview/"))) {
      return proxyToBackend(request, backendBase);
    }

    // 2. Built-in Cloudflare Edge API routes (zero HTTP 405 errors on workers.dev)
    if (pathname === "/api/health" && method === "GET") {
      return jsonResponse({
        ok: true,
        runtime: "cloudflare-worker",
        hasGeminiKey: Boolean(env.GEMINI_API_KEY),
        localServerStatus: "stopped",
        loadedModelFile: null,
        visionModelFile: null,
        visionServerStatus: "stopped",
        dualLoaded: false,
        visionReady: false,
        thinkingReady: true,
      });
    }

    if (pathname === "/api/local/status" && method === "GET") {
      return jsonResponse({
        binaryReady: false,
        serverStatus: "stopped",
        loadedModelFile: null,
        visionModelFile: null,
        visionServerStatus: "stopped",
        dualLoaded: false,
        visionReady: false,
        thinkingReady: false,
        hasVisionModelDownloaded: false,
        serverLastError:
          "Running on Cloudflare Workers edge. Set IGORA_BACKEND_URL in Worker Variables or connect your Dual-GGUF backend URL in IGORA Backend Bridge below.",
        download: {
          active: false,
          fileName: "",
          sourceUrl: "",
          downloadedBytes: 0,
          totalBytes: 0,
          status: "idle",
          message: "",
        },
        models: [],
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
            name: "cloudflare-edge",
            installed: true,
            path: "workers.dev",
            version: "Cloudflare Workers Edge Runtime (connect IGORA_BACKEND_URL for local shell)",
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

    if (pathname === "/api/web/fetch" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { url?: string };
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
        return jsonResponse({
          url: parsed.href,
          title,
          description: "",
          headings: [],
          links: [],
          text,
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
      const sources = results.map((r) => {
        let domain = "";
        try {
          domain = new URL(r.url).hostname.replace(/^www\./i, "");
        } catch {
          domain = "";
        }
        return { url: r.url, title: r.title, domain };
      });
      if (env.GEMINI_API_KEY) {
        const context = results.map((r, i) => `[${i + 1}] ${r.title} (${r.url})\n${r.snippet}`).join("\n\n");
        const answer = await callGeminiEdge(
          env.GEMINI_API_KEY,
          "You are IGORA AI web research assistant. Answer clearly and concisely using the verified web snippets below.",
          `Question: ${query}\n\n${body.pageText ? `Page (${body.pageTitle || ""}):\n${String(body.pageText).slice(0, 6000)}\n\n` : ""}Web results:\n${context}`,
        );
        return jsonResponse({ answer, sources });
      }
      const summary =
        results.length > 0
          ? results.map((r, i) => `${i + 1}. **${r.title}**\n   ${r.snippet || r.url}`).join("\n\n")
          : "No web results found for that query.";
      return jsonResponse({ answer: summary, sources });
    }

    if ((pathname === "/api/local/chat/stream" || pathname === "/api/chat/stream") && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        messages?: Array<{ role?: string; text?: string }>;
      };
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const latest = messages[messages.length - 1]?.text || "";

      return createSseResponse(async (send) => {
        send({ type: "meta", engineUsed: env.GEMINI_API_KEY ? "IGORA Edge (Cloudflare + Gemini)" : "Cloudflare Workers Edge" });
        if (env.GEMINI_API_KEY && latest) {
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

    if (pathname === "/api/code/stream" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { prompt?: string; currentCode?: string };
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";

      return createSseResponse(async (send) => {
        send({ type: "mode", mode: "build" });
        if (env.GEMINI_API_KEY && prompt) {
          send({
            type: "todos",
            todos: [
              { id: "cf_plan", title: "Plan layout and components", status: "in_progress" },
              { id: "cf_gen", title: "Generate interactive HTML/Tailwind app", status: "pending" },
            ],
          });
          const htmlRaw = await callGeminiEdge(
            env.GEMINI_API_KEY,
            "Return a single complete, self-contained HTML5 document using Tailwind CSS CDN (<script src=\"https://cdn.tailwindcss.com\"></script>) with full working interactivity. Return ONLY raw HTML starting with <!doctype html>.",
            `Build request: ${prompt}\n\nExisting HTML:\n${(body.currentCode || "").slice(0, 6000)}`,
          );
          const cleanHtml = htmlRaw
            .replace(/^```(?:html)?\s*/i, "")
            .replace(/```\s*$/i, "")
            .trim();
          const finalHtml = /<!doctype\s+html|<html[\s>]/i.test(cleanHtml) ? cleanHtml : STARTER_HTML;
          send({
            type: "todos",
            todos: [
              { id: "cf_plan", title: "Plan layout and components", status: "done" },
              { id: "cf_gen", title: "Generate interactive HTML/Tailwind app", status: "done" },
            ],
          });
          send({
            type: "activity",
            activity: {
              id: `act_cf_${Date.now()}`,
              kind: "write_file",
              label: "Updated index.html",
              detail: `${finalHtml.length} B`,
              targetPath: "index.html",
              status: "done",
            },
          });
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

    if (pathname === "/api/email" && method === "POST") {
      if (env.GEMINI_API_KEY) {
        const body = (await request.json().catch(() => ({}))) as { prompt?: string; tone?: string };
        const raw = await callGeminiEdge(
          env.GEMINI_API_KEY,
          "Write a concise, polished professional email. Return JSON {subject, greeting, body, signOff, summary, suggestedSubjects}.",
          `Tone: ${body.tone || "Executive"}\nRequest: ${body.prompt || ""}`,
        );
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

    if (pathname.startsWith("/api/builder/projects/") && method === "GET") {
      if (pathname.endsWith("/tree")) {
        return jsonResponse({
          projectId: "edge_app",
          tree: [{ name: "index.html", path: "index.html", type: "file", size: STARTER_HTML.length }],
          previewUrl: "/sandbox-preview/edge_app/",
        });
      }
      if (pathname.endsWith("/file")) {
        return jsonResponse({ path: "index.html", content: STARTER_HTML, size: STARTER_HTML.length });
      }
    }

    if (pathname.startsWith("/sandbox-preview/")) {
      return new Response(STARTER_HTML, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    if (pathname.startsWith("/api/")) {
      return jsonResponse(
        {
          error:
            "This endpoint requires the full IGORA Node + Dual-GGUF backend. Set IGORA_BACKEND_URL in Cloudflare Worker Variables or connect IGORA Backend Bridge in Local GGUF & System.",
        },
        503,
      );
    }

    // 3. Serve static Vite bundle + images + SPA fallback cleanly from Cloudflare Assets
    return env.ASSETS.fetch(request);
  },
};
