export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

function decodeHtml(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, c) => String.fromCharCode(Number(c)));
}

function stripTags(html: string): string {
  return decodeHtml(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function unwrapDuckDuckGoHref(rawHref: string): string {
  const decoded = decodeHtml(rawHref).trim();
  try {
    const full = decoded.startsWith("//")
      ? `https:${decoded}`
      : decoded.startsWith("/")
        ? `https://duckduckgo.com${decoded}`
        : decoded;
    const parsed = new URL(full);
    const uddg = parsed.searchParams.get("uddg");
    if (uddg && /^https?:\/\//i.test(uddg)) {
      return uddg;
    }
    if (/^https?:\/\//i.test(full) && !parsed.hostname.includes("duckduckgo.com")) {
      return full;
    }
  } catch {
    // ignore malformed href
  }
  return "";
}

async function searchDuckDuckGoHtml(query: string, limit: number): Promise<WebSearchResult[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
    },
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) return [];
  const html = await res.text();

  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  const blocks = html.split(/<div[^>]+class="[^"]*result\b[^"]*"[^>]*>/i).slice(1);

  for (const block of blocks) {
    const linkMatch = block.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const targetUrl = unwrapDuckDuckGoHref(linkMatch[1]);
    if (!targetUrl || seen.has(targetUrl)) continue;
    seen.add(targetUrl);

    const title = stripTags(linkMatch[2]).slice(0, 160);
    const snippetMatch =
      block.match(/<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i) ||
      block.match(/<div[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]).slice(0, 320) : "";

    if (title) {
      results.push({ title, url: targetUrl, snippet });
    }
    if (results.length >= limit) break;
  }

  return results;
}

async function searchWikipedia(query: string, limit: number): Promise<WebSearchResult[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&utf8=&format=json&srlimit=${limit}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "IGORA-AI/1.0" },
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    query?: { search?: Array<{ title?: string; snippet?: string }> };
  };
  return (data.query?.search ?? [])
    .filter((item) => typeof item.title === "string")
    .map((item) => {
      const title = String(item.title);
      return {
        title: `${title} — Wikipedia`,
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, "_"))}`,
        snippet: stripTags(String(item.snippet || "")).slice(0, 320),
      };
    });
}

export async function searchWebFree(query: string, limit = 5): Promise<WebSearchResult[]> {
  const cleanQuery = query.trim().slice(0, 260);
  if (!cleanQuery) return [];

  try {
    const ddg = await searchDuckDuckGoHtml(cleanQuery, limit);
    if (ddg.length > 0) return ddg;
  } catch {
    // fallback to Wikipedia
  }

  try {
    return await searchWikipedia(cleanQuery, limit);
  } catch {
    return [];
  }
}

export function formatWebResultsForPrompt(query: string, results: WebSearchResult[]): string {
  if (!results.length) return "";
  const today = new Date().toISOString().slice(0, 10);
  const lines = results.map(
    (r, idx) => `[${idx + 1}] ${r.title}\nURL: ${r.url}\nSnippet: ${r.snippet || "No snippet."}`,
  );
  return `Live Web Search Results (${today}) for query "${query}":\n\n${lines.join("\n\n")}\n\nUse these live search results to give an accurate, up-to-date answer and cite sources naturally.`;
}
