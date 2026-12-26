import React, { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  BookmarkPlus,
  ExternalLink,
  Globe,
  MessageSquarePlus,
  Search,
  Youtube,
} from "lucide-react";
import type { SystemSettings } from "../types";
import { formatClientFetchError, formatNumber } from "../lib/storage";
import { apiUrl, STATIC_PAGES_405_HELP } from "../lib/apiBase";

interface WebToolsProps {
  settings: SystemSettings;
  onSendToChat: (text: string) => void;
  onAddMemory: (text: string) => void;
}

interface YouTubeResult {
  query: string;
  summary: string;
  videos: Array<{ title: string; url: string; isYouTube: boolean }>;
}

interface ScrapeResult {
  url: string;
  title: string;
  description: string;
  wordCount: number;
  headings: string[];
  links: Array<{ text: string; url: string }>;
  text: string;
  summary?: string;
}

export function WebTools({ settings, onSendToChat, onAddMemory }: WebToolsProps) {
  const [subTab, setSubTab] = useState<"youtube" | "scraper">("youtube");

  // YouTube state
  const [ytQuery, setYtQuery] = useState("");
  const [ytLoading, setYtLoading] = useState(false);
  const [ytError, setYtError] = useState<string | null>(null);
  const [ytResult, setYtResult] = useState<YouTubeResult | null>(null);

  // Scraper state
  const [scrapeUrl, setScrapeUrl] = useState("");
  const [summarize, setSummarize] = useState(true);
  const [scrapeLoading, setScrapeLoading] = useState(false);
  const [scrapeError, setScrapeError] = useState<string | null>(null);
  const [scrapeResult, setScrapeResult] = useState<ScrapeResult | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const handleYouTubeSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ytQuery.trim()) return;
    setYtError(null);
    setYtLoading(true);
    try {
      const res = await fetch(apiUrl("/api/youtube"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: ytQuery.trim(), engineMode: settings.engineMode }),
      });
      if (res.status === 405) throw new Error(STATIC_PAGES_405_HELP);
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "YouTube search failed.");
      setYtResult(data);
    } catch (err) {
      setYtError(formatClientFetchError(err, "Could not search YouTube."));
    } finally {
      setYtLoading(false);
    }
  };

  const handleScrape = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!scrapeUrl.trim()) return;
    setScrapeError(null);
    setScrapeLoading(true);
    try {
      const normalized = /^https?:\/\//i.test(scrapeUrl.trim())
        ? scrapeUrl.trim()
        : `https://${scrapeUrl.trim()}`;
      const res = await fetch(apiUrl("/api/scrape"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: normalized, summarize, engineMode: settings.engineMode }),
      });
      if (res.status === 405) throw new Error(STATIC_PAGES_405_HELP);
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Failed to read webpage.");
      setScrapeResult(data);
    } catch (err) {
      setScrapeError(formatClientFetchError(err, "Could not fetch page."));
    } finally {
      setScrapeLoading(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto bg-[#F6F7F9] p-5 sm:p-8 dark:bg-[#0B0F14]">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
              Web &amp; YouTube Tools
            </h1>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Grounded YouTube video research and clean public webpage extraction.
            </p>
          </div>
          <div className="flex rounded-lg bg-slate-200/70 p-1 dark:bg-slate-900">
            <button
              onClick={() => setSubTab("youtube")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium whitespace-nowrap ${
                subTab === "youtube"
                  ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                  : "text-slate-600 dark:text-slate-400"
              }`}
            >
              <Youtube className="h-3.5 w-3.5" />
              YouTube Search
            </button>
            <button
              onClick={() => setSubTab("scraper")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium whitespace-nowrap ${
                subTab === "scraper"
                  ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                  : "text-slate-600 dark:text-slate-400"
              }`}
            >
              <Globe className="h-3.5 w-3.5" />
              Web Scraper
            </button>
          </div>
        </div>

        {subTab === "youtube" ? (
          <>
            <form
              onSubmit={handleYouTubeSearch}
              className="flex flex-col gap-2 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row dark:border-slate-800 dark:bg-[#10161D]"
            >
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  value={ytQuery}
                  onChange={(e) => setYtQuery(e.target.value)}
                  placeholder="Search YouTube tutorials, talks, reviews, or guides..."
                  className="h-10 w-full rounded-lg border border-slate-200 bg-slate-50 pr-3 pl-9 text-sm text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
                />
              </div>
              <button
                type="submit"
                disabled={ytLoading}
                className="h-10 shrink-0 rounded-lg bg-teal-600 px-5 text-sm font-medium text-white hover:bg-teal-700 disabled:opacity-50 whitespace-nowrap"
              >
                {ytLoading ? "Searching..." : "Search YouTube"}
              </button>
            </form>

            {ytError && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
                {ytError}
              </div>
            )}

            {ytResult && (
              <div className="flex flex-col gap-4">
                {ytResult.videos.length > 0 && (
                  <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#10161D]">
                    <div className="mb-3 flex items-center justify-between">
                      <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                        Cited Links ({ytResult.videos.length})
                      </h2>
                      <a
                        href={`https://www.youtube.com/results?search_query=${encodeURIComponent(ytResult.query)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs text-teal-700 hover:underline dark:text-teal-400"
                      >
                        Open on YouTube
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    </div>
                    <div className="flex flex-col divide-y divide-slate-200 dark:divide-slate-800">
                      {ytResult.videos.map((v) => (
                        <a
                          key={v.url}
                          href={v.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center justify-between gap-3 py-2.5 text-sm hover:text-teal-700 dark:hover:text-teal-400"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-medium text-slate-900 dark:text-slate-100">
                              {v.title}
                            </div>
                            <div className="truncate text-xs text-slate-500">{v.url}</div>
                          </div>
                          <ExternalLink className="h-4 w-4 shrink-0 text-slate-400" />
                        </a>
                      ))}
                    </div>
                  </div>
                )}

                <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#10161D]">
                  <div className="mb-2 flex items-center justify-between">
                    <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                      Research Notes
                    </h2>
                    <button
                      onClick={() =>
                        onSendToChat(
                          `Expand on these YouTube search results for "${ytResult.query}":\n\n${ytResult.summary}`,
                        )
                      }
                      className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:underline dark:text-teal-400"
                    >
                      <MessageSquarePlus className="h-3.5 w-3.5" />
                      Send to Chat
                    </button>
                  </div>
                  <div className="igora-prose text-slate-800 dark:text-slate-200">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{ytResult.summary}</ReactMarkdown>
                  </div>
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            <form
              onSubmit={handleScrape}
              className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#10161D]"
            >
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  value={scrapeUrl}
                  onChange={(e) => setScrapeUrl(e.target.value)}
                  placeholder="https://example.com/article"
                  className="h-10 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
                />
                <button
                  type="submit"
                  disabled={scrapeLoading}
                  className="h-10 shrink-0 rounded-lg bg-teal-600 px-5 text-sm font-medium text-white hover:bg-teal-700 disabled:opacity-50 whitespace-nowrap"
                >
                  {scrapeLoading ? "Extracting..." : "Scrape & Read"}
                </button>
              </div>
              <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
                <input
                  type="checkbox"
                  checked={summarize}
                  onChange={(e) => setSummarize(e.target.checked)}
                  className="accent-teal-600"
                />
                Generate AI summary after extracting text
              </label>
            </form>

            {scrapeError && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
                {scrapeError}
              </div>
            )}

            {scrapeResult && (
              <div className="flex flex-col gap-4">
                <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#10161D]">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">
                        {scrapeResult.title}
                      </h2>
                      <p className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
                        {formatNumber(scrapeResult.wordCount)} words · {scrapeResult.headings.length} headings · {scrapeResult.links.length} links
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => {
                          onAddMemory(
                            `Source (${scrapeResult.title}): ${(scrapeResult.summary || scrapeResult.text).slice(0, 300)}`,
                          );
                          setSavedNotice(true);
                          window.setTimeout(() => setSavedNotice(false), 2000);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        <BookmarkPlus className="h-3.5 w-3.5" />
                        {savedNotice ? "Saved" : "Save to Memory"}
                      </button>
                      <button
                        onClick={() =>
                          onSendToChat(
                            `Analyze this scraped webpage (${scrapeResult.url}):\n\n${scrapeResult.text.slice(0, 8000)}`,
                          )
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 dark:bg-teal-600 dark:hover:bg-teal-500"
                      >
                        <MessageSquarePlus className="h-3.5 w-3.5" />
                        Analyze in Chat
                      </button>
                    </div>
                  </div>

                  {scrapeResult.summary && (
                    <div className="mt-4 border-t border-slate-200 pt-4 dark:border-slate-800">
                      <h3 className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-300">
                        AI Summary
                      </h3>
                      <div className="igora-prose text-slate-800 dark:text-slate-200">
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>
                          {scrapeResult.summary}
                        </ReactMarkdown>
                      </div>
                    </div>
                  )}

                  <div className="mt-4 border-t border-slate-200 pt-4 dark:border-slate-800">
                    <h3 className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Extracted Page Text
                    </h3>
                    <pre className="max-h-80 overflow-y-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 font-mono text-xs leading-relaxed text-slate-800 dark:bg-[#0B0F14] dark:text-slate-300">
                      {scrapeResult.text}
                    </pre>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
