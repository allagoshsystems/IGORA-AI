/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from "react";
import type { User } from "firebase/auth";
import {
  Code2,
  FolderKanban,
  GitBranch,
  Globe,
  Image as ImageIcon,
  Mail,
  Menu,
  MessageSquare,
  Moon,
  Plus,
  Server,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import type {
  ChatSession,
  EmailDraft,
  GeneratedImageItem,
  MemoryItem,
  SandboxProject,
  SystemSettings,
  WorkspaceAttachedContext,
  WorkspaceTab,
} from "./types";
import {
  STORAGE_KEYS,
  createId,
  downloadTextFile,
  estimateTokens,
  exportEmailsToCsv,
  loadAllData,
  safeWriteJson,
} from "./lib/storage";
import {
  clearCachedGoogleToken,
  googleWorkspaceSignIn,
  googleWorkspaceSignOut,
  initGoogleAuth,
} from "./lib/googleAuth";
import { ChatWorkspace } from "./components/ChatWorkspace";
import { EmailStudio } from "./components/EmailStudio";
import { AppBuilder } from "./components/AppBuilder";
import { ImageStudio } from "./components/ImageStudio";
import { WebTools } from "./components/WebTools";
import { SystemHub } from "./components/SystemHub";
import { GoogleWorkspacePanel } from "./components/GoogleWorkspacePanel";
import {
  apiUrl,
  getApiBaseUrl,
  inferGhcrDockerCommand,
  isPagesWithoutBackend,
  setApiBaseUrl,
} from "./lib/apiBase";

function createNewChat(): ChatSession {
  const now = Date.now();
  return {
    id: createId("chat"),
    title: "New Chat",
    createdAt: now,
    updatedAt: now,
    messages: [],
    totalTokens: 0,
  };
}

const NAV_ITEMS: Array<{ id: WorkspaceTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: "chat", label: "Chat & Memory", icon: MessageSquare },
  { id: "builder", label: "App Builder", icon: Code2 },
  { id: "workspace", label: "Google Workspace", icon: FolderKanban },
  { id: "email", label: "Email Studio", icon: Mail },
  { id: "images", label: "Image Studio", icon: ImageIcon },
  { id: "web", label: "Web & YouTube", icon: Globe },
  { id: "system", label: "Local GGUF & System", icon: Server },
];

export default function App() {
  const initial = useMemo(() => loadAllData(), []);

  const [chats, setChats] = useState<ChatSession[]>(() =>
    initial.chats.length > 0 ? initial.chats : [createNewChat()],
  );
  const [activeChatId, setActiveChatId] = useState<string>(
    () => initial.chats[0]?.id ?? "",
  );
  const [memories, setMemories] = useState<MemoryItem[]>(initial.memories);
  const [emails, setEmails] = useState<EmailDraft[]>(initial.emails);
  const [projects, setProjects] = useState<SandboxProject[]>(initial.projects);
  const [images, setImages] = useState<GeneratedImageItem[]>(initial.images);
  const [settings, setSettings] = useState<SystemSettings>(initial.settings);

  const [activeTab, setActiveTab] = useState<WorkspaceTab>("chat");
  const [previousTab, setPreviousTab] = useState<WorkspaceTab>("chat");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [chatSearch, setChatSearch] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);
  const [loadedModelFile, setLoadedModelFile] = useState<string | null>(null);
  const [visionModelFile, setVisionModelFile] = useState<string | null>(null);
  const [dualLoaded, setDualLoaded] = useState(false);
  const [needsPagesBackend, setNeedsPagesBackend] = useState<boolean>(() => isPagesWithoutBackend());
  const [quickBackendUrl, setQuickBackendUrl] = useState<string>(() => getApiBaseUrl());
  const [quickBackendMsg, setQuickBackendMsg] = useState<string | null>(null);
  const [copiedDockerCmd, setCopiedDockerCmd] = useState(false);

  // Google Workspace OAuth state (access token kept strictly in JS memory)
  const [googleUser, setGoogleUser] = useState<User | null>(null);
  const [googleAccessToken, setGoogleAccessToken] = useState<string | null>(null);
  const [isCheckingGoogleAuth, setIsCheckingGoogleAuth] = useState(true);
  const [isGoogleSigningIn, setIsGoogleSigningIn] = useState(false);
  const [googleAuthNotice, setGoogleAuthNotice] = useState<string | null>(null);
  const [workspaceContext, setWorkspaceContext] = useState<WorkspaceAttachedContext | null>(null);

  const navigateTab = (next: WorkspaceTab) => {
    if (next === "builder" && activeTab !== "builder") {
      setPreviousTab(activeTab);
    }
    setActiveTab(next);
    setSidebarOpen(false);
  };

  useEffect(() => {
    const unsubscribe = initGoogleAuth(
      (user, token) => {
        setGoogleUser(user);
        setGoogleAccessToken(token);
        setIsCheckingGoogleAuth(false);
      },
      () => {
        setGoogleUser(null);
        setGoogleAccessToken(null);
        setIsCheckingGoogleAuth(false);
      },
    );
    return () => unsubscribe();
  }, []);

  const handleGoogleSignIn = async () => {
    setGoogleAuthNotice(null);
    setIsGoogleSigningIn(true);
    try {
      const { user, accessToken } = await googleWorkspaceSignIn();
      setGoogleUser(user);
      setGoogleAccessToken(accessToken);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not sign in with Google.";
      setGoogleAuthNotice(msg);
    } finally {
      setIsGoogleSigningIn(false);
    }
  };

  const handleGoogleSignOut = async () => {
    setGoogleAuthNotice(null);
    await googleWorkspaceSignOut();
    setGoogleUser(null);
    setGoogleAccessToken(null);
  };

  const handleGoogleSessionExpired = () => {
    clearCachedGoogleToken();
    setGoogleAccessToken(null);
    setGoogleAuthNotice("Your Google Workspace session expired. Please sign in again to continue.");
  };

  useEffect(() => {
    let cancelled = false;
    const syncHealth = async (attempt = 0) => {
      try {
        const res = await fetch(apiUrl("/api/health"));
        const d = await res.json();
        if (cancelled) return;
        if (typeof d?.loadedModelFile === "string") {
          setLoadedModelFile(d.loadedModelFile);
        } else {
          setLoadedModelFile(null);
        }
        if (typeof d?.visionModelFile === "string") {
          setVisionModelFile(d.visionModelFile);
        } else {
          setVisionModelFile(null);
        }
        setDualLoaded(Boolean(d?.dualLoaded));
        if (d?.hasGeminiKey === false) {
          setSettings((prev) =>
            prev.engineMode === "cloud" ? { ...prev, engineMode: "local" } : prev,
          );
        }
        if (
          attempt < 6 &&
          (!d?.loadedModelFile ||
            d?.localServerStatus === "starting" ||
            d?.visionServerStatus === "starting")
        ) {
          setTimeout(() => void syncHealth(attempt + 1), 2200);
        }
      } catch {
        // ignore transient boot error
      }
    };
    void syncHealth();
    return () => {
      cancelled = true;
    };
  }, []);

  const effectiveChatId = chats.some((c) => c.id === activeChatId)
    ? activeChatId
    : chats[0]?.id ?? "";

  const activeChat =
    chats.find((c) => c.id === effectiveChatId) ?? chats[0];

  const parentChat = activeChat?.parentChatId
    ? chats.find((c) => c.id === activeChat.parentChatId)
    : undefined;

  // Apply Tailwind v4 .dark class on <html>
  useEffect(() => {
    const root = document.documentElement;
    if (settings.theme === "dark") {
      root.classList.add("dark");
    } else {
      root.classList.remove("dark");
    }
  }, [settings.theme]);

  // Persist workspace state to localStorage (debounced for chats/projects so streaming never stalls the UI)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      safeWriteJson(STORAGE_KEYS.chats, chats);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [chats]);

  useEffect(() => {
    safeWriteJson(STORAGE_KEYS.memories, memories);
  }, [memories]);

  useEffect(() => {
    safeWriteJson(STORAGE_KEYS.emails, emails);
  }, [emails]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      safeWriteJson(STORAGE_KEYS.projects, projects);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [projects]);

  useEffect(() => {
    const ok = safeWriteJson(STORAGE_KEYS.images, images);
    if (!ok && settings.autoCleanImagesOnLimit && images.length > 1) {
      setImages((prev) => prev.slice(0, Math.max(1, prev.length - 1)));
    }
  }, [images, settings.autoCleanImagesOnLimit]);

  useEffect(() => {
    safeWriteJson(STORAGE_KEYS.settings, settings);
  }, [settings]);

  const handleUpdateSettings = (partial: Partial<SystemSettings>) => {
    setSettings((prev) => ({
      ...prev,
      ...partial,
      localLlm: partial.localLlm ? { ...prev.localLlm, ...partial.localLlm } : prev.localLlm,
    }));
  };

  const handleNewChat = () => {
    const next = createNewChat();
    setChats((prev) => [next, ...prev]);
    setActiveChatId(next.id);
    setActiveTab("chat");
    setSidebarOpen(false);
  };

  const handleUpdateChat = (
    chatId: string,
    updater: (prev: ChatSession) => ChatSession,
  ) => {
    setChats((prev) => prev.map((c) => (c.id === chatId ? updater(c) : c)));
  };

  const handleBranchChat = (sourceChat: ChatSession, messageId: string) => {
    const cutIdx = sourceChat.messages.findIndex((m) => m.id === messageId);
    const sliced = cutIdx >= 0 ? sourceChat.messages.slice(0, cutIdx + 1) : [...sourceChat.messages];
    const clonedMessages = sliced.map((m) => ({ ...m, id: createId("msg") }));
    const totalTokens = clonedMessages.reduce(
      (sum, m) => sum + (m.tokens || estimateTokens(m.text)),
      0,
    );
    const branched: ChatSession = {
      id: createId("chat"),
      title: `${sourceChat.title.slice(0, 32)} (Branch)`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: clonedMessages,
      parentChatId: sourceChat.id,
      parentMessageId: messageId,
      totalTokens,
    };
    setChats((prev) => [branched, ...prev]);
    setActiveChatId(branched.id);
    setActiveTab("chat");
  };

  const handleDeleteChat = (chatId: string) => {
    setChats((prev) => {
      const remaining = prev.filter((c) => c.id !== chatId);
      if (remaining.length === 0) {
        const fresh = createNewChat();
        setActiveChatId(fresh.id);
        return [fresh];
      }
      if (effectiveChatId === chatId) {
        setActiveChatId(remaining[0].id);
      }
      return remaining;
    });
  };

  const handleSendContextToChat = (promptText: string) => {
    const now = Date.now();
    const fresh: ChatSession = {
      id: createId("chat"),
      title: promptText.slice(0, 42),
      createdAt: now,
      updatedAt: now,
      messages: [
        {
          id: createId("msg"),
          role: "user",
          text: promptText,
          timestamp: now,
          tokens: estimateTokens(promptText),
        },
      ],
      totalTokens: estimateTokens(promptText),
    };
    setChats((prev) => [fresh, ...prev]);
    setActiveChatId(fresh.id);
    setActiveTab("chat");
  };

  const handleAddMemory = (content: string) => {
    setMemories((prev) => [
      { id: createId("mem"), content, createdAt: Date.now(), enabled: true },
      ...prev,
    ]);
  };

  const handleSaveDraft = (draft: EmailDraft) => {
    setEmails((prev) => [draft, ...prev.filter((d) => d.id !== draft.id)]);
  };

  const handleSaveProject = (project: SandboxProject) => {
    setProjects((prev) => {
      const exists = prev.some((p) => p.id === project.id);
      return exists
        ? prev.map((p) => (p.id === project.id ? project : p))
        : [project, ...prev];
    });
  };

  const handleExportBackup = (): string => {
    return JSON.stringify(
      {
        app: "IGORA AI",
        exportedAt: new Date().toISOString(),
        chats,
        memories,
        emails,
        projects,
        images,
        settings,
      },
      null,
      2,
    );
  };

  const handleImportBackup = (jsonString: string): { ok: boolean; message: string } => {
    try {
      const parsed = JSON.parse(jsonString);
      if (Array.isArray(parsed.chats) && parsed.chats.length > 0) {
        setChats(parsed.chats);
        setActiveChatId(parsed.chats[0].id);
      }
      if (Array.isArray(parsed.memories)) setMemories(parsed.memories);
      if (Array.isArray(parsed.emails)) setEmails(parsed.emails);
      if (Array.isArray(parsed.projects)) setProjects(parsed.projects);
      if (Array.isArray(parsed.images)) setImages(parsed.images);
      return { ok: true, message: "Backup restored successfully." };
    } catch {
      return { ok: false, message: "Invalid JSON backup file." };
    }
  };

  const handleConfirmReset = () => {
    const fresh = createNewChat();
    setChats([fresh]);
    setActiveChatId(fresh.id);
    setMemories([]);
    setEmails([]);
    setProjects([]);
    setImages([]);
    setConfirmReset(false);
    Object.values(STORAGE_KEYS).forEach((k) => localStorage.removeItem(k));
  };

  const filteredChats = chats.filter((c) => {
    if (!chatSearch.trim()) return true;
    return c.title.toLowerCase().includes(chatSearch.toLowerCase());
  });

  const activeNavLabel = NAV_ITEMS.find((n) => n.id === activeTab)?.label ?? "IGORA AI";
  const previousTabLabel =
    NAV_ITEMS.find((n) => n.id === previousTab)?.label ?? "Chat & Memory";

  const handleAttachWorkspaceToChat = (ctx: WorkspaceAttachedContext) => {
    setWorkspaceContext(ctx);
    navigateTab("chat");
  };

  if (activeTab === "builder") {
    return (
      <div className="flex h-full w-full overflow-hidden bg-[#F6F7F9] text-slate-900 dark:bg-[#0B0F14] dark:text-slate-100">
        <AppBuilder
          projects={projects}
          memories={memories}
          settings={settings}
          previousTabLabel={previousTabLabel}
          googleAccessToken={googleAccessToken}
          googleUserEmail={googleUser?.email ?? null}
          onBack={() => setActiveTab(previousTab)}
          onSaveProject={handleSaveProject}
          onDeleteProject={(id) =>
            setProjects((prev) => prev.filter((p) => p.id !== id))
          }
          onUpdateSettings={handleUpdateSettings}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full w-full overflow-hidden bg-[#F6F7F9] text-slate-900 dark:bg-[#0B0F14] dark:text-slate-100">
      {/* Mobile backdrop */}
      {sidebarOpen && (
        <div
          onClick={() => setSidebarOpen(false)}
          className="fixed inset-0 z-30 bg-slate-950/40 lg:hidden"
        />
      )}

      {/* Left Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-64 shrink-0 flex-col border-r border-slate-200 bg-white transition-transform duration-200 lg:static lg:translate-x-0 dark:border-slate-800 dark:bg-[#10161D] ${
          sidebarOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        {/* Brand */}
        <div className="flex h-14 items-center justify-between border-b border-slate-200 px-4 dark:border-slate-800">
          <button
            onClick={() => navigateTab("chat")}
            className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap dark:text-white"
          >
            IGORA AI
          </button>
          <button
            onClick={() => setSidebarOpen(false)}
            className="rounded p-1 text-slate-500 lg:hidden"
            aria-label="Close sidebar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* New Chat Button */}
        <div className="p-3">
          <button
            onClick={handleNewChat}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 dark:bg-teal-600 dark:hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            New Chat
          </button>
        </div>

        {/* Primary Workspace Navigation */}
        <nav className="flex flex-col gap-0.5 px-2 pb-3 border-b border-slate-200 dark:border-slate-800">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => navigateTab(item.id)}
                className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? "bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-white"
                    : "text-slate-600 hover:bg-slate-50 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-200"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {item.label}
              </button>
            );
          })}
        </nav>

        {/* Chat History & Branches */}
        <div className="flex min-h-0 flex-1 flex-col px-2 pt-3">
          <div className="mb-1.5 flex items-center justify-between px-2">
            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
              History ({chats.length})
            </span>
          </div>
          {chats.length > 4 && (
            <div className="mb-2 px-1">
              <input
                value={chatSearch}
                onChange={(e) => setChatSearch(e.target.value)}
                placeholder="Search chats..."
                className="h-7 w-full rounded-md border border-slate-200 bg-slate-50 px-2.5 text-xs focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14]"
              />
            </div>
          )}
          <div className="flex-1 overflow-y-auto px-1 pb-2">
            {filteredChats.map((c) => {
              const selected = activeTab === "chat" && c.id === effectiveChatId;
              return (
                <div
                  key={c.id}
                  className={`group mb-0.5 flex items-center gap-1 rounded-lg px-2 py-1.5 ${
                    selected
                      ? "bg-teal-50 text-teal-900 dark:bg-teal-950/40 dark:text-teal-200"
                      : "text-slate-600 hover:bg-slate-50 dark:text-slate-400 dark:hover:bg-slate-800/50"
                  }`}
                >
                  <button
                    onClick={() => {
                      setActiveChatId(c.id);
                      navigateTab("chat");
                    }}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs"
                  >
                    {c.parentChatId && (
                      <GitBranch className="h-3 w-3 shrink-0 text-teal-600 dark:text-teal-400" />
                    )}
                    <span className="truncate">{c.title}</span>
                  </button>
                  <button
                    onClick={() => handleDeleteChat(c.id)}
                    className="rounded p-0.5 text-slate-400 opacity-0 hover:text-red-600 group-hover:opacity-100"
                    aria-label="Delete chat"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* Footer Brand Attribution */}
        <div className="border-t border-slate-200 px-4 py-3 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
          Mashariq Allagosh Systems
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Clean Minimal Top Bar */}
        <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 sm:px-5 dark:border-slate-800 dark:bg-[#10161D]">
          <div className="flex min-w-0 items-center gap-3">
            <button
              onClick={() => setSidebarOpen(true)}
              className="rounded-lg p-1.5 text-slate-600 hover:bg-slate-100 lg:hidden dark:text-slate-300 dark:hover:bg-slate-800"
              aria-label="Open menu"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="truncate text-sm font-semibold text-slate-900 dark:text-white">
              {activeTab === "chat" ? activeChat?.title || "Chat" : activeNavLabel}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              onClick={() => navigateTab("workspace")}
              className={`hidden sm:inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                googleUser && googleAccessToken
                  ? "border-teal-600/40 bg-teal-50 text-teal-800 hover:bg-teal-100 dark:border-teal-500/40 dark:bg-teal-950/40 dark:text-teal-300"
                  : "border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              }`}
            >
              <FolderKanban className="h-3.5 w-3.5" />
              {googleUser && googleAccessToken ? "Google Connected" : "Continue with Google"}
            </button>
            <button
              onClick={() => navigateTab("system")}
              className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              title={
                dualLoaded
                  ? `Primary: ${loadedModelFile} | Vision: ${visionModelFile}`
                  : loadedModelFile || "Local GGUF Runtime"
              }
            >
              {settings.engineMode === "local"
                ? dualLoaded
                  ? "Dual GGUF: Qwen3 + Vision"
                  : loadedModelFile
                    ? `GGUF: ${loadedModelFile.slice(0, 26)}`
                    : "Local GGUF"
                : "Cloud AI"}
            </button>
            <button
              onClick={() =>
                handleUpdateSettings({
                  theme: settings.theme === "dark" ? "light" : "dark",
                })
              }
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              aria-label="Toggle theme"
            >
              {settings.theme === "dark" ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </button>
          </div>
        </header>

        {/* Inline GitHub Pages Backend Bridge Bar (only shown on static github.io when unconfigured) */}
        {needsPagesBackend && (
          <div className="border-b border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-100">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="font-semibold">GitHub Pages Static Mode:</span>{" "}
                Connect your IGORA Dual-GGUF + Terminal backend (Codespace, Cloud Run, or{" "}
                <code className="font-mono">http://localhost:3000</code>) so Chat, App Builder, and Terminal can run.
              </div>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(inferGhcrDockerCommand());
                    setCopiedDockerCmd(true);
                    window.setTimeout(() => setCopiedDockerCmd(false), 2000);
                  } catch {
                    // ignore clipboard failure
                  }
                }}
                className="shrink-0 rounded-md border border-amber-400/70 bg-white/80 px-2.5 py-1 font-mono text-[11px] font-medium text-amber-950 hover:bg-white dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-100"
              >
                {copiedDockerCmd ? "Copied docker run!" : "Copy docker run (Dual GGUF)"}
              </button>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const saved = setApiBaseUrl(quickBackendUrl);
                if (!saved) {
                  setQuickBackendMsg("Enter a valid http:// or https:// backend URL.");
                  return;
                }
                setQuickBackendMsg("Connecting...");
                try {
                  const res = await fetch(apiUrl("/api/health"), { signal: AbortSignal.timeout(6000) });
                  const d = await res.json();
                  if (res.ok && d?.ok) {
                    setLoadedModelFile(typeof d.loadedModelFile === "string" ? d.loadedModelFile : null);
                    setVisionModelFile(typeof d.visionModelFile === "string" ? d.visionModelFile : null);
                    setDualLoaded(Boolean(d.dualLoaded));
                    setNeedsPagesBackend(false);
                    setQuickBackendMsg(null);
                  } else {
                    setQuickBackendMsg("Saved URL, but /api/health did not return OK.");
                  }
                } catch {
                  setQuickBackendMsg(
                    `Saved ${saved}, but could not reach /api/health yet. Ensure the IGORA server is running.`,
                  );
                }
              }}
              className="mt-2 flex flex-wrap items-center gap-2"
            >
              <input
                value={quickBackendUrl}
                onChange={(e) => setQuickBackendUrl(e.target.value)}
                placeholder="https://your-codespace-3000.app.github.dev or http://localhost:3000"
                className="h-8 min-w-[240px] flex-1 rounded-md border border-amber-300 bg-white px-2.5 font-mono text-xs text-slate-900 focus:border-teal-600 focus:outline-none dark:border-amber-800 dark:bg-[#0B0F14] dark:text-slate-100"
              />
              <button
                type="submit"
                className="h-8 rounded-md bg-slate-900 px-3 text-xs font-medium text-white hover:bg-slate-800 dark:bg-teal-600 dark:hover:bg-teal-500"
              >
                Connect Backend
              </button>
              <button
                type="button"
                onClick={() => navigateTab("system")}
                className="h-8 rounded-md border border-amber-300 px-2.5 text-xs font-medium hover:bg-amber-100/70 dark:border-amber-800 dark:hover:bg-amber-900/40"
              >
                External GGUF Settings
              </button>
            </form>
            {quickBackendMsg && (
              <p className="mt-1.5 text-[11px] font-medium text-amber-900 dark:text-amber-200">
                {quickBackendMsg}
              </p>
            )}
          </div>
        )}

        {/* Inline reset confirmation banner */}
        {confirmReset && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-red-200 bg-red-50 px-5 py-2.5 text-xs text-red-900 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200">
            <span>Clear all locally stored chats, memories, drafts, projects, and images?</span>
            <div className="flex items-center gap-2">
              <button
                onClick={handleConfirmReset}
                className="rounded-md bg-red-600 px-3 py-1 font-medium text-white hover:bg-red-700"
              >
                Clear All
              </button>
              <button
                onClick={() => setConfirmReset(false)}
                className="rounded-md border border-red-300 px-3 py-1 font-medium hover:bg-red-100 dark:border-red-800 dark:hover:bg-red-900/40"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Active Workspace Pane */}
        <main className="flex min-h-0 flex-1 overflow-hidden">
          {activeTab === "chat" && activeChat && (
            <ChatWorkspace
              chat={activeChat}
              parentChat={parentChat}
              memories={memories}
              settings={settings}
              workspaceContext={workspaceContext}
              googleAccessToken={googleAccessToken}
              googleUserEmail={googleUser?.email ?? null}
              onClearWorkspaceContext={() => setWorkspaceContext(null)}
              onUpdateChat={handleUpdateChat}
              onBranchChat={handleBranchChat}
              onSelectChat={(id) => setActiveChatId(id)}
              onAddMemory={handleAddMemory}
              onToggleMemory={(id) =>
                setMemories((prev) =>
                  prev.map((m) => (m.id === id ? { ...m, enabled: !m.enabled } : m)),
                )
              }
              onDeleteMemory={(id) =>
                setMemories((prev) => prev.filter((m) => m.id !== id))
              }
              onUpdateSettings={handleUpdateSettings}
              onNavigateTab={navigateTab}
            />
          )}

          {activeTab === "workspace" && (
            <GoogleWorkspacePanel
              user={googleUser}
              accessToken={googleAccessToken}
              isCheckingAuth={isCheckingGoogleAuth}
              isSigningIn={isGoogleSigningIn}
              authNotice={googleAuthNotice}
              onSignIn={handleGoogleSignIn}
              onSignOut={handleGoogleSignOut}
              onSessionExpired={handleGoogleSessionExpired}
              onAttachContextToChat={handleAttachWorkspaceToChat}
            />
          )}

          {activeTab === "email" && (
            <EmailStudio
              drafts={emails}
              memories={memories}
              settings={settings}
              onSaveDraft={handleSaveDraft}
              onDeleteDraft={(id) =>
                setEmails((prev) => prev.filter((d) => d.id !== id))
              }
              onSendToChat={handleSendContextToChat}
            />
          )}

          {activeTab === "images" && (
            <ImageStudio
              images={images}
              onAddImage={(img) => setImages((prev) => [img, ...prev])}
              onDeleteImage={(id) =>
                setImages((prev) => prev.filter((i) => i.id !== id))
              }
              onClearImages={() => setImages([])}
            />
          )}

          {activeTab === "web" && (
            <WebTools
              settings={settings}
              onSendToChat={handleSendContextToChat}
              onAddMemory={handleAddMemory}
            />
          )}

          {activeTab === "system" && (
            <SystemHub
              settings={settings}
              onUpdateSettings={handleUpdateSettings}
              onCleanImages={() => setImages([])}
              onPruneDrafts={() => setEmails((prev) => prev.slice(0, 10))}
              onResetWorkspace={() => setConfirmReset(true)}
              onExportBackup={handleExportBackup}
              onImportBackup={handleImportBackup}
              onExportEmailsCsv={() =>
                downloadTextFile("igora-email-drafts.csv", exportEmailsToCsv(emails), "text/csv")
              }
              onLocalModelChanged={(name, vision) => {
                setLoadedModelFile(name);
                if (vision !== undefined) {
                  setVisionModelFile(vision);
                  setDualLoaded(Boolean(name && vision));
                }
              }}
              onOpenGoogleWorkspace={() => navigateTab("workspace")}
              googleConnected={Boolean(googleUser && googleAccessToken)}
            />
          )}
        </main>
      </div>
    </div>
  );
}
