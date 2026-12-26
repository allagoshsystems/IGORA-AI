import React, { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowLeft,
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Eye,
  Globe,
  Monitor,
  Plus,
  RefreshCw,
  Rocket,
  Smartphone,
  Square,
  Tablet,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type { BuilderChatTurn, MemoryItem, SandboxProject, SystemSettings } from "../types";
import { createId, downloadTextFile, formatClientFetchError } from "../lib/storage";
import { TerminalRunner } from "./TerminalRunner";
import { apiUrl, STATIC_PAGES_405_HELP } from "../lib/apiBase";

interface AppBuilderProps {
  projects: SandboxProject[];
  memories?: MemoryItem[];
  settings: SystemSettings;
  previousTabLabel?: string;
  googleAccessToken?: string | null;
  googleUserEmail?: string | null;
  onBack: () => void;
  onSaveProject: (project: SandboxProject) => void;
  onDeleteProject: (id: string) => void;
  onUpdateSettings: (partial: Partial<SystemSettings>) => void;
}

const DEFAULT_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <script src="https://cdn.tailwindcss.com"></script>
  <title>IGORA Live Dev Server</title>
</head>
<body class="bg-slate-50 text-slate-900 min-h-screen flex items-center justify-center p-6">
  <div class="max-w-lg w-full bg-white border border-slate-200 rounded-2xl p-7 shadow-sm">
    <p class="text-xs font-semibold uppercase tracking-wider text-teal-700">IGORA App Builder · Local GGUF</p>
    <h1 class="mt-2 text-2xl font-bold tracking-tight text-slate-900">Live Dev Server Ready</h1>
    <p class="mt-2 text-sm leading-relaxed text-slate-600">
      Describe any interactive app in the Build Chat on the left. Every build renders live right here—or switch to Code or Terminal above to inspect files and run commands.
    </p>
    <div class="mt-6 flex items-center justify-between border-t border-slate-100 pt-4">
      <span id="count" class="font-mono text-sm font-semibold text-slate-800">Clicks: 0</span>
      <button onclick="inc()" class="px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 transition">
        Test Live Interactivity
      </button>
    </div>
  </div>
  <script>
    let n = 0;
    function inc() {
      n += 1;
      document.getElementById('count').textContent = 'Clicks: ' + n;
    }
  </script>
</body>
</html>`;

const STARTER_PROMPTS = [
  "Build a Pomodoro focus timer with task list, sound toggle, and session counter",
  "Build a dark-mode personal expense tracker with categories and live totals",
  "Build a clean Markdown notes app with live preview and local save",
  "Build an interactive scientific & tip calculator with history",
];

export function AppBuilder({
  projects,
  memories = [],
  settings,
  previousTabLabel = "Chat",
  googleAccessToken,
  googleUserEmail,
  onBack,
  onSaveProject,
  onDeleteProject,
  onUpdateSettings,
}: AppBuilderProps) {
  const [activeId, setActiveId] = useState<string | null>(projects[0]?.id ?? null);
  const [prompt, setPrompt] = useState("");
  const [rightPane, setRightPane] = useState<"preview" | "code" | "terminal">("preview");
  const [device, setDevice] = useState<"desktop" | "tablet" | "mobile">("desktop");
  const [useWebSearch, setUseWebSearch] = useState(false);
  const [loading, setLoading] = useState(false);
  const [previewKey, setPreviewKey] = useState(0);
  const [copied, setCopied] = useState(false);
  const [showDeploy, setShowDeploy] = useState(false);
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});

  const chatEndRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeId) ?? null,
    [projects, activeId],
  );

  const currentHtml = activeProject?.html ?? DEFAULT_HTML;
  const chatHistory: BuilderChatTurn[] = activeProject?.history ?? [];

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatHistory.length, loading]);

  const handleBuild = async (overridePrompt?: string, forceNew = false) => {
    const cleanPrompt = (overridePrompt ?? prompt).trim();
    if (!cleanPrompt || loading) return;

    const existingProject = !forceNew ? activeProject : null;
    const prevHistory = existingProject?.history ?? [];

    const userTurn: BuilderChatTurn = {
      id: createId("turn"),
      role: "user",
      text: cleanPrompt,
      timestamp: Date.now(),
    };
    const assistantTurnId = createId("turn");
    const placeholderTurn: BuilderChatTurn = {
      id: assistantTurnId,
      role: "assistant",
      text: "",
      thinking: "",
      statusText: settings.thinkingMode ? "Thinking..." : "Working...",
      timestamp: Date.now(),
    };

    const baseProject: SandboxProject = existingProject
      ? {
          ...existingProject,
          history: [...prevHistory, userTurn, placeholderTurn],
          updatedAt: Date.now(),
        }
      : {
          id: createId("app"),
          title: cleanPrompt.slice(0, 36),
          prompt: cleanPrompt,
          html: DEFAULT_HTML,
          explanation: "",
          updatedAt: Date.now(),
          history: [userTurn, placeholderTurn],
        };

    // Auto-expand thinking on the active streaming turn so live reasoning is immediately visible
    if (settings.thinkingMode) {
      setExpandedThinking((prev) => ({ ...prev, [assistantTurnId]: true }));
    }

    onSaveProject(baseProject);
    setActiveId(baseProject.id);
    setPrompt("");
    setLoading(true);

    const controller = new AbortController();
    abortRef.current = controller;

    let latestProject: SandboxProject = baseProject;
    const patchAssistant = (updater: (t: BuilderChatTurn) => BuilderChatTurn, projectPatch?: Partial<SandboxProject>) => {
      latestProject = {
        ...latestProject,
        ...projectPatch,
        updatedAt: Date.now(),
        history: (latestProject.history ?? []).map((t) =>
          t.id === assistantTurnId ? updater(t) : t,
        ),
      };
      onSaveProject(latestProject);
    };

    try {
      const activeMemories = memories.filter((m) => m.enabled).map((m) => m.content);
      const res = await fetch(apiUrl("/api/code/stream"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          prompt: cleanPrompt,
          history: prevHistory.slice(-10).map((t) => ({ role: t.role, text: t.text })),
          currentCode: existingProject ? existingProject.html : "",
          engineMode: settings.engineMode,
          thinkingMode: settings.thinkingMode,
          useWebSearch,
          memories: activeMemories,
        }),
      });

      if (res.status === 405) {
        throw new Error(STATIC_PAGES_405_HELP);
      }

      if (!res.ok || !res.body) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson?.error || `Server returned HTTP ${res.status}.`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let streamedThinking = "";
      let streamedText = "";
      let turnKind: "chat" | "build" = "build";
      let updatedHtml: string | null = null;
      let updatedTitle: string | null = null;
      let streamError: string | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";

        for (const evt of events) {
          const line = evt.trim();
          if (!line.startsWith("data:")) continue;
          try {
            const payload = JSON.parse(line.slice(5).trim());
            if (payload.type === "mode" && (payload.mode === "chat" || payload.mode === "build")) {
              turnKind = payload.mode;
              patchAssistant((t) => ({ ...t, kind: turnKind }));
            } else if (payload.type === "status" && typeof payload.message === "string") {
              patchAssistant((t) => ({ ...t, statusText: payload.message }));
            } else if (payload.type === "thinking" && typeof payload.text === "string") {
              streamedThinking += payload.text;
              patchAssistant((t) => ({
                ...t,
                thinking: streamedThinking,
                statusText: turnKind === "chat" ? "Thinking..." : "Thinking through architecture...",
              }));
            } else if (payload.type === "delta" && typeof payload.text === "string") {
              streamedText += payload.text;
              patchAssistant((t) => ({
                ...t,
                text: streamedText,
                statusText: undefined,
              }));
            } else if (payload.type === "code" && typeof payload.html === "string") {
              const codeHtml: string = payload.html;
              updatedHtml = codeHtml;
              if (typeof payload.title === "string" && payload.title.trim()) {
                updatedTitle = payload.title.trim();
              }
              patchAssistant(
                (t) => ({ ...t, kind: "build", statusText: "Rendering in Dev Server..." }),
                {
                  html: codeHtml,
                  title: existingProject && prevHistory.length > 0 ? existingProject.title : updatedTitle || latestProject.title,
                  prompt: cleanPrompt,
                },
              );
              setRightPane("preview");
              setPreviewKey((k) => k + 1);
            } else if (payload.type === "done") {
              const finalText =
                streamedText.trim() ||
                (typeof payload.explanation === "string" ? payload.explanation.trim() : "") ||
                (turnKind === "chat"
                  ? "You're welcome! Let me know what you'd like to adjust or build next."
                  : "Updated the live dev server with your changes.");
              const finalHtml =
                typeof payload.html === "string" && payload.html.trim()
                  ? payload.html
                  : updatedHtml;
              const finalTitle =
                typeof payload.title === "string" && payload.title.trim()
                  ? payload.title.trim()
                  : updatedTitle;

              patchAssistant(
                (t) => ({
                  ...t,
                  kind: turnKind,
                  text: finalText,
                  thinking: streamedThinking || undefined,
                  statusText: undefined,
                }),
                finalHtml
                  ? {
                      html: finalHtml,
                      title: existingProject && prevHistory.length > 0 ? existingProject.title : finalTitle || latestProject.title,
                      explanation: finalText,
                    }
                  : { explanation: finalText },
              );
              if (finalHtml) {
                setPreviewKey((k) => k + 1);
              }
            } else if (payload.type === "error") {
              streamError = String(payload.error || "App builder failed.");
            }
          } catch {
            // ignore malformed chunk
          }
        }
      }

      if (streamError) {
        patchAssistant((t) => ({
          ...t,
          text: streamError || "Could not complete request.",
          statusText: undefined,
          isError: true,
        }));
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        patchAssistant((t) => ({
          ...t,
          text: t.text || "Stopped generation.",
          statusText: undefined,
        }));
      } else {
        patchAssistant((t) => ({
          ...t,
          text: formatClientFetchError(err, "Could not reach App Builder."),
          statusText: undefined,
          isError: true,
        }));
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
    }
  };

  const handleNewBlank = () => {
    const proj: SandboxProject = {
      id: createId("app"),
      title: `Untitled App ${projects.length + 1}`,
      prompt: "",
      html: DEFAULT_HTML,
      explanation: "Blank interactive starter template.",
      updatedAt: Date.now(),
      history: [],
    };
    onSaveProject(proj);
    setActiveId(proj.id);
    setRightPane("preview");
    setPreviewKey((k) => k + 1);
  };

  const handleCodeEdit = (nextHtml: string) => {
    if (activeProject) {
      onSaveProject({ ...activeProject, html: nextHtml, updatedAt: Date.now() });
    } else {
      const proj: SandboxProject = {
        id: createId("app"),
        title: "Custom Sandbox App",
        prompt: "",
        html: nextHtml,
        explanation: "Edited manually.",
        updatedAt: Date.now(),
        history: [],
      };
      onSaveProject(proj);
      setActiveId(proj.id);
    }
  };

  const handleCopyCode = async () => {
    await navigator.clipboard.writeText(currentHtml);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const previewSlug = (activeProject?.title || "live-sandbox")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

  const previewWidthClass =
    device === "mobile" ? "w-[390px]" : device === "tablet" ? "w-[768px]" : "w-full";

  return (
    <div className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-[#F6F7F9] dark:bg-[#0B0F14]">
      {/* Google AI Studio-Style Full-Bleed Top Studio Header */}
      <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white px-3.5 dark:border-slate-800 dark:bg-[#10161D]">
        {/* Left: Back Button (returns to previous tab) + Project Switcher */}
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            onClick={onBack}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            title={`Back to ${previousTabLabel}`}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back</span>
          </button>

          <div className="h-4 w-px bg-slate-200 dark:bg-slate-700" />

          <select
            value={activeId ?? ""}
            onChange={(e) => {
              const val = e.target.value;
              setActiveId(val || null);
              setPreviewKey((k) => k + 1);
            }}
            className="h-8 max-w-[200px] truncate rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-semibold text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
          >
            {projects.length === 0 && <option value="">New App</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>

          <button
            onClick={handleNewBlank}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-slate-200 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            title="Start a fresh app"
          >
            <Plus className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">New App</span>
          </button>

          {activeProject && (
            <button
              onClick={() => {
                onDeleteProject(activeProject.id);
                setActiveId(projects.find((p) => p.id !== activeProject.id)?.id ?? null);
              }}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-red-600 dark:hover:bg-slate-800"
              title="Delete current app"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Center: Dev Server / Code / Terminal Switcher */}
        <div className="flex items-center rounded-lg bg-slate-100 p-0.5 dark:bg-slate-900">
          {(
            [
              { id: "preview", label: "Dev Server", icon: Eye },
              { id: "code", label: "Code", icon: Code2 },
              { id: "terminal", label: "Terminal", icon: Terminal },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                onClick={() => setRightPane(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                  rightPane === tab.id
                    ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                    : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Right: Device Toggle, Reload, Export & Deploy */}
        <div className="flex shrink-0 items-center gap-2">
          {rightPane === "preview" && (
            <div className="hidden items-center rounded-lg bg-slate-100 p-0.5 md:flex dark:bg-slate-900">
              <button
                onClick={() => setDevice("desktop")}
                className={`rounded p-1.5 ${
                  device === "desktop"
                    ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                    : "text-slate-500"
                }`}
                aria-label="Desktop view"
              >
                <Monitor className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => setDevice("tablet")}
                className={`rounded p-1.5 ${
                  device === "tablet"
                    ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                    : "text-slate-500"
                }`}
                aria-label="Tablet view"
              >
                <Tablet className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => setDevice("mobile")}
                className={`rounded p-1.5 ${
                  device === "mobile"
                    ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                    : "text-slate-500"
                }`}
                aria-label="Mobile view"
              >
                <Smartphone className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <button
            onClick={() => setPreviewKey((k) => k + 1)}
            title="Reload dev server preview"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          <button
            onClick={() => setShowDeploy((v) => !v)}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-slate-900 px-3 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap dark:bg-teal-600 dark:hover:bg-teal-500"
          >
            <Rocket className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Export</span>
          </button>
        </div>
      </header>

      {/* Main Two-Pane Studio Layout: Left Build Chat + Right Big Dev Server */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* LEFT PANE: Build Chat */}
        <section className="flex w-full shrink-0 flex-col border-r border-slate-200 bg-white md:w-[360px] lg:w-[400px] dark:border-slate-800 dark:bg-[#10161D]">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2.5 text-xs dark:border-slate-800">
            <span className="font-display font-semibold text-slate-900 dark:text-white">
              App Builder Chat
            </span>
            <span className="font-mono text-[11px] text-slate-500">
              {settings.engineMode === "local" ? "Local GGUF" : "Cloud AI"}
            </span>
          </div>

          {/* Chat Timeline */}
          <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3">
            {chatHistory.length === 0 ? (
              <div className="space-y-3">
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-[#0B0F14]">
                  <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    What would you like to build?
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                    Describe your app in any language. IGORA AI generates complete HTML, Tailwind
                    CSS, and JavaScript and renders it live on the right.
                  </p>
                </div>
                <div className="space-y-1.5">
                  <p className="text-[11px] font-medium text-slate-500">Try a starter prompt:</p>
                  {STARTER_PROMPTS.map((sp) => (
                    <button
                      key={sp}
                      disabled={loading}
                      onClick={() => void handleBuild(sp, true)}
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-left text-xs text-slate-700 transition-colors hover:border-teal-500 hover:bg-teal-50/40 dark:border-slate-800 dark:bg-[#0B0F14] dark:text-slate-300 dark:hover:border-teal-600"
                    >
                      {sp}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              chatHistory.map((turn) => (
                <div
                  key={turn.id}
                  className={`flex flex-col ${turn.role === "user" ? "items-end" : "items-start"}`}
                >
                  <div
                    className={`max-w-[95%] rounded-xl px-3.5 py-2.5 text-xs leading-relaxed ${
                      turn.role === "user"
                        ? "bg-slate-900 text-white dark:bg-teal-700"
                        : turn.isError
                          ? "border border-red-200 bg-red-50 text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-200"
                          : "border border-slate-200 bg-slate-50 text-slate-800 dark:border-slate-800 dark:bg-[#0B0F14] dark:text-slate-200"
                    }`}
                  >
                    {turn.thinking && (
                      <div className="mb-2 border-b border-slate-200/80 pb-2 dark:border-slate-700/80">
                        <button
                          onClick={() =>
                            setExpandedThinking((prev) => ({
                              ...prev,
                              [turn.id]: !prev[turn.id],
                            }))
                          }
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-teal-700 dark:text-teal-400"
                        >
                          {expandedThinking[turn.id] ? (
                            <ChevronDown className="h-3 w-3" />
                          ) : (
                            <ChevronRight className="h-3 w-3" />
                          )}
                          <Brain className="h-3 w-3" />
                          {turn.statusText && !turn.text ? "Thinking..." : "Thought process"}
                        </button>
                        {expandedThinking[turn.id] && (
                          <p className="mt-1.5 max-h-48 overflow-y-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                            {turn.thinking}
                          </p>
                        )}
                      </div>
                    )}
                    {turn.text ? (
                      <div className="igora-prose text-xs leading-relaxed">
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>{turn.text}</ReactMarkdown>
                      </div>
                    ) : (
                      <p className="text-[11px] text-teal-700 dark:text-teal-400">
                        {turn.statusText || "Working..."}
                      </p>
                    )}
                    {turn.statusText && turn.text && (
                      <p className="mt-1.5 text-[11px] text-teal-700 dark:text-teal-400">
                        {turn.statusText}
                      </p>
                    )}
                  </div>
                </div>
              ))
            )}
            <div ref={chatEndRef} />
          </div>

          {/* Quick Follow-Up Chips when an app is active */}
          {chatHistory.length > 0 && !loading && (
            <div className="flex flex-wrap gap-1.5 border-t border-slate-100 px-3 pt-2 dark:border-slate-800/80">
              {["Add dark mode toggle", "Polish styling & spacing", "Explain how it works"].map(
                (chip) => (
                  <button
                    key={chip}
                    onClick={() => void handleBuild(chip)}
                    className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-600 hover:border-teal-500 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-teal-500"
                  >
                    {chip}
                  </button>
                ),
              )}
            </div>
          )}

          {/* Left Chat Composer */}
          <div className="border-t border-slate-200 p-3 dark:border-slate-800">
            <div className="rounded-xl border border-slate-200 bg-[#F6F7F9] focus-within:border-teal-600 dark:border-slate-700 dark:bg-[#0B0F14]">
              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleBuild();
                  }
                }}
                rows={3}
                placeholder={
                  chatHistory.length > 0
                    ? "Chat, ask a question, or request follow-up edits..."
                    : "Describe the app you want to build..."
                }
                className="w-full resize-none bg-transparent px-3 pt-2.5 pb-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none dark:text-slate-100"
              />
              <div className="flex items-center justify-between gap-2 px-2.5 pb-2">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onUpdateSettings({ thinkingMode: !settings.thinkingMode })}
                    className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium ${
                      settings.thinkingMode
                        ? "bg-teal-600/15 text-teal-800 dark:bg-teal-500/20 dark:text-teal-300"
                        : "text-slate-500 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-800"
                    }`}
                    title="Show live Thinking Mode reasoning in Build Chat"
                  >
                    <Brain className="h-3.5 w-3.5" />
                    Think
                  </button>
                  <button
                    type="button"
                    onClick={() => setUseWebSearch((v) => !v)}
                    className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium ${
                      useWebSearch
                        ? "bg-teal-600/15 text-teal-800 dark:bg-teal-500/20 dark:text-teal-300"
                        : "text-slate-500 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-800"
                    }`}
                    title="Ground app content using live web search"
                  >
                    <Globe className="h-3.5 w-3.5" />
                    Web
                  </button>
                </div>
                {loading ? (
                  <button
                    type="button"
                    onClick={() => abortRef.current?.abort()}
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-slate-900 px-3 text-xs font-medium text-white hover:bg-slate-800 dark:bg-slate-200 dark:text-slate-900"
                  >
                    <Square className="h-3 w-3 fill-current" />
                    Stop
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!prompt.trim()}
                    onClick={() => void handleBuild()}
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-slate-900 px-3 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-40 dark:bg-teal-600 dark:hover:bg-teal-500"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                    Send
                  </button>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* RIGHT PANE: Big Live Dev Server / Code / Terminal */}
        <section className="hidden min-w-0 flex-1 flex-col overflow-hidden md:flex">
          {rightPane === "preview" && (
            <div className="flex min-h-0 flex-1 flex-col bg-slate-200/75 dark:bg-[#070A0E]">
              {/* Subtle Live Dev Server Address Bar */}
              <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-slate-100 px-3 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-[#0E141B] dark:text-slate-400">
                <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-slate-200 bg-white px-2.5 py-1 font-mono dark:border-slate-700 dark:bg-[#0B0F14]">
                  <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
                  <span className="truncate">
                    http://localhost:3000/sandbox/{previewSlug || "app"}
                  </span>
                </div>
                <span className="shrink-0 font-mono uppercase">{device}</span>
              </div>

              {/* Big Full-Height Live Preview Canvas */}
              <div className="flex min-h-0 flex-1 justify-center overflow-auto p-3">
                <div
                  className={`${previewWidthClass} h-full min-h-[480px] max-w-full overflow-hidden rounded-xl border border-slate-300 bg-white shadow-sm transition-all dark:border-slate-700`}
                >
                  <iframe
                    key={previewKey}
                    title="IGORA Live Dev Server"
                    sandbox="allow-scripts allow-forms allow-modals"
                    srcDoc={currentHtml}
                    className="h-full w-full border-0 bg-white"
                  />
                </div>
              </div>
            </div>
          )}

          {rightPane === "code" && (
            <div className="flex min-h-0 flex-1 flex-col bg-[#0B111A]">
              <div className="flex h-9 shrink-0 items-center justify-between border-b border-slate-800 px-3.5 text-xs text-slate-400">
                <span className="font-mono">index.html</span>
                <div className="flex items-center gap-3">
                  <button
                    onClick={handleCopyCode}
                    className="inline-flex items-center gap-1 text-slate-300 hover:text-white"
                  >
                    {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copied ? "Copied" : "Copy"}
                  </button>
                  <button
                    onClick={() =>
                      downloadTextFile(`${previewSlug || "igora-app"}.html`, currentHtml, "text/html")
                    }
                    className="inline-flex items-center gap-1 text-slate-300 hover:text-white"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download
                  </button>
                </div>
              </div>
              <textarea
                value={currentHtml}
                onChange={(e) => handleCodeEdit(e.target.value)}
                spellCheck={false}
                className="flex-1 resize-none bg-[#0B111A] p-4 font-mono text-xs leading-relaxed text-slate-200 focus:outline-none"
              />
            </div>
          )}

          {rightPane === "terminal" && (
            <TerminalRunner
              googleAccessToken={googleAccessToken}
              googleUserEmail={googleUserEmail}
            />
          )}
        </section>

        {/* Export & Deploy Drawer */}
        {showDeploy && (
          <aside className="flex w-72 shrink-0 flex-col border-l border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#10161D]">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3 dark:border-slate-800">
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                Export &amp; Deploy
              </h3>
              <button
                onClick={() => setShowDeploy(false)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-3 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              Your app runs live in the dev server as a standalone HTML5 + Tailwind bundle ready for
              export or static hosting.
            </p>
            <div className="mt-4 flex flex-col gap-2">
              <button
                onClick={() =>
                  downloadTextFile(`${previewSlug || "igora-app"}.html`, currentHtml, "text/html")
                }
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-teal-600 px-3 py-2 text-xs font-medium text-white hover:bg-teal-700"
              >
                <Download className="h-3.5 w-3.5" />
                Download Standalone HTML
              </button>
              <button
                onClick={() =>
                  downloadTextFile(
                    `${previewSlug || "igora-app"}.json`,
                    JSON.stringify(activeProject || { title: "IGORA App", html: currentHtml }, null, 2),
                    "application/json",
                  )
                }
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                Export Project JSON
              </button>
            </div>
            <div className="mt-5 border-t border-slate-200 pt-4 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400">
              <p className="font-semibold text-slate-900 dark:text-slate-200">Local dev command</p>
              <pre className="mt-2 rounded-md bg-slate-900 p-2.5 font-mono text-[11px] text-slate-200">
                npx serve .
              </pre>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
