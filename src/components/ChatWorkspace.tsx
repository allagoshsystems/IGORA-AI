import React, { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowUp,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Film,
  GitBranch,
  Globe,
  Image as ImageIcon,
  Mic,
  MicOff,
  Paperclip,
  Plus,
  Search,
  Square,
  Terminal,
  Trash2,
  Volume2,
  VolumeX,
  X,
  Brain,
  ExternalLink,
  RotateCcw,
} from "lucide-react";
import { MAX_CHAT_TOKENS } from "../types";
import type {
  AgentActivityItem,
  AgentTodoItem,
  AttachmentPreview,
  ChatMessage,
  ChatSession,
  LibraryEntry,
  MemoryItem,
  SourceCitation,
  SpeedMode,
  SystemSettings,
  ToolRunRecord,
  WorkspaceAttachedContext,
  WorkspaceTab,
} from "../types";
import { createId, estimateTokens, formatBytes, formatClientFetchError, formatNumber } from "../lib/storage";
import { isSpeechRecognitionSupported, speakText, startDictation, stopSpeaking } from "../lib/speech";
import { LocalLlmConnectionError, streamLocalLlmChat } from "../lib/localLlm";
import { TerminalRunner } from "./TerminalRunner";
import { AgentActivityCard } from "./AgentActivityCard";
import { apiUrl, assetUrl, STATIC_PAGES_405_HELP } from "../lib/apiBase";

const HERO_IMAGE = assetUrl("src/assets/images/igora_studio_canvas_1797681476270.jpg");

interface ChatWorkspaceProps {
  chat: ChatSession;
  parentChat?: ChatSession;
  memories: MemoryItem[];
  settings: SystemSettings;
  workspaceContext?: WorkspaceAttachedContext | null;
  googleAccessToken?: string | null;
  googleUserEmail?: string | null;
  onClearWorkspaceContext?: () => void;
  onUpdateChat: (chatId: string, updater: (prev: ChatSession) => ChatSession) => void;
  onBranchChat: (sourceChat: ChatSession, messageId: string) => void;
  onSelectChat: (chatId: string) => void;
  onAddMemory: (text: string) => void;
  onToggleMemory: (id: string) => void;
  onDeleteMemory: (id: string) => void;
  onUpdateSettings: (partial: Partial<SystemSettings>) => void;
  onNavigateTab: (tab: WorkspaceTab) => void;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error("Could not read file."));
    reader.readAsDataURL(file);
  });
}

function isSafeHref(href?: string): boolean {
  if (!href) return false;
  return /^https?:\/\//i.test(href) || /^mailto:/i.test(href);
}

function getSourceDomain(url: string, explicitDomain?: string): string {
  if (explicitDomain) return explicitDomain.replace(/^www\./i, "");
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

function SourceFavicon({
  url,
  domain,
  size = 16,
  className = "",
}: {
  url: string;
  domain?: string;
  size?: number;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const host = getSourceDomain(url, domain);
  const faviconUrl = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`;

  if (failed || !host) {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center rounded-full bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300 ${className}`}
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
      className={`shrink-0 rounded-full bg-white object-contain ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700 ${className}`}
      style={{ width: size, height: size }}
    />
  );
}

export function ChatWorkspace({
  chat,
  parentChat,
  memories,
  settings,
  workspaceContext,
  googleAccessToken,
  googleUserEmail,
  onClearWorkspaceContext,
  onUpdateChat,
  onBranchChat,
  onSelectChat,
  onAddMemory,
  onToggleMemory,
  onDeleteMemory,
  onUpdateSettings,
  onNavigateTab,
}: ChatWorkspaceProps) {
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<AttachmentPreview[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [showMemory, setShowMemory] = useState(false);
  const [showTerminal, setShowTerminal] = useState(false);
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [newMemory, setNewMemory] = useState("");
  const [newLibCategory, setNewLibCategory] = useState<"Library" | "Data" | "Fact" | "Snippet">("Library");
  const [libraryEntries, setLibraryEntries] = useState<LibraryEntry[]>([]);
  const [sandboxFiles, setSandboxFiles] = useState<Array<{ name: string; size: number }>>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [isDictating, setIsDictating] = useState(false);
  const [heroImgFailed, setHeroImgFailed] = useState(false);
  const [uiNotice, setUiNotice] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stopDictationRef = useRef<(() => void) | null>(null);

  const activeMemories = memories.filter((m) => m.enabled).map((m) => m.content);
  const tokenRatio = Math.min(100, (chat.totalTokens / MAX_CHAT_TOKENS) * 100);

  const loadLibrary = async () => {
    try {
      const res = await fetch(apiUrl("/api/library"));
      const data = await res.json();
      if (Array.isArray(data.entries)) setLibraryEntries(data.entries as LibraryEntry[]);
      if (Array.isArray(data.sandboxFiles)) setSandboxFiles(data.sandboxFiles);
    } catch {
      // ignore transient error
    }
  };

  useEffect(() => {
    if (showMemory) {
      void loadLibrary();
    }
  }, [showMemory]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chat.messages.length, isStreaming]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      stopDictationRef.current?.();
      stopSpeaking();
    };
  }, []);

  const showTempNotice = (msg: string) => {
    setUiNotice(msg);
    window.setTimeout(() => setUiNotice((cur) => (cur === msg ? null : cur)), 3200);
  };

  const handleFilesSelected = async (files: FileList | null) => {
    if (!files?.length) return;
    const next: AttachmentPreview[] = [];
    for (const file of Array.from(files).slice(0, 6)) {
      if (file.size > 25 * 1024 * 1024) {
        showTempNotice(`${file.name} exceeds the 25 MB upload limit.`);
        continue;
      }
      try {
        const data = await readFileAsBase64(file);
        const isImage = file.type.startsWith("image/") || /\.(jpe?g|png|webp|gif)$/i.test(file.name);
        const isVideo = file.type.startsWith("video/") || /\.(mp4|webm|mov)$/i.test(file.name);
        const mimeType =
          file.type ||
          (isVideo
            ? "video/mp4"
            : file.name.endsWith(".md")
              ? "text/markdown"
              : file.name.endsWith(".csv")
                ? "text/csv"
                : "text/plain");
        next.push({
          id: createId("att"),
          name: file.name,
          mimeType,
          size: file.size,
          data,
          previewUrl: isImage ? `data:${mimeType};base64,${data}` : undefined,
        });
      } catch {
        showTempNotice(`Failed to read ${file.name}.`);
      }
    }
    setAttachments((prev) => [...prev, ...next].slice(0, 6));
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleSend = async (overrideText?: string, forceEngine?: "cloud" | "local") => {
    const activeEngine = forceEngine ?? settings.engineMode;
    const text = (overrideText ?? input).trim();
    if ((!text && attachments.length === 0) || isStreaming) return;

    // Direct inline /run command execution inside sandbox
    if (text.startsWith("/run ") && attachments.length === 0) {
      const cmd = text.slice(5).trim();
      const userMsg: ChatMessage = {
        id: createId("msg"),
        role: "user",
        text,
        timestamp: Date.now(),
        tokens: estimateTokens(text),
      };
      const outMsgId = createId("msg");
      onUpdateChat(chat.id, (prev) => ({
        ...prev,
        title: prev.messages.length === 0 ? `Run: ${cmd.slice(0, 38)}` : prev.title,
        updatedAt: Date.now(),
        messages: [
          ...prev.messages,
          userMsg,
          {
            id: outMsgId,
            role: "assistant",
            text: "",
            statusText: `Executing \`${cmd}\` in .igora-sandbox...`,
            timestamp: Date.now(),
            tokens: 0,
            engineUsed: "Sandbox Runner",
          },
        ],
        totalTokens: prev.totalTokens + userMsg.tokens,
      }));
      setInput("");
      setIsStreaming(true);
      try {
        const runHeaders: Record<string, string> = { "Content-Type": "application/json" };
        if (googleAccessToken) runHeaders.Authorization = `Bearer ${googleAccessToken}`;
        if (googleUserEmail) runHeaders["x-google-user-email"] = googleUserEmail;
        const runRes = await fetch(apiUrl("/api/tools/run"), {
          method: "POST",
          headers: runHeaders,
          body: JSON.stringify({ command: cmd }),
        });
        if (runRes.status === 405) {
          throw new Error(STATIC_PAGES_405_HELP);
        }
        const runData = await runRes.json();
        const sections = [
          `**Command:** \`${cmd}\` · **Exit:** \`${runData.exitCode ?? "err"}\` (${runData.durationMs ?? 0}ms)`,
        ];
        if (runData.error) sections.push(`> ${runData.error}`);
        if (runData.stdout) sections.push(`\`\`\`text\n${runData.stdout.trim()}\n\`\`\``);
        if (runData.stderr) sections.push(`**stderr:**\n\`\`\`text\n${runData.stderr.trim()}\n\`\`\``);
        if (!runData.stdout && !runData.stderr && !runData.error) sections.push("_No output._");
        const finalMd = sections.join("\n\n");
        const outTok = estimateTokens(finalMd);
        onUpdateChat(chat.id, (prev) => ({
          ...prev,
          updatedAt: Date.now(),
          totalTokens: prev.totalTokens + outTok,
          messages: prev.messages.map((m) =>
            m.id === outMsgId
              ? { ...m, text: finalMd, statusText: undefined, tokens: outTok, isError: !runData.ok }
              : m,
          ),
        }));
      } catch (err) {
        onUpdateChat(chat.id, (prev) => ({
          ...prev,
          messages: prev.messages.map((m) =>
            m.id === outMsgId
              ? {
                  ...m,
                  text: formatClientFetchError(err, "Command execution failed."),
                  statusText: undefined,
                  isError: true,
                }
              : m,
          ),
        }));
      } finally {
        setIsStreaming(false);
      }
      return;
    }

    const currentAttachments = [...attachments];
    const userTokens = estimateTokens(text) + currentAttachments.length * 256;
    const projectedTotal = chat.totalTokens + userTokens;

    if (projectedTotal > MAX_CHAT_TOKENS) {
      showTempNotice("This chat reached the 4,000,000 token limit. Branch or prune older messages.");
      return;
    }

    const userMsg: ChatMessage = {
      id: createId("msg"),
      role: "user",
      text: text || "Analyze the attached file(s).",
      timestamp: Date.now(),
      tokens: userTokens,
      attachments: currentAttachments.map((a) => ({
        name: a.name,
        mimeType: a.mimeType,
        size: a.size,
      })),
    };

    const assistantMsgId = createId("msg");
    const placeholderAssistant: ChatMessage = {
      id: assistantMsgId,
      role: "assistant",
      text: "",
      thinking: "",
      statusText: undefined,
      timestamp: Date.now(),
      tokens: 0,
      engineUsed: activeEngine === "local" ? settings.localLlm.modelName || "Local GGUF" : "IGORA Cloud",
    };

    const updatedHistory = [...chat.messages, userMsg];

    onUpdateChat(chat.id, (prev) => ({
      ...prev,
      title:
        prev.messages.length === 0
          ? (text || currentAttachments[0]?.name || "New Conversation").slice(0, 48)
          : prev.title,
      updatedAt: Date.now(),
      messages: [...prev.messages, userMsg, placeholderAssistant],
      totalTokens: prev.totalTokens + userTokens,
    }));

    setInput("");
    setAttachments([]);
    setIsStreaming(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      if (activeEngine === "local" && settings.localLlm.localTarget === "external") {
        let streamedText = "";
        await streamLocalLlmChat({
          config: settings.localLlm,
          messages: updatedHistory,
          memories: activeMemories,
          signal: controller.signal,
          onDelta: (delta) => {
            streamedText += delta;
            onUpdateChat(chat.id, (prev) => ({
              ...prev,
              updatedAt: Date.now(),
              messages: prev.messages.map((m) =>
                m.id === assistantMsgId ? { ...m, text: streamedText, statusText: undefined } : m,
              ),
            }));
          },
        });
        const outTokens = estimateTokens(streamedText);
        onUpdateChat(chat.id, (prev) => ({
          ...prev,
          updatedAt: Date.now(),
          totalTokens: prev.totalTokens + outTokens,
          messages: prev.messages.map((m) =>
            m.id === assistantMsgId ? { ...m, tokens: outTokens } : m,
          ),
        }));
        if (settings.voiceModeAutoSpeak && streamedText) {
          handleSpeak(assistantMsgId, streamedText);
        }
        return;
      }

      const endpoint = apiUrl(
        activeEngine === "local" ? "/api/local/chat/stream" : "/api/chat/stream",
      );

      const reqHeaders: Record<string, string> = { "Content-Type": "application/json" };
      if (googleAccessToken && activeEngine === "local") {
        reqHeaders.Authorization = `Bearer ${googleAccessToken}`;
      }
      if (googleUserEmail && activeEngine === "local") {
        reqHeaders["x-google-user-email"] = googleUserEmail;
      }

      const response = await fetch(endpoint, {
        method: "POST",
        headers: reqHeaders,
        signal: controller.signal,
        body: JSON.stringify({
          messages: updatedHistory.map((m) => ({
            role: m.role,
            text: m.text,
            attachmentSummary: m.attachments?.map((a) => `${a.name} (${a.mimeType})`).join(", ") || "",
          })),
          attachments: currentAttachments.map((a) => ({
            name: a.name,
            mimeType: a.mimeType,
            data: a.data,
          })),
          memories: activeMemories,
          speedMode: settings.speedMode,
          thinkingMode: settings.thinkingMode,
          workspaceContext: workspaceContext
            ? `${workspaceContext.source}: ${workspaceContext.title}\n\n${workspaceContext.content}`
            : undefined,
        }),
      });

      if (response.status === 409) {
        const errData = await response.json().catch(() => ({}));
        onUpdateChat(chat.id, (prev) => ({
          ...prev,
          updatedAt: Date.now(),
          messages: prev.messages.map((m) =>
            m.id === assistantMsgId
              ? {
                  ...m,
                  text:
                    errData?.error ||
                    "No local GGUF model is loaded yet. Download one below directly from Hugging Face.",
                  isError: true,
                  needsModelLoad: true,
                }
              : m,
          ),
        }));
        return;
      }

      if (response.status === 405) {
        throw new Error(STATIC_PAGES_405_HELP);
      }

      if (!response.ok || !response.body) {
        throw new Error(`Server returned HTTP ${response.status}.`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let streamedText = "";
      let streamedThinking = "";
      let toolRuns: ToolRunRecord[] = [];
      let activities: AgentActivityItem[] = [];
      let todos: AgentTodoItem[] = [];
      let savedMemNotes: string[] = [];
      let resolvedEngine = placeholderAssistant.engineUsed;
      let sources: SourceCitation[] = [];
      let webSearchQueries: string[] = [];
      let errorMsg: string | null = null;
      let outputTokens = 0;
      let flushTimer: number | null = null;
      let pendingStatusText: string | undefined;

      const flushStreamNow = () => {
        if (flushTimer !== null) {
          window.clearTimeout(flushTimer);
          flushTimer = null;
        }
        onUpdateChat(chat.id, (prev) => ({
          ...prev,
          updatedAt: Date.now(),
          messages: prev.messages.map((m) =>
            m.id === assistantMsgId
              ? {
                  ...m,
                  text: streamedText,
                  thinking: streamedThinking || undefined,
                  statusText: streamedText ? undefined : pendingStatusText,
                }
              : m,
          ),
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
            if (payload.type === "status" && typeof payload.message === "string") {
              pendingStatusText = payload.message;
              onUpdateChat(chat.id, (prev) => ({
                ...prev,
                messages: prev.messages.map((m) =>
                  m.id === assistantMsgId ? { ...m, statusText: payload.message } : m,
                ),
              }));
            } else if (payload.type === "todos" && Array.isArray(payload.todos)) {
              todos = payload.todos as AgentTodoItem[];
              onUpdateChat(chat.id, (prev) => ({
                ...prev,
                updatedAt: Date.now(),
                messages: prev.messages.map((m) =>
                  m.id === assistantMsgId ? { ...m, todos } : m,
                ),
              }));
            } else if (payload.type === "activity" && payload.activity) {
              const nextAct = payload.activity as AgentActivityItem;
              const existingIdx = activities.findIndex((a) => a.id === nextAct.id);
              activities =
                existingIdx === -1
                  ? [...activities, nextAct]
                  : activities.map((a, i) => (i === existingIdx ? nextAct : a));
              onUpdateChat(chat.id, (prev) => ({
                ...prev,
                updatedAt: Date.now(),
                messages: prev.messages.map((m) =>
                  m.id === assistantMsgId ? { ...m, activities } : m,
                ),
              }));
            } else if (payload.type === "web_search_start" && typeof payload.query === "string") {
              const q = payload.query.trim();
              if (q && !webSearchQueries.includes(q)) {
                webSearchQueries = [...webSearchQueries, q];
              }
              pendingStatusText = `Wait a minute, let me check "${q}"...`;
              onUpdateChat(chat.id, (prev) => ({
                ...prev,
                updatedAt: Date.now(),
                messages: prev.messages.map((m) =>
                  m.id === assistantMsgId
                    ? {
                        ...m,
                        activeSearchQuery: q,
                        webSearchQueries,
                        statusText: pendingStatusText,
                      }
                    : m,
                ),
              }));
            } else if (payload.type === "web_sources" && Array.isArray(payload.sources)) {
              sources = payload.sources as SourceCitation[];
              pendingStatusText = "Reviewing sources...";
              onUpdateChat(chat.id, (prev) => ({
                ...prev,
                updatedAt: Date.now(),
                messages: prev.messages.map((m) =>
                  m.id === assistantMsgId
                    ? {
                        ...m,
                        sources,
                        activeSearchQuery: undefined,
                        webSearchQueries,
                        statusText: pendingStatusText,
                      }
                    : m,
                ),
              }));
            } else if (payload.type === "meta" && typeof payload.engineUsed === "string") {
              resolvedEngine = payload.engineUsed;
              onUpdateChat(chat.id, (prev) => ({
                ...prev,
                messages: prev.messages.map((m) =>
                  m.id === assistantMsgId ? { ...m, engineUsed: resolvedEngine } : m,
                ),
              }));
            } else if (payload.type === "tool_run" && payload.toolRun) {
              toolRuns = [...toolRuns, payload.toolRun as ToolRunRecord];
              onUpdateChat(chat.id, (prev) => ({
                ...prev,
                updatedAt: Date.now(),
                messages: prev.messages.map((m) =>
                  m.id === assistantMsgId ? { ...m, toolRuns } : m,
                ),
              }));
            } else if (payload.type === "memory_saved" && payload.entry?.content) {
              const savedContent = String(payload.entry.content);
              savedMemNotes = [...savedMemNotes, savedContent];
              onAddMemory(savedContent);
              setLibraryEntries((prev) => [payload.entry as LibraryEntry, ...prev.filter((e) => e.id !== payload.entry.id)]);
              onUpdateChat(chat.id, (prev) => ({
                ...prev,
                messages: prev.messages.map((m) =>
                  m.id === assistantMsgId ? { ...m, savedMemories: savedMemNotes } : m,
                ),
              }));
            } else if (payload.type === "thinking" && typeof payload.text === "string") {
              streamedThinking += payload.text;
              pendingStatusText = "Thinking...";
              scheduleStreamFlush();
            } else if (payload.type === "delta" && typeof payload.text === "string") {
              streamedText += payload.text;
              scheduleStreamFlush();
            } else if (payload.type === "done") {
              if (Array.isArray(payload.sources) && payload.sources.length > 0) {
                sources = payload.sources;
              }
              if (Array.isArray(payload.activities) && payload.activities.length > 0) {
                activities = payload.activities as AgentActivityItem[];
              }
              if (Array.isArray(payload.todos) && payload.todos.length > 0) {
                todos = payload.todos as AgentTodoItem[];
              }
              if (typeof payload.engineUsed === "string") resolvedEngine = payload.engineUsed;
              outputTokens =
                Number(payload.estimatedOutputTokens) ||
                estimateTokens(streamedText + streamedThinking);
            } else if (payload.type === "error") {
              errorMsg = String(payload.error || "Request failed.");
            }
          } catch {
            // ignore malformed event fragment
          }
        }
      }

      if (flushTimer !== null) {
        window.clearTimeout(flushTimer);
        flushTimer = null;
      }

      if (errorMsg) {
        onUpdateChat(chat.id, (prev) => ({
          ...prev,
          updatedAt: Date.now(),
          messages: prev.messages.map((m) =>
            m.id === assistantMsgId
              ? { ...m, text: errorMsg || "An error occurred.", statusText: undefined, isError: true }
              : m,
          ),
        }));
      } else {
        const finalTokens = outputTokens || estimateTokens(streamedText + streamedThinking);
        onUpdateChat(chat.id, (prev) => ({
          ...prev,
          updatedAt: Date.now(),
          totalTokens: prev.totalTokens + finalTokens,
          messages: prev.messages.map((m) =>
            m.id === assistantMsgId
              ? {
                  ...m,
                  text: streamedText || "No response text returned.",
                  thinking: streamedThinking || undefined,
                  todos: todos.length > 0 ? todos : undefined,
                  activities: activities.length > 0 ? activities : undefined,
                  statusText: undefined,
                  activeSearchQuery: undefined,
                  webSearchQueries: webSearchQueries.length > 0 ? webSearchQueries : undefined,
                  engineUsed: resolvedEngine,
                  sources,
                  tokens: finalTokens,
                }
              : m,
          ),
        }));
        if (settings.voiceModeAutoSpeak && streamedText) {
          handleSpeak(assistantMsgId, streamedText);
        }
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        onUpdateChat(chat.id, (prev) => ({
          ...prev,
          messages: prev.messages.map((m) =>
            m.id === assistantMsgId && !m.text
              ? { ...m, text: "Generation stopped.", isError: false }
              : m,
          ),
        }));
      } else {
        const message =
          err instanceof LocalLlmConnectionError
            ? err.message
            : formatClientFetchError(err, "Could not reach the AI engine.");
        onUpdateChat(chat.id, (prev) => ({
          ...prev,
          messages: prev.messages.map((m) =>
            m.id === assistantMsgId ? { ...m, text: message, isError: true } : m,
          ),
        }));
      }
    } finally {
      abortRef.current = null;
      setIsStreaming(false);
    }
  };

  const handleSpeak = (msgId: string, text: string) => {
    if (speakingId === msgId) {
      stopSpeaking();
      setSpeakingId(null);
      return;
    }
    setSpeakingId(msgId);
    speakText({
      text,
      engine: settings.ttsEngine,
      voice: settings.ttsVoice,
      onEnd: () => setSpeakingId((cur) => (cur === msgId ? null : cur)),
      onError: (msg) => showTempNotice(msg),
    });
  };

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
    } catch {
      showTempNotice("Copy permission unavailable.");
    }
  };

  const handleDictateToggle = () => {
    if (isDictating) {
      stopDictationRef.current?.();
      stopDictationRef.current = null;
      setIsDictating(false);
      return;
    }
    if (!isSpeechRecognitionSupported()) {
      showTempNotice("Voice dictation requires a browser with SpeechRecognition support.");
      return;
    }
    setIsDictating(true);
    stopDictationRef.current = startDictation({
      onTranscript: (transcript) => {
        setInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
      },
      onEnd: () => {
        setIsDictating(false);
        stopDictationRef.current = null;
      },
      onError: (msg) => {
        showTempNotice(msg);
        setIsDictating(false);
        stopDictationRef.current = null;
      },
    });
  };

  const handlePruneContext = () => {
    if (chat.messages.length <= 4) {
      showTempNotice("Conversation is already compact.");
      return;
    }
    onUpdateChat(chat.id, (prev) => {
      const kept = prev.messages.slice(-10);
      const totalTokens = kept.reduce((acc, m) => acc + (m.tokens || estimateTokens(m.text)), 0);
      return { ...prev, messages: kept, totalTokens, updatedAt: Date.now() };
    });
    showTempNotice("Kept the 10 most recent messages and recalculated token count.");
  };

  const handleAddMemorySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newMemory.trim();
    if (!clean) return;
    onAddMemory(clean);
    setNewMemory("");
    try {
      const res = await fetch(apiUrl("/api/library"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: clean.slice(0, 48),
          category: newLibCategory,
          content: clean,
        }),
      });
      const data = await res.json();
      if (data.entry) {
        setLibraryEntries((prev) => [data.entry as LibraryEntry, ...prev.filter((i) => i.id !== data.entry.id)]);
      }
    } catch {
      // client memory already saved
    }
  };

  const handleDeleteLibraryEntry = async (id: string) => {
    setLibraryEntries((prev) => prev.filter((e) => e.id !== id));
    await fetch(apiUrl(`/api/library/${encodeURIComponent(id)}`), { method: "DELETE" }).catch(() => {});
  };

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      {/* Main chat pane */}
      <div className="flex min-w-0 flex-1 flex-col bg-[#F6F7F9] dark:bg-[#0B0F14]">
        {/* Sub-toolbar with token meter & memory toggle */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/80 bg-white px-5 py-2.5 dark:border-slate-800 dark:bg-[#10161D]">
          <div className="flex min-w-0 items-center gap-3 text-xs text-slate-600 dark:text-slate-400">
            {parentChat && (
              <button
                onClick={() => onSelectChat(parentChat.id)}
                className="flex shrink-0 items-center gap-1 font-medium text-teal-700 hover:underline dark:text-teal-400"
              >
                <GitBranch className="h-3.5 w-3.5" />
                <span className="max-w-[140px] truncate">{parentChat.title}</span>
              </button>
            )}
            {parentChat && <span aria-hidden="true">·</span>}
            <div className="flex items-center gap-2 font-mono tabular-nums">
              <span>
                {formatNumber(chat.totalTokens)} / {formatNumber(MAX_CHAT_TOKENS)} tokens
              </span>
              <div className="hidden h-1.5 w-20 overflow-hidden rounded-full bg-slate-200 sm:block dark:bg-slate-800">
                <div
                  className="h-full bg-teal-600 transition-all duration-200"
                  style={{ width: `${Math.max(chat.totalTokens > 0 ? 1 : 0, tokenRatio)}%` }}
                />
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {chat.messages.length > 10 && (
              <button
                onClick={handlePruneContext}
                className="flex shrink-0 items-center gap-1.5 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 whitespace-nowrap dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Clean Context
              </button>
            )}
            <button
              onClick={() => setShowTerminal((v) => !v)}
              className={`flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                showTerminal
                  ? "bg-slate-900 text-white dark:bg-teal-600"
                  : "border border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              }`}
            >
              <Terminal className="h-3.5 w-3.5" />
              Terminal
            </button>
            <button
              onClick={() => setShowMemory((v) => !v)}
              className={`flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                showMemory
                  ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                  : "border border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              }`}
            >
              <Brain className="h-3.5 w-3.5" />
              Memory ({activeMemories.length})
            </button>
          </div>
        </div>

        {uiNotice && (
          <div className="border-b border-teal-200 bg-teal-50 px-5 py-2 text-xs text-teal-900 dark:border-teal-900/60 dark:bg-teal-950/40 dark:text-teal-200">
            {uiNotice}
          </div>
        )}

        {/* Messages or welcome state */}
        <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-8">
          {chat.messages.length === 0 ? (
            <div className="mx-auto flex max-w-4xl flex-col gap-8 pt-2">
              <div className="grid items-stretch gap-6 overflow-hidden rounded-xl border border-slate-200 bg-white lg:grid-cols-12 dark:border-slate-800 dark:bg-[#10161D]">
                <div className="flex flex-col justify-between p-6 lg:col-span-6 lg:p-8">
                  <div>
                    <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      Mashariq Allagosh Systems
                    </p>
                    <h1 className="mt-2 font-display text-3xl font-semibold tracking-tight text-slate-900 sm:text-4xl dark:text-white">
                      Work fast with clarity, voice, and memory.
                    </h1>
                    <p className="mt-3 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
                      Draft polished emails, analyze documents and images, build live web apps,
                      search YouTube, branch conversations with up to 4,000,000 tokens per thread,
                      or connect directly to your own local GGUF server.
                    </p>
                  </div>
                  <div className="mt-6 flex flex-wrap items-center gap-3">
                    <button
                      onClick={() => onNavigateTab("email")}
                      className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0 dark:bg-teal-600 dark:hover:bg-teal-500"
                    >
                      Open Email Studio
                    </button>
                    <button
                      onClick={() => onNavigateTab("builder")}
                      className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      Open App Builder
                    </button>
                  </div>
                </div>
                <div className="relative min-h-[200px] lg:col-span-6">
                  {heroImgFailed ? (
                    <div className="flex h-full min-h-[200px] w-full items-center justify-center bg-gradient-to-br from-slate-200 via-slate-100 to-slate-300 dark:from-slate-800 dark:via-slate-900 dark:to-slate-800">
                      <span className="font-display text-2xl font-semibold text-slate-500 dark:text-slate-400">
                        IGORA AI
                      </span>
                    </div>
                  ) : (
                    <img
                      src={HERO_IMAGE}
                      alt="Minimal daylight computing studio workstation"
                      referrerPolicy="no-referrer"
                      onError={() => setHeroImgFailed(true)}
                      className="h-full w-full object-cover"
                    />
                  )}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                {[
                  {
                    title: "Executive Email Rewrite",
                    desc: "Turn rough bullet points into a diplomatic stakeholder update.",
                    prompt:
                      "Write a concise executive email updating our client that Phase 2 launches next Tuesday, highlighting completed QA checks and proposing a 20-minute review call.",
                  },
                  {
                    title: "Analyze Code or Architecture",
                    desc: "Upload a file or paste code for fast debugging and optimization.",
                    prompt:
                      "Explain the cleanest pattern to build an offline-first notes app with TypeScript, IndexedDB, and conflict-free syncing.",
                  },
                  {
                    title: "Research Recent Topics",
                    desc: "Enable Search grounding below for cited web summaries.",
                    prompt:
                      "Compare llama.cpp, Ollama, and LM Studio for running quantized GGUF models locally on desktop hardware.",
                  },
                  {
                    title: "Plan an Interactive App",
                    desc: "Outline features before launching the live App Builder sandbox.",
                    prompt:
                      "Design a feature spec for a personal invoice tracker with PDF export, client directory, and payment reminders.",
                  },
                ].map((item) => (
                  <button
                    key={item.title}
                    onClick={() => handleSend(item.prompt)}
                    className="rounded-xl border border-slate-200 bg-white p-4 text-left transition-colors hover:border-slate-300 hover:bg-slate-50 dark:border-slate-800 dark:bg-[#10161D] dark:hover:border-slate-700 dark:hover:bg-slate-900"
                  >
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {item.title}
                    </div>
                    <div className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                      {item.desc}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mx-auto flex max-w-3xl flex-col gap-6">
              {chat.messages.map((msg) => (
                <article
                  key={msg.id}
                  className={`flex flex-col ${msg.role === "user" ? "items-end" : "items-start"}`}
                >
                  <div className="mb-1 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-medium text-slate-700 dark:text-slate-300">
                      {msg.role === "user" ? "You" : "IGORA AI"}
                    </span>
                    {msg.engineUsed && msg.role === "assistant" && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{msg.engineUsed}</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {formatNumber(msg.tokens)} tok
                    </span>
                  </div>

                  <div
                    className={`max-w-[92%] rounded-xl px-4 py-3 sm:max-w-[85%] ${
                      msg.role === "user"
                        ? "bg-slate-900 text-white dark:bg-slate-800 dark:text-slate-100"
                        : msg.isError
                          ? "border border-red-300 bg-red-50 text-red-900 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200"
                          : "border border-slate-200 bg-white text-slate-900 dark:border-slate-800 dark:bg-[#10161D] dark:text-slate-100"
                    }`}
                  >
                    {msg.attachments && msg.attachments.length > 0 && (
                      <div className="mb-2 flex flex-wrap gap-2">
                        {msg.attachments.map((att, idx) => (
                          <span
                            key={`${att.name}-${idx}`}
                            className="inline-flex items-center gap-1.5 rounded bg-white/15 px-2 py-1 text-xs"
                          >
                            {att.mimeType.startsWith("image/") ? (
                              <ImageIcon className="h-3.5 w-3.5" />
                            ) : att.mimeType.startsWith("video/") ? (
                              <Film className="h-3.5 w-3.5" />
                            ) : (
                              <FileText className="h-3.5 w-3.5" />
                            )}
                            <span className="max-w-[180px] truncate">{att.name}</span>
                            <span className="opacity-75">{formatBytes(att.size)}</span>
                          </span>
                        ))}
                      </div>
                    )}

                    {msg.role === "user" ? (
                      <p className="whitespace-pre-wrap text-[15px] leading-relaxed">{msg.text}</p>
                    ) : msg.text ||
                      msg.thinking ||
                      msg.activeSearchQuery ||
                      (msg.todos && msg.todos.length > 0) ||
                      (msg.activities && msg.activities.length > 0) ||
                      (msg.webSearchQueries && msg.webSearchQueries.length > 0) ||
                      (msg.toolRuns && msg.toolRuns.length > 0) ? (
                      <div>
                        {msg.thinking && (
                          <div className="mb-2.5 rounded-lg border border-slate-200/80 bg-slate-50 px-3 py-2 dark:border-slate-800 dark:bg-[#0B0F14]">
                            <button
                              onClick={() =>
                                setExpandedThinking((prev) => ({
                                  ...prev,
                                  [msg.id]: !prev[msg.id],
                                }))
                              }
                              className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 dark:text-teal-400"
                            >
                              {expandedThinking[msg.id] ? (
                                <ChevronDown className="h-3.5 w-3.5" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5" />
                              )}
                              <span>Thought process</span>
                            </button>
                            {expandedThinking[msg.id] && (
                              <p className="mt-1.5 whitespace-pre-wrap font-mono text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                                {msg.thinking}
                              </p>
                            )}
                          </div>
                        )}

                        {/* Live Agent Tasks Checklist & Activity Timeline (Read, Search, Edit, Run) */}
                        <AgentActivityCard
                          todos={msg.todos}
                          activities={msg.activities}
                        />

                        {/* Live Autonomous Agent Web Check Indicator */}
                        {msg.activeSearchQuery && !(msg.activities && msg.activities.some((a) => a.kind === "web_search")) && (
                          <div className="mb-2.5 flex items-center gap-2 rounded-lg border border-teal-200/80 bg-teal-50/70 px-3 py-2 text-xs text-teal-900 dark:border-teal-900/50 dark:bg-teal-950/30 dark:text-teal-200">
                            <Search className="h-3.5 w-3.5 shrink-0 animate-pulse text-teal-600 dark:text-teal-400" />
                            <span className="truncate">
                              Wait a minute, let me check{" "}
                              <span className="font-medium">&ldquo;{msg.activeSearchQuery}&rdquo;</span>...
                            </span>
                          </div>
                        )}

                        {/* Compact Checked-the-Web Summary Bar with Stacked Site Icons */}
                        {!msg.activeSearchQuery &&
                          msg.webSearchQueries &&
                          msg.webSearchQueries.length > 0 && (
                            <div className="mb-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-slate-200/80 bg-slate-50/80 px-3 py-1.5 text-xs text-slate-600 dark:border-slate-800 dark:bg-[#0B0F14] dark:text-slate-300">
                              {msg.sources && msg.sources.length > 0 ? (
                                <span className="flex items-center -space-x-1.5">
                                  {msg.sources.slice(0, 5).map((src) => (
                                    <SourceFavicon
                                      key={src.url}
                                      url={src.url}
                                      domain={src.domain}
                                      size={16}
                                    />
                                  ))}
                                </span>
                              ) : (
                                <Globe className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" />
                              )}
                              <span className="font-medium text-slate-800 dark:text-slate-200">
                                Checked the web
                              </span>
                              <span className="truncate text-slate-500 dark:text-slate-400">
                                {msg.webSearchQueries.join(" · ")}
                                {msg.sources && msg.sources.length > 0
                                  ? ` (${msg.sources.length} source${msg.sources.length === 1 ? "" : "s"})`
                                  : ""}
                              </span>
                            </div>
                          )}

                        {/* Autonomous ChatGPT-style Terminal Execution Cards */}
                        {msg.toolRuns && msg.toolRuns.length > 0 && (
                          <div className="mb-3 space-y-2">
                            {msg.toolRuns.map((run) => (
                              <div
                                key={run.id}
                                className="overflow-hidden rounded-lg border border-slate-800 bg-[#0B111A] font-mono text-[11px] text-slate-200"
                              >
                                <div className="flex items-center justify-between gap-2 border-b border-slate-800 bg-slate-950/80 px-3 py-1.5">
                                  <span className="flex min-w-0 items-center gap-1.5 truncate text-teal-400">
                                    <Terminal className="h-3 w-3 shrink-0" />
                                    <span className="truncate">$ {run.command}</span>
                                  </span>
                                  <span
                                    className={`shrink-0 ${
                                      run.ok ? "text-emerald-400" : "text-amber-400"
                                    }`}
                                  >
                                    {run.ok ? "exit 0" : `exit ${run.exitCode ?? "err"}`} ·{" "}
                                    {run.durationMs}ms
                                  </span>
                                </div>
                                <div className="max-h-48 overflow-y-auto px-3 py-2 space-y-1">
                                  {run.error && (
                                    <pre className="whitespace-pre-wrap text-amber-300">
                                      {run.error}
                                    </pre>
                                  )}
                                  {run.stdout && (
                                    <pre className="whitespace-pre-wrap text-slate-200">
                                      {run.stdout}
                                    </pre>
                                  )}
                                  {run.stderr && (
                                    <pre className="whitespace-pre-wrap text-red-300">
                                      {run.stderr}
                                    </pre>
                                  )}
                                  {!run.stdout && !run.stderr && !run.error && (
                                    <span className="text-slate-500">(completed with no output)</span>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        {/* Saved Memory & Library Indicator */}
                        {msg.savedMemories && msg.savedMemories.length > 0 && (
                          <div className="mb-2.5 rounded-lg border border-teal-200 bg-teal-50/70 px-3 py-1.5 text-xs text-teal-900 dark:border-teal-900/50 dark:bg-teal-950/30 dark:text-teal-200">
                            Saved to Persistent Library: {msg.savedMemories.join(" · ")}
                          </div>
                        )}

                        {msg.text ? (
                          <div className="igora-prose">
                            <ReactMarkdown
                              remarkPlugins={[remarkGfm]}
                              components={{
                                a: ({ href, children }) =>
                                  isSafeHref(href) ? (
                                    <a href={href} target="_blank" rel="noopener noreferrer">
                                      {children}
                                    </a>
                                  ) : (
                                    <span>{children}</span>
                                  ),
                              }}
                            >
                              {msg.text}
                            </ReactMarkdown>
                          </div>
                        ) : (
                          <div className="text-xs text-slate-500">
                            {msg.statusText || "Thinking..."}
                          </div>
                        )}
                        {msg.isError && (
                          <div className="mt-3 flex flex-col gap-2.5 border-t border-red-200 pt-3 dark:border-red-900/50">
                            {msg.needsModelLoad && (
                              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                                <span>
                                  Built-in Qwen3 1.7B &amp; SmolVLM2 500M GGUF models are pre-installed and auto-loading on the server. Retry in a few seconds.
                                </span>
                                <button
                                  onClick={() => onNavigateTab("system")}
                                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                                >
                                  Check Runtime Status
                                </button>
                              </div>
                            )}

                            <div className="flex flex-wrap items-center gap-2">
                              {settings.engineMode === "local" &&
                                settings.localLlm.localTarget === "external" && (
                                  <button
                                    onClick={() => {
                                      const idx = chat.messages.findIndex((m) => m.id === msg.id);
                                      const prevUser = [...chat.messages.slice(0, idx)]
                                        .reverse()
                                        .find((m) => m.role === "user");
                                      onUpdateSettings({
                                        localLlm: { ...settings.localLlm, localTarget: "server" },
                                      });
                                      if (prevUser?.text) {
                                        handleSend(prevUser.text, "local");
                                      }
                                    }}
                                    className="rounded-md bg-teal-600 px-3 py-1 text-xs font-medium text-white hover:bg-teal-700"
                                  >
                                    Use Built-in GGUF Runtime
                                  </button>
                                )}
                              <button
                                onClick={() => {
                                  const idx = chat.messages.findIndex((m) => m.id === msg.id);
                                  const prevUser = [...chat.messages.slice(0, idx)]
                                    .reverse()
                                    .find((m) => m.role === "user");
                                  if (prevUser?.text) {
                                    handleSend(prevUser.text);
                                  }
                                }}
                                className="rounded-md border border-red-300 bg-white px-3 py-1 text-xs font-medium text-red-800 hover:bg-red-100 dark:border-red-800 dark:bg-red-950/60 dark:text-red-200 dark:hover:bg-red-900/50"
                              >
                                Retry
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 text-sm text-slate-500">
                        <span>{msg.statusText || "Thinking..."}</span>
                      </div>
                    )}

                    {msg.sources && msg.sources.length > 0 && (
                      <div className="mt-3 border-t border-slate-200 pt-2.5 dark:border-slate-800">
                        <div className="mb-2 flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                          <span className="flex items-center -space-x-1">
                            {msg.sources.slice(0, 4).map((src) => (
                              <SourceFavicon
                                key={`stack-${src.url}`}
                                url={src.url}
                                domain={src.domain}
                                size={15}
                              />
                            ))}
                          </span>
                          <span>Sources ({msg.sources.length})</span>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {msg.sources.map((src) => {
                            const host = getSourceDomain(src.url, src.domain);
                            return (
                              <a
                                key={src.url}
                                href={src.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                title={src.title || src.url}
                                className="inline-flex max-w-[260px] items-center gap-2 rounded-lg border border-slate-200 bg-slate-50/90 px-2.5 py-1.5 text-xs text-slate-800 transition-colors hover:border-teal-400 hover:bg-teal-50/60 dark:border-slate-700/80 dark:bg-slate-900/70 dark:text-slate-200 dark:hover:border-teal-600 dark:hover:bg-teal-950/30"
                              >
                                <SourceFavicon url={src.url} domain={src.domain} size={16} />
                                <span className="min-w-0 truncate font-medium">
                                  {src.title || host}
                                </span>
                                <span className="shrink-0 text-[10px] text-slate-500 dark:text-slate-400">
                                  {host}
                                </span>
                                <ExternalLink className="h-3 w-3 shrink-0 text-slate-400" />
                              </a>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Message actions */}
                  <div className="mt-1.5 flex items-center gap-3 px-1 text-xs text-slate-500 dark:text-slate-400">
                    <button
                      onClick={() => handleCopy(msg.id, msg.text)}
                      className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100"
                    >
                      {copiedId === msg.id ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedId === msg.id ? "Copied" : "Copy"}
                    </button>
                    {msg.role === "assistant" && msg.text && !msg.isError && (
                      <button
                        onClick={() => handleSpeak(msg.id, msg.text)}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100"
                      >
                        {speakingId === msg.id ? (
                          <Square className="h-3 w-3 fill-current text-teal-600" />
                        ) : (
                          <Volume2 className="h-3.5 w-3.5" />
                        )}
                        {speakingId === msg.id ? "Stop" : "Read"}
                      </button>
                    )}
                    <button
                      onClick={() => onBranchChat(chat, msg.id)}
                      className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100"
                    >
                      <GitBranch className="h-3.5 w-3.5" />
                      Branch
                    </button>
                    {msg.text && !msg.isError && (
                      <button
                        onClick={() => {
                          onAddMemory(msg.text.slice(0, 240));
                          showTempNotice("Saved snippet to persistent memory.");
                        }}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100"
                      >
                        <BookmarkPlus className="h-3.5 w-3.5" />
                        Remember
                      </button>
                    )}
                  </div>
                </article>
              ))}
              <div ref={endRef} />
            </div>
          )}
        </div>

        {/* Composer */}
        <div className="border-t border-slate-200/80 bg-white px-4 py-3 sm:px-8 dark:border-slate-800 dark:bg-[#10161D]">
          <div className="mx-auto max-w-3xl">
            {workspaceContext && (
              <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-teal-200 bg-teal-50 px-3 py-1.5 text-xs text-teal-900 dark:border-teal-900/60 dark:bg-teal-950/40 dark:text-teal-200">
                <span className="truncate">
                  <strong>Google {workspaceContext.source}:</strong> {workspaceContext.title}
                </span>
                {onClearWorkspaceContext && (
                  <button
                    onClick={onClearWorkspaceContext}
                    className="rounded p-0.5 text-teal-700 hover:bg-teal-100 dark:text-teal-300 dark:hover:bg-teal-900"
                    aria-label="Remove Google Workspace context"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}

            {attachments.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-2">
                {attachments.map((att) => (
                  <div
                    key={att.id}
                    className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
                  >
                    {att.previewUrl ? (
                      <img
                        src={att.previewUrl}
                        alt={att.name}
                        className="h-6 w-6 rounded object-cover"
                      />
                    ) : att.mimeType.startsWith("video/") ? (
                      <Film className="h-4 w-4 text-teal-600" />
                    ) : (
                      <FileText className="h-4 w-4 text-slate-500" />
                    )}
                    <span className="max-w-[140px] truncate text-slate-800 dark:text-slate-200">
                      {att.name}
                    </span>
                    <button
                      onClick={() =>
                        setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                      }
                      className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                      aria-label={`Remove ${att.name}`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="rounded-xl border border-slate-200 bg-[#F6F7F9] focus-within:border-teal-600 dark:border-slate-700 dark:bg-[#0B0F14] dark:focus-within:border-teal-500">
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    handleSend();
                  }
                }}
                rows={2}
                placeholder="Ask in any language, attach JPG/MP4/files, toggle Web Search or Thinking, or type /run node -v..."
                className="w-full resize-none bg-transparent px-4 pt-3 pb-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none dark:text-slate-100"
              />

              <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5">
                <div className="flex flex-wrap items-center gap-1">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept="image/*,video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.jpg,.jpeg,.png,.webp,.pdf,.txt,.md,.csv,.json,.js,.ts,.py,.html,.css,audio/*"
                    onChange={(e) => handleFilesSelected(e.target.files)}
                    className="hidden"
                  />
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    title="Attach JPG/PNG image, MP4 video, PDF, or code file"
                    className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 whitespace-nowrap dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                  >
                    <Paperclip className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">JPG / MP4 / File</span>
                  </button>
                  <button
                    onClick={() => onUpdateSettings({ thinkingMode: !settings.thinkingMode })}
                    title="Toggle Thinking Mode reasoning"
                    className={`inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap ${
                      settings.thinkingMode
                        ? "bg-teal-600/15 text-teal-800 dark:bg-teal-500/20 dark:text-teal-300"
                        : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                    }`}
                  >
                    <Brain className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Thinking</span>
                  </button>
                  <button
                    onClick={handleDictateToggle}
                    title="Voice dictation"
                    className={`inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap ${
                      isDictating
                        ? "bg-red-600 text-white"
                        : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                    }`}
                  >
                    {isDictating ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
                    <span className="hidden sm:inline">{isDictating ? "Stop Mic" : "Dictate"}</span>
                  </button>
                  <button
                    onClick={() =>
                      onUpdateSettings({ voiceModeAutoSpeak: !settings.voiceModeAutoSpeak })
                    }
                    title="Automatically read replies aloud"
                    className={`inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap ${
                      settings.voiceModeAutoSpeak
                        ? "bg-teal-600/15 text-teal-800 dark:bg-teal-500/20 dark:text-teal-300"
                        : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                    }`}
                  >
                    {settings.voiceModeAutoSpeak ? (
                      <Volume2 className="h-3.5 w-3.5" />
                    ) : (
                      <VolumeX className="h-3.5 w-3.5" />
                    )}
                    <span className="hidden sm:inline">Voice</span>
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  {settings.engineMode === "cloud" && (
                    <select
                      aria-label="Response speed"
                      value={settings.speedMode}
                      onChange={(e) => onUpdateSettings({ speedMode: e.target.value as SpeedMode })}
                      className="h-8 rounded-md border border-slate-200 bg-white px-2 text-xs font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                    >
                      <option value="fast">Fast</option>
                      <option value="balanced">Balanced</option>
                      <option value="deep">Deep</option>
                    </select>
                  )}

                  {isStreaming ? (
                    <button
                      onClick={() => abortRef.current?.abort()}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-slate-900 px-3 text-xs font-medium text-white hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900"
                    >
                      <Square className="h-3 w-3 fill-current" />
                      Stop
                    </button>
                  ) : (
                    <button
                      onClick={() => handleSend()}
                      disabled={!input.trim() && attachments.length === 0}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-teal-600 text-white transition-colors hover:bg-teal-700 disabled:bg-slate-300 disabled:text-slate-500 dark:disabled:bg-slate-800 dark:disabled:text-slate-600"
                      aria-label="Send message"
                    >
                      <ArrowUp className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
        {/* Collapsible Sandboxed Command Terminal */}
        {showTerminal && (
          <div className="h-64 shrink-0 border-t border-slate-700">
            <TerminalRunner
              compact
              googleAccessToken={googleAccessToken}
              googleUserEmail={googleUserEmail}
            />
          </div>
        )}
      </div>

      {/* Persistent Memory & Knowledge Library Side Panel */}
      {showMemory && (
        <aside className="flex w-80 shrink-0 flex-col border-l border-slate-200 bg-white dark:border-slate-800 dark:bg-[#10161D]">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Memory &amp; Library
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Persisted across chats &amp; remembered automatically
              </p>
            </div>
            <button
              onClick={() => setShowMemory(false)}
              className="rounded p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              aria-label="Close memory panel"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <form onSubmit={handleAddMemorySubmit} className="border-b border-slate-200 p-4 dark:border-slate-800">
            <div className="mb-2 flex items-center gap-1.5">
              {(["Library", "Data", "Fact", "Snippet"] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setNewLibCategory(cat)}
                  className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                    newLibCategory === cat
                      ? "bg-teal-600 text-white"
                      : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                  }`}
                >
                  {cat}
                </button>
              ))}
            </div>
            <textarea
              value={newMemory}
              onChange={(e) => setNewMemory(e.target.value)}
              rows={2}
              placeholder="Save a library note, dataset, project stack, or fact..."
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
            />
            <button
              type="submit"
              className="mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 dark:bg-teal-600 dark:hover:bg-teal-500"
            >
              <Plus className="h-3.5 w-3.5" />
              Save to Memory &amp; Library
            </button>
          </form>

          <div className="flex-1 overflow-y-auto p-4 space-y-5">
            {/* Server-Persisted Knowledge Library */}
            <div>
              <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                <span>Saved Library &amp; Data ({libraryEntries.length})</span>
                <button
                  type="button"
                  onClick={() => void loadLibrary()}
                  className="text-teal-700 hover:underline dark:text-teal-400"
                >
                  Refresh
                </button>
              </div>
              {libraryEntries.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Save libraries, API notes, or datasets above—or tell the agent &ldquo;Remember ...&rdquo; in chat.
                </p>
              ) : (
                <div className="flex flex-col divide-y divide-slate-200 dark:divide-slate-800">
                  {libraryEntries.map((entry) => (
                    <div key={entry.id} className="flex items-start gap-2 py-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="text-[11px] font-semibold text-teal-700 dark:text-teal-400">
                          [{entry.category}]
                        </div>
                        <p className="text-xs leading-relaxed text-slate-800 dark:text-slate-200">
                          {entry.content}
                        </p>
                      </div>
                      <button
                        onClick={() => void handleDeleteLibraryEntry(entry.id)}
                        className="text-slate-400 hover:text-red-600"
                        aria-label="Delete library entry"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Sandbox Files Index */}
            {sandboxFiles.length > 0 && (
              <div className="border-t border-slate-200 pt-3 dark:border-slate-800">
                <div className="mb-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                  Sandbox Files (.igora-sandbox/)
                </div>
                <div className="space-y-1 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                  {sandboxFiles.map((f) => (
                    <div key={f.name} className="flex items-center justify-between gap-2">
                      <span className="truncate">{f.name}</span>
                      <span className="shrink-0 text-slate-500">{formatBytes(f.size)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Local Browser Memories */}
            <div className="border-t border-slate-200 pt-3 dark:border-slate-800">
              <div className="mb-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                Active Chat Memories ({memories.length})
              </div>
              {memories.length === 0 ? (
                <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                  No active chat memories yet.
                </p>
              ) : (
                <div className="flex flex-col divide-y divide-slate-200 dark:divide-slate-800">
                  {memories.map((mem) => (
                    <div key={mem.id} className="flex items-start gap-2.5 py-2.5">
                      <input
                        type="checkbox"
                        checked={mem.enabled}
                        onChange={() => onToggleMemory(mem.id)}
                        className="mt-0.5 h-3.5 w-3.5 rounded border-slate-300 accent-teal-600"
                      />
                      <p
                        className={`flex-1 text-xs leading-relaxed ${
                          mem.enabled
                            ? "text-slate-800 dark:text-slate-200"
                            : "text-slate-400 line-through"
                        }`}
                      >
                        {mem.content}
                      </p>
                      <button
                        onClick={() => onDeleteMemory(mem.id)}
                        className="text-slate-400 hover:text-red-600"
                        aria-label="Delete memory"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </aside>
      )}
    </div>
  );
}
