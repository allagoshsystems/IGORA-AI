export type WorkspaceTab =
  | "chat"
  | "email"
  | "builder"
  | "workspace"
  | "images"
  | "web"
  | "system";

export type EngineMode = "cloud" | "local";
export type LocalTargetMode = "server" | "external";
export type SpeedMode = "fast" | "balanced" | "deep";
export type TtsEngine = "gemini" | "browser";
export type TtsVoice = "Kore" | "Puck" | "Charon" | "Fenrir" | "Zephyr";

export interface SourceCitation {
  url: string;
  title?: string;
  domain?: string;
}

export interface AttachmentPreview {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  data?: string;
  previewUrl?: string;
}

export interface ToolRunRecord {
  id: string;
  command: string;
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  durationMs: number;
  cwd?: string;
}

export interface LibraryEntry {
  id: string;
  title: string;
  category: "Library" | "Data" | "Fact" | "Snippet";
  content: string;
  createdAt: number;
  updatedAt: number;
}

export interface AgentTodoItem {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "done" | "failed";
}

export interface AgentActivityItem {
  id: string;
  kind: "read_file" | "write_file" | "edit_file" | "mkdir" | "web_search" | "run_terminal" | "deploy";
  label: string;
  detail?: string;
  targetPath?: string;
  status: "running" | "done" | "error";
  sources?: SourceCitation[];
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  thinking?: string;
  statusText?: string;
  todos?: AgentTodoItem[];
  activities?: AgentActivityItem[];
  toolRuns?: ToolRunRecord[];
  savedMemories?: string[];
  timestamp: number;
  tokens: number;
  attachments?: Array<{ name: string; mimeType: string; size: number }>;
  sources?: SourceCitation[];
  webSearchQueries?: string[];
  activeSearchQuery?: string;
  engineUsed?: string;
  isError?: boolean;
  needsModelLoad?: boolean;
}

export interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  parentChatId?: string;
  parentMessageId?: string;
  branchLabel?: string;
  totalTokens: number;
}

export interface MemoryItem {
  id: string;
  content: string;
  createdAt: number;
  enabled: boolean;
}

export interface EmailDraft {
  id: string;
  mode: "draft" | "polish" | "reply";
  tone: string;
  length: string;
  subject: string;
  greeting: string;
  body: string;
  signOff: string;
  summary: string;
  suggestedSubjects: string[];
  createdAt: number;
}

export interface WorkspaceTreeNode {
  name: string;
  path: string;
  type: "folder" | "file";
  size?: number;
  children?: WorkspaceTreeNode[];
}

export interface BuilderActionRecord {
  id: string;
  kind: "mkdir" | "write_file" | "deploy";
  path: string;
  detail?: string;
}

export interface BuilderChatTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
  thinking?: string;
  statusText?: string;
  kind?: "chat" | "build";
  todos?: AgentTodoItem[];
  activities?: AgentActivityItem[];
  actions?: BuilderActionRecord[];
  toolRuns?: ToolRunRecord[];
  sources?: SourceCitation[];
  webSearchQueries?: string[];
  activeSearchQuery?: string;
  deployedUrl?: string;
  timestamp: number;
  isError?: boolean;
}

export interface SandboxProject {
  id: string;
  title: string;
  prompt: string;
  html: string;
  explanation: string;
  updatedAt: number;
  history?: BuilderChatTurn[];
}

export interface GeneratedImageItem {
  id: string;
  prompt: string;
  aspectRatio: string;
  dataUrl: string;
  createdAt: number;
}

export interface LocalLlmConfig {
  enabled: boolean;
  localTarget: LocalTargetMode;
  endpoint: string;
  modelName: string;
  apiKey?: string;
}

export interface CuratedGgufModel {
  id: string;
  name: string;
  repo: string;
  fileName: string;
  downloadUrl: string;
  mmprojFileName?: string;
  mmprojUrl?: string;
  sizeLabel: string;
  sizeBytes: number;
  category: "Thinking" | "Vision & Video" | "Coding" | "Fast";
  capabilities?: string[];
  description: string;
}

export interface LocalDownloadedModel {
  fileName: string;
  sizeBytes: number;
  modifiedAt: number;
  loaded: boolean;
  fitsInRam: boolean;
  hasVision?: boolean;
  supportsThinking?: boolean;
}

export interface LocalRuntimeStatus {
  binaryReady: boolean;
  serverStatus: "stopped" | "starting" | "running" | "error";
  loadedModelFile: string | null;
  visionModelFile?: string | null;
  visionServerStatus?: "stopped" | "starting" | "running" | "error";
  dualLoaded?: boolean;
  visionReady?: boolean;
  thinkingReady?: boolean;
  hasVisionModelDownloaded?: boolean;
  serverLastError: string;
  download: {
    active: boolean;
    fileName: string;
    sourceUrl: string;
    downloadedBytes: number;
    totalBytes: number;
    status: "idle" | "downloading" | "loading" | "done" | "error" | "cancelled";
    message: string;
  };
  models: LocalDownloadedModel[];
  memory: {
    totalRamBytes: number;
    availableRamBytes: number;
    maxSafeModelBytes: number;
    cpuCores: number;
  };
  curated: CuratedGgufModel[];
}

export interface GgufInspectionResult {
  fileName: string;
  fileSizeBytes: number;
  magic: string;
  valid: boolean;
  version?: number;
  tensorCount?: string;
  kvCount?: string;
  architecture?: string;
  modelName?: string;
  contextLength?: number;
  quantizationHint?: string;
  error?: string;
}

export interface SystemSettings {
  theme: "light" | "dark";
  engineMode: EngineMode;
  speedMode: SpeedMode;
  thinkingMode: boolean;
  voiceModeAutoSpeak: boolean;
  ttsEngine: TtsEngine;
  ttsVoice: TtsVoice;
  autoCleanImagesOnLimit: boolean;
  localLlm: LocalLlmConfig;
}

export interface WorkspaceAttachedContext {
  title: string;
  source: "Drive" | "Docs" | "Sheets" | "Gmail";
  content: string;
}

export const MAX_CHAT_TOKENS = 4_000_000;
