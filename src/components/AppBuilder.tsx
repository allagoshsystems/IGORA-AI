import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  ExternalLink,
  Eye,
  FileCode2,
  FileJson,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Monitor,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  Search,
  Smartphone,
  Square,
  Tablet,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type {
  AgentActivityItem,
  AgentTodoItem,
  BuilderActionRecord,
  BuilderChatTurn,
  MemoryItem,
  SandboxProject,
  SourceCitation,
  SystemSettings,
  ToolRunRecord,
  WorkspaceTreeNode,
} from "../types";
import { createId, downloadTextFile, formatBytes, formatClientFetchError } from "../lib/storage";
import { TerminalRunner } from "./TerminalRunner";
import { AgentActivityCard } from "./AgentActivityCard";
import { apiUrl, isPagesWithoutBackend, STATIC_PAGES_405_HELP } from "../lib/apiBase";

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
  <link rel="stylesheet" href="./styles/main.css" />
  <title>IGORA Live Dev Server</title>
</head>
<body class="bg-slate-50 text-slate-900 min-h-screen flex items-center justify-center p-6">
  <main class="max-w-lg w-full bg-white border border-slate-200 rounded-2xl p-7 shadow-sm">
    <p class="text-xs font-semibold uppercase tracking-wider text-teal-700">IGORA App Builder · Multi-File Workspace</p>
    <h1 class="mt-2 text-2xl font-bold tracking-tight text-slate-900">Live Dev Server Ready</h1>
    <p class="mt-2 text-sm leading-relaxed text-slate-600">
      Describe any app on the left. IGORA creates folders &amp; files, executes commands, checks the web when logic is needed, and deploys live right here.
    </p>
  </main>
  <script src="./src/app.js"></script>
</body>
</html>`;

const STARTER_PROMPTS = [
  "Build a multi-file Pomodoro focus timer with src/app.js, styles/main.css, tasks, and session stats",
  "Create a dark-mode personal expense tracker with folders src/components and live charts",
  "Build a Markdown notes studio with split preview, folders, and local save",
  "Create a clean scientific & unit converter app with history and verify syntax with node",
];

function getSourceDomain(url: string, explicitDomain?: string): string {
  if (explicitDomain) return explicitDomain.replace(/^www\./i, "");
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

function BuilderSourceIcon({
  url,
  domain,
  size = 15,
}: {
  url: string;
  domain?: string;
  size?: number;
}) {
  const [failed, setFailed] = useState(false);
  const host = getSourceDomain(url, domain);
  const faviconUrl = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`;

  if (failed || !host) {
    return (
      <span
        className="inline-flex shrink-0 items-center justify-center rounded-full bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300"
        style={{ width: size, height: size }}
      >
        <Globe className="h-2.5 w-2.5" />
      </span>
    );
  }

  return (
    <img
      src={faviconUrl}
      alt={host}
      width={size}
      height={size}
      loading="lazy"
      onError={() => setFailed(true)}
      className="shrink-0 rounded-full bg-white object-contain ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700"
      style={{ width: size, height: size }}
    />
  );
}

function getFileIcon(fileName: string) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".json")) {
    return <FileJson className="h-3.5 w-3.5 shrink-0 text-amber-400" />;
  }
  if (/\.(html|htm|css|js|mjs|ts|tsx|jsx|py|php)$/i.test(lower)) {
    return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-teal-400" />;
  }
  return <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />;
}

function collectFolderPaths(nodes: WorkspaceTreeNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    if (n.type === "folder") {
      out.push(n.path);
      if (n.children) out.push(...collectFolderPaths(n.children));
    }
  }
  return out;
}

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
  const [loading, setLoading] = useState(false);
  const [previewKey, setPreviewKey] = useState(0);
  const [copied, setCopied] = useState(false);
  const [showDeploy, setShowDeploy] = useState(false);
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});

  // Google AI Studio-Style Multi-File Code Explorer State
  const [tree, setTree] = useState<WorkspaceTreeNode[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({
    src: true,
    styles: true,
    components: true,
  });
  const [selectedFilePath, setSelectedFilePath] = useState<string>("index.html");
  const [fileContent, setFileContent] = useState<string>("");
  const [fileDirty, setFileDirty] = useState(false);
  const [fileSaving, setFileSaving] = useState(false);
  const [fileStatusMsg, setFileStatusMsg] = useState<string | null>(null);
  const [createMode, setCreateMode] = useState<"file" | "folder" | null>(null);
  const [newEntryPath, setNewEntryPath] = useState("");
  const [serverPreviewUrl, setServerPreviewUrl] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeId) ?? null,
    [projects, activeId],
  );

  const workspaceProjectId = activeProject?.id ?? "default_app";
  const currentHtml = activeProject?.html ?? DEFAULT_HTML;
  const chatHistory: BuilderChatTurn[] = activeProject?.history ?? [];

  const loadFile = useCallback(
    async (projId: string, relPath: string) => {
      if (isPagesWithoutBackend()) {
        setSelectedFilePath("index.html");
        setFileContent(currentHtml);
        setFileDirty(false);
        return;
      }
      try {
        const res = await fetch(
          apiUrl(
            `/api/builder/projects/${encodeURIComponent(projId)}/file?path=${encodeURIComponent(relPath)}`,
          ),
        );
        if (!res.ok) return;
        const data = await res.json();
        setSelectedFilePath(data.path || relPath);
        setFileContent(typeof data.content === "string" ? data.content : "");
        setFileDirty(false);
      } catch {
        // ignore transient read error
      }
    },
    [currentHtml],
  );

  const loadTree = useCallback(
    async (projId: string, openPath?: string) => {
      if (isPagesWithoutBackend()) {
        setTree([{ name: "index.html", path: "index.html", type: "file", size: currentHtml.length }]);
        setSelectedFilePath("index.html");
        setFileContent(currentHtml);
        setServerPreviewUrl(null);
        return;
      }
      setTreeLoading(true);
      try {
        const res = await fetch(
          apiUrl(`/api/builder/projects/${encodeURIComponent(projId)}/tree`),
        );
        if (!res.ok) return;
        const data = await res.json();
        const nextTree: WorkspaceTreeNode[] = Array.isArray(data.tree) ? data.tree : [];
        setTree(nextTree);
        if (typeof data.previewUrl === "string") {
          setServerPreviewUrl(data.previewUrl);
        }
        // Auto-expand discovered folders so explorer looks immediately rich
        const folders = collectFolderPaths(nextTree);
        if (folders.length > 0) {
          setExpandedFolders((prev) => {
            const merged = { ...prev };
            for (const f of folders) {
              if (!(f in merged)) merged[f] = true;
            }
            return merged;
          });
        }
        const target = openPath || selectedFilePath || "index.html";
        await loadFile(projId, target);
      } catch {
        // ignore transient fetch error
      } finally {
        setTreeLoading(false);
      }
    },
    [currentHtml, loadFile, selectedFilePath],
  );

  useEffect(() => {
    void loadTree(workspaceProjectId, "index.html");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceProjectId]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatHistory.length, loading]);

  const handleSaveCurrentFile = async (deployAfter = true) => {
    if (!selectedFilePath) return;
    if (isPagesWithoutBackend()) {
      if (activeProject) {
        onSaveProject({ ...activeProject, html: fileContent, updatedAt: Date.now() });
      }
      setFileDirty(false);
      setPreviewKey((k) => k + 1);
      return;
    }
    setFileSaving(true);
    try {
      const res = await fetch(
        apiUrl(`/api/builder/projects/${encodeURIComponent(workspaceProjectId)}/file`),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: selectedFilePath, content: fileContent }),
        },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Could not save file.");
      if (Array.isArray(data.tree)) setTree(data.tree);
      if (selectedFilePath === "index.html" && activeProject) {
        onSaveProject({ ...activeProject, html: fileContent, updatedAt: Date.now() });
      }
      setFileDirty(false);
      setFileStatusMsg(deployAfter ? "Saved & deployed to Dev Server" : "Saved");
      window.setTimeout(() => setFileStatusMsg(null), 2200);
      if (deployAfter) {
        setPreviewKey((k) => k + 1);
      }
    } catch (err) {
      setFileStatusMsg((err as Error)?.message || "Save failed");
    } finally {
      setFileSaving(false);
    }
  };

  const handleCreateEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newEntryPath.trim().replace(/^\/+/, "");
    if (!clean || !createMode) return;
    try {
      if (createMode === "folder") {
        const res = await fetch(
          apiUrl(`/api/builder/projects/${encodeURIComponent(workspaceProjectId)}/folder`),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: clean }),
          },
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || "Could not create folder.");
        if (Array.isArray(data.tree)) setTree(data.tree);
        setExpandedFolders((prev) => ({ ...prev, [clean]: true }));
      } else {
        const res = await fetch(
          apiUrl(`/api/builder/projects/${encodeURIComponent(workspaceProjectId)}/file`),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: clean, content: "" }),
          },
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || "Could not create file.");
        if (Array.isArray(data.tree)) setTree(data.tree);
        setSelectedFilePath(data.path || clean);
        setFileContent("");
        setFileDirty(false);
      }
      setCreateMode(null);
      setNewEntryPath("");
    } catch (err) {
      setFileStatusMsg((err as Error)?.message || "Create failed");
      window.setTimeout(() => setFileStatusMsg(null), 3000);
    }
  };

  const handleDeleteEntry = async (relPath: string) => {
    if (isPagesWithoutBackend()) return;
    try {
      const res = await fetch(
        apiUrl(
          `/api/builder/projects/${encodeURIComponent(workspaceProjectId)}/entry?path=${encodeURIComponent(relPath)}`,
        ),
        { method: "DELETE" },
      );
      const data = await res.json();
      if (!res.ok) return;
      if (Array.isArray(data.tree)) setTree(data.tree);
      if (selectedFilePath === relPath) {
        await loadFile(workspaceProjectId, "index.html");
      }
      setPreviewKey((k) => k + 1);
    } catch {
      // ignore
    }
  };

  const handleOpenFileFromChat = async (relPath: string) => {
    setRightPane("code");
    await loadFile(workspaceProjectId, relPath);
  };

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
      actions: [],
      toolRuns: [],
      sources: [],
      webSearchQueries: [],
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
    const patchAssistant = (
      updater: (t: BuilderChatTurn) => BuilderChatTurn,
      projectPatch?: Partial<SandboxProject>,
    ) => {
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
      const reqHeaders: Record<string, string> = { "Content-Type": "application/json" };
      if (googleAccessToken) reqHeaders.Authorization = `Bearer ${googleAccessToken}`;
      if (googleUserEmail) reqHeaders["x-google-user-email"] = googleUserEmail;

      const res = await fetch(apiUrl("/api/code/stream"), {
        method: "POST",
        headers: reqHeaders,
        signal: controller.signal,
        body: JSON.stringify({
          projectId: baseProject.id,
          prompt: cleanPrompt,
          history: prevHistory.slice(-10).map((t) => ({ role: t.role, text: t.text })),
          currentCode: existingProject ? existingProject.html : "",
          engineMode: settings.engineMode,
          thinkingMode: settings.thinkingMode,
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
      let actions: BuilderActionRecord[] = [];
      let activities: AgentActivityItem[] = [];
      let todos: AgentTodoItem[] = [];
      let toolRuns: ToolRunRecord[] = [];
      let sources: SourceCitation[] = [];
      let webSearchQueries: string[] = [];
      let deployedUrl: string | undefined;
      let streamError: string | null = null;
      let flushTimer: number | null = null;
      let pendingStatus: string | undefined;

      const flushStreamNow = () => {
        if (flushTimer !== null) {
          window.clearTimeout(flushTimer);
          flushTimer = null;
        }
        patchAssistant((t) => ({
          ...t,
          text: streamedText,
          thinking: streamedThinking || undefined,
          statusText: streamedText ? undefined : pendingStatus,
        }));
      };

      const scheduleStreamFlush = () => {
        if (flushTimer !== null) return;
        flushTimer = window.setTimeout(flushStreamNow, 35);
      };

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
              pendingStatus = payload.message;
              patchAssistant((t) => ({ ...t, statusText: payload.message }));
            } else if (payload.type === "todos" && Array.isArray(payload.todos)) {
              todos = payload.todos as AgentTodoItem[];
              patchAssistant((t) => ({ ...t, todos }));
            } else if (payload.type === "activity" && payload.activity) {
              const nextAct = payload.activity as AgentActivityItem;
              const existingIdx = activities.findIndex((a) => a.id === nextAct.id);
              activities =
                existingIdx === -1
                  ? [...activities, nextAct]
                  : activities.map((a, i) => (i === existingIdx ? nextAct : a));
              patchAssistant((t) => ({ ...t, activities }));
            } else if (payload.type === "web_search_start" && typeof payload.query === "string") {
              const q = payload.query.trim();
              if (q && !webSearchQueries.includes(q)) {
                webSearchQueries = [...webSearchQueries, q];
              }
              pendingStatus = `Wait a minute, let me check "${q}"...`;
              patchAssistant((t) => ({
                ...t,
                activeSearchQuery: q,
                webSearchQueries,
                statusText: pendingStatus,
              }));
            } else if (payload.type === "web_sources" && Array.isArray(payload.sources)) {
              sources = payload.sources as SourceCitation[];
              pendingStatus = "Applying verified web logic...";
              patchAssistant((t) => ({
                ...t,
                sources,
                activeSearchQuery: undefined,
                webSearchQueries,
                statusText: pendingStatus,
              }));
            } else if (payload.type === "workspace_action" && payload.action) {
              actions = [...actions, payload.action as BuilderActionRecord];
              patchAssistant((t) => ({ ...t, actions }));
            } else if (payload.type === "workspace_tree" && Array.isArray(payload.tree)) {
              setTree(payload.tree as WorkspaceTreeNode[]);
              if (typeof payload.previewUrl === "string") {
                setServerPreviewUrl(payload.previewUrl);
              }
            } else if (payload.type === "tool_run" && payload.toolRun) {
              toolRuns = [...toolRuns, payload.toolRun as ToolRunRecord];
              patchAssistant((t) => ({ ...t, toolRuns }));
            } else if (payload.type === "thinking" && typeof payload.text === "string") {
              streamedThinking += payload.text;
              pendingStatus = turnKind === "chat" ? "Thinking..." : "Planning architecture...";
              scheduleStreamFlush();
            } else if (payload.type === "delta" && typeof payload.text === "string") {
              streamedText += payload.text;
              scheduleStreamFlush();
            } else if (payload.type === "deploy") {
              if (typeof payload.previewUrl === "string") {
                deployedUrl = payload.previewUrl;
                setServerPreviewUrl(payload.previewUrl);
              }
              if (Array.isArray(payload.tree)) {
                setTree(payload.tree as WorkspaceTreeNode[]);
              }
              patchAssistant((t) => ({ ...t, deployedUrl }));
              setRightPane("preview");
              setPreviewKey((k) => k + 1);
            } else if (payload.type === "code" && typeof payload.html === "string") {
              const codeHtml: string = payload.html;
              updatedHtml = codeHtml;
              if (typeof payload.title === "string" && payload.title.trim()) {
                updatedTitle = payload.title.trim();
              }
              if (Array.isArray(payload.tree)) {
                setTree(payload.tree as WorkspaceTreeNode[]);
              }
              if (typeof payload.previewUrl === "string") {
                deployedUrl = payload.previewUrl;
                setServerPreviewUrl(payload.previewUrl);
              }
              patchAssistant(
                (t) => ({ ...t, kind: "build", deployedUrl, statusText: "Rendering in Dev Server..." }),
                {
                  html: codeHtml,
                  title:
                    existingProject && prevHistory.length > 0
                      ? existingProject.title
                      : updatedTitle || latestProject.title,
                  prompt: cleanPrompt,
                },
              );
              setRightPane("preview");
              setPreviewKey((k) => k + 1);
            } else if (payload.type === "done") {
              if (flushTimer !== null) {
                window.clearTimeout(flushTimer);
                flushTimer = null;
              }
              const finalText =
                streamedText.trim() ||
                (typeof payload.explanation === "string" ? payload.explanation.trim() : "") ||
                (turnKind === "chat"
                  ? "You're welcome! Let me know what you'd like to adjust or build next."
                  : "Updated project files and deployed to the live Dev Server.");
              const finalHtml =
                typeof payload.html === "string" && payload.html.trim()
                  ? payload.html
                  : updatedHtml;
              const finalTitle =
                typeof payload.title === "string" && payload.title.trim()
                  ? payload.title.trim()
                  : updatedTitle;
              if (Array.isArray(payload.sources) && payload.sources.length > 0) {
                sources = payload.sources as SourceCitation[];
              }
              if (Array.isArray(payload.activities) && payload.activities.length > 0) {
                activities = payload.activities as AgentActivityItem[];
              }
              if (Array.isArray(payload.todos) && payload.todos.length > 0) {
                todos = payload.todos as AgentTodoItem[];
              }
              if (Array.isArray(payload.tree)) {
                setTree(payload.tree as WorkspaceTreeNode[]);
              }
              if (typeof payload.previewUrl === "string") {
                deployedUrl = payload.previewUrl;
                setServerPreviewUrl(payload.previewUrl);
              }

              patchAssistant(
                (t) => ({
                  ...t,
                  kind: turnKind,
                  text: finalText,
                  thinking: streamedThinking || undefined,
                  todos: todos.length > 0 ? todos : undefined,
                  activities: activities.length > 0 ? activities : undefined,
                  statusText: undefined,
                  activeSearchQuery: undefined,
                  webSearchQueries: webSearchQueries.length > 0 ? webSearchQueries : undefined,
                  sources,
                  actions,
                  toolRuns,
                  deployedUrl,
                }),
                finalHtml
                  ? {
                      html: finalHtml,
                      title:
                        existingProject && prevHistory.length > 0
                          ? existingProject.title
                          : finalTitle || latestProject.title,
                      explanation: finalText,
                    }
                  : { explanation: finalText },
              );
              await loadFile(baseProject.id, selectedFilePath || "index.html");
              if (finalHtml || deployedUrl) {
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

      if (flushTimer !== null) {
        window.clearTimeout(flushTimer);
        flushTimer = null;
      }

      if (streamError) {
        patchAssistant((t) => ({
          ...t,
          text: streamError || "Could not complete request.",
          statusText: undefined,
          activeSearchQuery: undefined,
          isError: true,
        }));
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        patchAssistant((t) => ({
          ...t,
          text: t.text || "Stopped generation.",
          statusText: undefined,
          activeSearchQuery: undefined,
        }));
      } else {
        patchAssistant((t) => ({
          ...t,
          text: formatClientFetchError(err, "Could not reach App Builder."),
          statusText: undefined,
          activeSearchQuery: undefined,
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
      explanation: "Multi-file interactive starter workspace.",
      updatedAt: Date.now(),
      history: [],
    };
    onSaveProject(proj);
    setActiveId(proj.id);
    setSelectedFilePath("index.html");
    setRightPane("preview");
    setPreviewKey((k) => k + 1);
  };

  const handleCopyCode = async () => {
    await navigator.clipboard.writeText(fileContent || currentHtml);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const previewSlug = (activeProject?.title || "live-sandbox")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

  const previewWidthClass =
    device === "mobile" ? "w-[390px]" : device === "tablet" ? "w-[768px]" : "w-full";

  const liveIframeSrc =
    !isPagesWithoutBackend() && serverPreviewUrl
      ? apiUrl(`${serverPreviewUrl}?v=${previewKey}`)
      : null;

  const renderTreeNodes = (nodes: WorkspaceTreeNode[], depth = 0): React.ReactNode => {
    return nodes.map((node) => {
      if (node.type === "folder") {
        const isOpen = expandedFolders[node.path] ?? true;
        return (
          <div key={node.path}>
            <div
              className="group flex items-center justify-between rounded px-1.5 py-1 text-xs text-slate-300 hover:bg-slate-800/80"
              style={{ paddingLeft: `${depth * 12 + 6}px` }}
            >
              <button
                type="button"
                onClick={() =>
                  setExpandedFolders((prev) => ({ ...prev, [node.path]: !isOpen }))
                }
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                {isOpen ? (
                  <ChevronDown className="h-3 w-3 shrink-0 text-slate-500" />
                ) : (
                  <ChevronRight className="h-3 w-3 shrink-0 text-slate-500" />
                )}
                {isOpen ? (
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                ) : (
                  <Folder className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                )}
                <span className="truncate font-medium">{node.name}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleDeleteEntry(node.path)}
                className="hidden rounded p-0.5 text-slate-500 hover:text-red-400 group-hover:inline-flex"
                title={`Delete folder ${node.path}`}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
            {isOpen && node.children && node.children.length > 0 && (
              <div>{renderTreeNodes(node.children, depth + 1)}</div>
            )}
          </div>
        );
      }

      const isSelected = selectedFilePath === node.path;
      return (
        <div
          key={node.path}
          className={`group flex items-center justify-between rounded px-1.5 py-1 text-xs transition-colors ${
            isSelected
              ? "bg-teal-600/25 text-teal-200"
              : "text-slate-300 hover:bg-slate-800/80"
          }`}
          style={{ paddingLeft: `${depth * 12 + 20}px` }}
        >
          <button
            type="button"
            onClick={() => void loadFile(workspaceProjectId, node.path)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            {getFileIcon(node.name)}
            <span className="truncate font-mono text-[11px]">{node.name}</span>
          </button>
          <div className="flex shrink-0 items-center gap-1">
            {typeof node.size === "number" && (
              <span className="text-[10px] text-slate-500 group-hover:hidden">
                {formatBytes(node.size)}
              </span>
            )}
            {node.path !== "index.html" && (
              <button
                type="button"
                onClick={() => void handleDeleteEntry(node.path)}
                className="hidden rounded p-0.5 text-slate-500 hover:text-red-400 group-hover:inline-flex"
                title={`Delete ${node.path}`}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      );
    });
  };

  return (
    <div className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-[#F6F7F9] dark:bg-[#0B0F14]">
      {/* Google AI Studio-Style Top Studio Header */}
      <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white px-3.5 dark:border-slate-800 dark:bg-[#10161D]">
        {/* Left: Back Button + Project Switcher */}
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
            {projects.length === 0 && <option value="">Default App</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>

          <button
            onClick={handleNewBlank}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-slate-200 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            title="Start a fresh multi-file app"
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

        {/* Center: Dev Server / Code Explorer / Terminal Switcher */}
        <div className="flex items-center rounded-lg bg-slate-100 p-0.5 dark:bg-slate-900">
          {(
            [
              { id: "preview", label: "Dev Server", icon: Eye },
              { id: "code", label: "Code Explorer", icon: Code2 },
              { id: "terminal", label: "Terminal", icon: Terminal },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                onClick={() => {
                  setRightPane(tab.id);
                  if (tab.id === "code") {
                    void loadTree(workspaceProjectId, selectedFilePath);
                  }
                }}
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
            onClick={() => {
              setPreviewKey((k) => k + 1);
              void loadTree(workspaceProjectId, selectedFilePath);
            }}
            title="Deploy & reload live dev server"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          <button
            onClick={() => setShowDeploy((v) => !v)}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-slate-900 px-3 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap dark:bg-teal-600 dark:hover:bg-teal-500"
          >
            <Rocket className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Deploy</span>
          </button>
        </div>
      </header>

      {/* Main Two-Pane Studio Layout: Left Build Chat + Right Live Dev Server / Code Explorer / Terminal */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* LEFT PANE: Autonomous Build Agent Chat */}
        <section className="flex w-full shrink-0 flex-col border-r border-slate-200 bg-white md:w-[360px] lg:w-[400px] dark:border-slate-800 dark:bg-[#10161D]">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2.5 text-xs dark:border-slate-800">
            <span className="font-display font-semibold text-slate-900 dark:text-white">
              App Builder Agent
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
                    Google AI Studio-Style Multi-File Builder
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                    The agent creates folders &amp; files in Code Explorer, runs sandboxed terminal
                    commands, checks the web automatically when logic is needed, and deploys live to
                    the Dev Server.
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
                    className={`max-w-[96%] rounded-xl px-3.5 py-2.5 text-xs leading-relaxed ${
                      turn.role === "user"
                        ? "bg-slate-900 text-white dark:bg-teal-700"
                        : turn.isError
                          ? "border border-red-200 bg-red-50 text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-200"
                          : "border border-slate-200 bg-slate-50 text-slate-800 dark:border-slate-800 dark:bg-[#0B0F14] dark:text-slate-200"
                    }`}
                  >
                    {/* Live Thinking Process */}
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

                    {/* Live Tasks Checklist & Activity Timeline (Read, Search, Edit, Create, Run, Deploy) */}
                    <AgentActivityCard
                      todos={turn.todos}
                      activities={turn.activities}
                      compact
                      onOpenFile={(relPath) => void handleOpenFileFromChat(relPath)}
                      onOpenPreview={() => {
                        setRightPane("preview");
                        setPreviewKey((k) => k + 1);
                      }}
                    />

                    {/* Legacy fallback pills for older saved turns without unified activities */}
                    {(!turn.activities || turn.activities.length === 0) && (
                      <>
                        {turn.activeSearchQuery && (
                          <div className="mb-2 flex items-center gap-2 rounded-lg border border-teal-200/80 bg-teal-50/70 px-2.5 py-1.5 text-[11px] text-teal-900 dark:border-teal-900/50 dark:bg-teal-950/30 dark:text-teal-200">
                            <Search className="h-3 w-3 shrink-0 animate-pulse text-teal-600 dark:text-teal-400" />
                            <span className="truncate">
                              Wait a minute, let me check &ldquo;{turn.activeSearchQuery}&rdquo;...
                            </span>
                          </div>
                        )}

                        {!turn.activeSearchQuery &&
                          turn.webSearchQueries &&
                          turn.webSearchQueries.length > 0 && (
                            <div className="mb-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-900/80 dark:text-slate-300">
                              {turn.sources && turn.sources.length > 0 ? (
                                <span className="flex items-center -space-x-1">
                                  {turn.sources.slice(0, 4).map((src) => (
                                    <BuilderSourceIcon
                                      key={src.url}
                                      url={src.url}
                                      domain={src.domain}
                                      size={14}
                                    />
                                  ))}
                                </span>
                              ) : (
                                <Globe className="h-3 w-3 text-teal-500" />
                              )}
                              <span className="font-medium text-slate-800 dark:text-slate-200">
                                Checked web logic
                              </span>
                              <span className="truncate text-slate-500">
                                {turn.webSearchQueries.join(" · ")}
                              </span>
                            </div>
                          )}

                        {turn.actions && turn.actions.length > 0 && (
                          <div className="mb-2 flex flex-wrap gap-1.5">
                            {turn.actions.map((act) =>
                              act.kind === "write_file" ? (
                                <button
                                  key={act.id}
                                  type="button"
                                  onClick={() => void handleOpenFileFromChat(act.path)}
                                  className="inline-flex items-center gap-1 rounded-md border border-teal-200 bg-teal-50/70 px-2 py-0.5 font-mono text-[10px] text-teal-900 hover:bg-teal-100 dark:border-teal-800/70 dark:bg-teal-950/40 dark:text-teal-200"
                                  title={`Open ${act.path} in Code Explorer`}
                                >
                                  <FileCode2 className="h-3 w-3 shrink-0" />
                                  <span className="truncate max-w-[150px]">{act.path}</span>
                                </button>
                              ) : act.kind === "mkdir" ? (
                                <span
                                  key={act.id}
                                  className="inline-flex items-center gap-1 rounded-md border border-sky-200 bg-sky-50/70 px-2 py-0.5 font-mono text-[10px] text-sky-900 dark:border-sky-800/70 dark:bg-sky-950/40 dark:text-sky-200"
                                >
                                  <FolderPlus className="h-3 w-3 shrink-0" />
                                  <span>{act.path}/</span>
                                </span>
                              ) : (
                                <button
                                  key={act.id}
                                  type="button"
                                  onClick={() => {
                                    setRightPane("preview");
                                    setPreviewKey((k) => k + 1);
                                  }}
                                  className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50/70 px-2 py-0.5 font-mono text-[10px] text-emerald-900 hover:bg-emerald-100 dark:border-emerald-800/70 dark:bg-emerald-950/40 dark:text-emerald-200"
                                >
                                  <Rocket className="h-3 w-3 shrink-0" />
                                  <span>Dev Server Live</span>
                                </button>
                              ),
                            )}
                          </div>
                        )}
                      </>
                    )}

                    {/* Autonomous Terminal Command Execution Cards */}
                    {turn.toolRuns && turn.toolRuns.length > 0 && (
                      <div className="mb-2 space-y-1.5">
                        {turn.toolRuns.map((run) => (
                          <div
                            key={run.id}
                            className="overflow-hidden rounded-lg border border-slate-800 bg-[#0B111A] font-mono text-[10px] text-slate-200"
                          >
                            <div className="flex items-center justify-between gap-2 border-b border-slate-800 bg-slate-950/80 px-2.5 py-1">
                              <span className="flex min-w-0 items-center gap-1 truncate text-teal-400">
                                <Terminal className="h-3 w-3 shrink-0" />
                                <span className="truncate">$ {run.command}</span>
                              </span>
                              <span className={run.ok ? "text-emerald-400" : "text-amber-400"}>
                                {run.ok ? "exit 0" : `exit ${run.exitCode ?? "err"}`}
                              </span>
                            </div>
                            {(run.stdout || run.stderr || run.error) && (
                              <pre className="max-h-28 overflow-y-auto whitespace-pre-wrap px-2.5 py-1.5 text-[10px] text-slate-300">
                                {[run.stdout, run.stderr, run.error].filter(Boolean).join("\n")}
                              </pre>
                            )}
                          </div>
                        ))}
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

                    {/* Web Sources with Website Favicon Icons */}
                    {turn.sources && turn.sources.length > 0 && (
                      <div className="mt-2.5 border-t border-slate-200 pt-2 dark:border-slate-800">
                        <div className="flex flex-wrap gap-1.5">
                          {turn.sources.map((src) => {
                            const host = getSourceDomain(src.url, src.domain);
                            return (
                              <a
                                key={src.url}
                                href={src.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex max-w-[200px] items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[10px] text-slate-700 hover:border-teal-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                              >
                                <BuilderSourceIcon url={src.url} domain={src.domain} size={13} />
                                <span className="truncate">{src.title || host}</span>
                                <ExternalLink className="h-2.5 w-2.5 shrink-0 text-slate-400" />
                              </a>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              ))
            )}
            <div ref={chatEndRef} />
          </div>

          {/* Quick Follow-Up Chips */}
          {chatHistory.length > 0 && !loading && (
            <div className="flex flex-wrap gap-1.5 border-t border-slate-100 px-3 pt-2 dark:border-slate-800/80">
              {["Split JS into src/ folder", "Run syntax check & deploy", "Explain project files"].map(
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

          {/* Left Chat Composer (No manual Web button — agent decides web check autonomously) */}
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
                    ? "Ask to add folders/files, run commands, update UI, or chat..."
                    : "Describe the app, folders, or features to build..."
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

        {/* RIGHT PANE: Big Live Dev Server / Google AI Studio Code Explorer / Project Terminal */}
        <section className="hidden min-w-0 flex-1 flex-col overflow-hidden md:flex">
          {rightPane === "preview" && (
            <div className="flex min-h-0 flex-1 flex-col bg-slate-200/75 dark:bg-[#070A0E]">
              {/* Live Dev Server Address Bar */}
              <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-slate-100 px-3 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-[#0E141B] dark:text-slate-400">
                <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-slate-200 bg-white px-2.5 py-1 font-mono dark:border-slate-700 dark:bg-[#0B0F14]">
                  <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
                  <span className="truncate">
                    {serverPreviewUrl
                      ? `${window.location.origin}${serverPreviewUrl}`
                      : `http://localhost:3000/sandbox-preview/${workspaceProjectId}/`}
                  </span>
                </div>
                {liveIframeSrc && (
                  <a
                    href={liveIframeSrc}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-teal-700 hover:bg-slate-200 dark:text-teal-400 dark:hover:bg-slate-800"
                    title="Open live Dev Server in new tab"
                  >
                    <ExternalLink className="h-3 w-3" />
                    Open
                  </a>
                )}
                <span className="shrink-0 font-mono uppercase">{device}</span>
              </div>

              {/* Full-Height Live Multi-File Dev Server Preview */}
              <div className="flex min-h-0 flex-1 justify-center overflow-auto p-3">
                <div
                  className={`${previewWidthClass} h-full min-h-[480px] max-w-full overflow-hidden rounded-xl border border-slate-300 bg-white shadow-sm transition-all dark:border-slate-700`}
                >
                  {liveIframeSrc ? (
                    <iframe
                      key={previewKey}
                      title="IGORA Live Dev Server"
                      sandbox="allow-scripts allow-forms allow-modals"
                      src={liveIframeSrc}
                      className="h-full w-full border-0 bg-white"
                    />
                  ) : (
                    <iframe
                      key={previewKey}
                      title="IGORA Live Dev Server"
                      sandbox="allow-scripts allow-forms allow-modals"
                      srcDoc={currentHtml}
                      className="h-full w-full border-0 bg-white"
                    />
                  )}
                </div>
              </div>
            </div>
          )}

          {rightPane === "code" && (
            <div className="flex min-h-0 flex-1 overflow-hidden bg-[#0B111A] text-slate-200">
              {/* Google AI Studio-Style File & Folder Explorer Sidebar */}
              <aside className="flex w-60 shrink-0 flex-col border-r border-slate-800 bg-[#0E1520]">
                <div className="flex h-9 items-center justify-between border-b border-slate-800 px-3">
                  <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Explorer
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setCreateMode(createMode === "file" ? null : "file");
                        setNewEntryPath("src/");
                      }}
                      className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                      title="New file (e.g. src/utils.js)"
                    >
                      <FilePlus className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCreateMode(createMode === "folder" ? null : "folder");
                        setNewEntryPath("src/components");
                      }}
                      className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                      title="New folder (e.g. src/components)"
                    >
                      <FolderPlus className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void loadTree(workspaceProjectId, selectedFilePath)}
                      className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                      title="Refresh explorer"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${treeLoading ? "animate-spin" : ""}`} />
                    </button>
                  </div>
                </div>

                {createMode && (
                  <form
                    onSubmit={handleCreateEntry}
                    className="border-b border-slate-800 bg-slate-900/80 p-2"
                  >
                    <div className="mb-1 text-[10px] font-medium text-teal-400">
                      {createMode === "folder" ? "New folder path" : "New file path"}
                    </div>
                    <div className="flex gap-1">
                      <input
                        autoFocus
                        value={newEntryPath}
                        onChange={(e) => setNewEntryPath(e.target.value)}
                        placeholder={
                          createMode === "folder" ? "src/components" : "src/helper.js"
                        }
                        className="min-w-0 flex-1 rounded border border-slate-700 bg-[#0B111A] px-2 py-1 font-mono text-[11px] text-slate-100 focus:border-teal-500 focus:outline-none"
                      />
                      <button
                        type="submit"
                        className="rounded bg-teal-600 px-2 py-1 text-[10px] font-medium text-white hover:bg-teal-500"
                      >
                        Add
                      </button>
                    </div>
                  </form>
                )}

                <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
                  {tree.length === 0 ? (
                    <p className="px-2 py-3 text-[11px] text-slate-500">
                      {treeLoading ? "Loading workspace..." : "No files yet."}
                    </p>
                  ) : (
                    renderTreeNodes(tree)
                  )}
                </div>

                <div className="border-t border-slate-800 px-3 py-2 font-mono text-[10px] text-slate-500 truncate">
                  .igora-sandbox/apps/{workspaceProjectId}
                </div>
              </aside>

              {/* Multi-File Code Editor */}
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-slate-800 bg-[#0B111A] px-3.5 text-xs text-slate-400">
                  <div className="flex min-w-0 items-center gap-2">
                    {getFileIcon(selectedFilePath)}
                    <span className="truncate font-mono text-slate-200">{selectedFilePath}</span>
                    {fileDirty && (
                      <span
                        className="h-2 w-2 rounded-full bg-amber-400"
                        title="Unsaved changes"
                      />
                    )}
                    {fileStatusMsg && (
                      <span className="text-[11px] text-teal-400">{fileStatusMsg}</span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <button
                      type="button"
                      disabled={fileSaving}
                      onClick={() => void handleSaveCurrentFile(true)}
                      className="inline-flex items-center gap-1 rounded bg-teal-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-teal-500 disabled:opacity-50"
                      title="Save file and redeploy live Dev Server (Ctrl/Cmd+S)"
                    >
                      <Save className="h-3 w-3" />
                      {fileSaving ? "Saving..." : "Save & Deploy"}
                    </button>
                    <button
                      type="button"
                      onClick={handleCopyCode}
                      className="inline-flex items-center gap-1 text-slate-300 hover:text-white"
                    >
                      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copied ? "Copied" : "Copy"}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        downloadTextFile(
                          selectedFilePath.split("/").pop() || `${previewSlug || "igora-app"}.html`,
                          fileContent || currentHtml,
                          "text/plain",
                        )
                      }
                      className="inline-flex items-center gap-1 text-slate-300 hover:text-white"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download
                    </button>
                  </div>
                </div>
                <textarea
                  value={fileContent}
                  onChange={(e) => {
                    setFileContent(e.target.value);
                    setFileDirty(true);
                  }}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                      e.preventDefault();
                      void handleSaveCurrentFile(true);
                    }
                  }}
                  spellCheck={false}
                  className="flex-1 resize-none bg-[#0B111A] p-4 font-mono text-xs leading-relaxed text-slate-200 focus:outline-none"
                />
              </div>
            </div>
          )}

          {rightPane === "terminal" && (
            <TerminalRunner
              subDir={`apps/${workspaceProjectId}`}
              googleAccessToken={googleAccessToken}
              googleUserEmail={googleUserEmail}
              onCommandCompleted={() => {
                void loadTree(workspaceProjectId, selectedFilePath);
                setPreviewKey((k) => k + 1);
              }}
            />
          )}
        </section>

        {/* Deploy & Export Drawer */}
        {showDeploy && (
          <aside className="flex w-72 shrink-0 flex-col border-l border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#10161D]">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3 dark:border-slate-800">
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                Dev Server &amp; Export
              </h3>
              <button
                onClick={() => setShowDeploy(false)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-3 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              Your multi-file project in{" "}
              <code className="font-mono text-[11px]">.igora-sandbox/apps/{workspaceProjectId}</code>{" "}
              is served live on the Dev Server.
            </p>
            <div className="mt-4 flex flex-col gap-2">
              <button
                onClick={() => {
                  setRightPane("preview");
                  setPreviewKey((k) => k + 1);
                  setShowDeploy(false);
                }}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-teal-600 px-3 py-2 text-xs font-medium text-white hover:bg-teal-700"
              >
                <Rocket className="h-3.5 w-3.5" />
                Deploy / Refresh Dev Server
              </button>
              {liveIframeSrc && (
                <a
                  href={liveIframeSrc}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open Live App URL
                </a>
              )}
              <button
                onClick={() =>
                  downloadTextFile(`${previewSlug || "igora-app"}.html`, currentHtml, "text/html")
                }
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <Download className="h-3.5 w-3.5" />
                Download index.html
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
          </aside>
        )}
      </div>
    </div>
  );
}
