import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import os from "os";
import dns from "dns/promises";
import net from "net";
import { spawn, spawnSync } from "child_process";
import type { ChildProcess } from "child_process";

const RUNTIME_ROOT = path.resolve(process.cwd(), ".igora-gguf");
const BIN_DIR = path.join(RUNTIME_ROOT, "bin");
const MODELS_DIR = path.join(RUNTIME_ROOT, "models");
const MMPROJ_DIR = path.join(RUNTIME_ROOT, "mmproj");
const LLAMA_SERVER_BIN = path.join(BIN_DIR, "llama-server");
const LLAMA_CPP_RELEASE_URL =
  "https://github.com/ggml-org/llama.cpp/releases/download/b13599/llama-b13599-bin-ubuntu-x64.tar.gz";
const LLAMA_PORT = 8091;
const LLAMA_BASE_URL = `http://127.0.0.1:${LLAMA_PORT}`;
const VISION_PORT = 8092;
const VISION_BASE_URL = `http://127.0.0.1:${VISION_PORT}`;

export interface CuratedModelSpec {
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
  capabilities: string[];
  description: string;
}

export const CURATED_MODELS: CuratedModelSpec[] = [
  {
    id: "qwen3-1.7b",
    name: "Qwen3 1.7B (Thinking + 119 Languages + Coding)",
    repo: "unsloth/Qwen3-1.7B-GGUF",
    fileName: "Qwen3-1.7B-Q4_K_M.gguf",
    downloadUrl:
      "https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf",
    sizeLabel: "1.11 GB",
    sizeBytes: 1_107_000_000,
    category: "Thinking",
    capabilities: ["Thinking Mode", "119 Languages", "App Builder", "Web Search"],
    description:
      "Primary high-sense model with native <think> reasoning mode, fluent multilingual chat across 119 languages, web-grounded answers, and clean HTML/Tailwind coding.",
  },
  {
    id: "smolvlm2-500m-video",
    name: "SmolVLM2 500M Video & Image Vision",
    repo: "ggml-org/SmolVLM2-500M-Video-Instruct-GGUF",
    fileName: "SmolVLM2-500M-Video-Instruct-Q8_0.gguf",
    downloadUrl:
      "https://huggingface.co/ggml-org/SmolVLM2-500M-Video-Instruct-GGUF/resolve/main/SmolVLM2-500M-Video-Instruct-Q8_0.gguf",
    mmprojFileName: "mmproj-SmolVLM2-500M-Video-Instruct-Q8_0.gguf",
    mmprojUrl:
      "https://huggingface.co/ggml-org/SmolVLM2-500M-Video-Instruct-GGUF/resolve/main/mmproj-SmolVLM2-500M-Video-Instruct-Q8_0.gguf",
    sizeLabel: "521 MB",
    sizeBytes: 546_000_000,
    category: "Vision & Video",
    capabilities: ["JPG/PNG Vision", "MP4 Video Frames", "Fast"],
    description:
      "Dedicated multimodal GGUF with mmproj vision projector for real local analysis of JPG/PNG pictures and MP4 video keyframes.",
  },
  {
    id: "qwen25-coder-1.5b",
    name: "Qwen 2.5 Coder 1.5B Instruct",
    repo: "Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF",
    fileName: "qwen2.5-coder-1.5b-instruct-q4_k_m.gguf",
    downloadUrl:
      "https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/main/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf",
    sizeLabel: "1.12 GB",
    sizeBytes: 1_120_000_000,
    category: "Coding",
    capabilities: ["App Builder", "Code Generation", "Debugging"],
    description:
      "Code-specialized model tuned for full-stack JavaScript, Python, HTML/Tailwind UI apps, and shell debugging.",
  },
  {
    id: "qwen3-0.6b",
    name: "Qwen3 0.6B (Ultra-Fast Thinking)",
    repo: "unsloth/Qwen3-0.6B-GGUF",
    fileName: "Qwen3-0.6B-Q4_K_M.gguf",
    downloadUrl:
      "https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf",
    sizeLabel: "400 MB",
    sizeBytes: 400_000_000,
    category: "Fast",
    capabilities: ["Thinking Mode", "119 Languages", "Low RAM"],
    description:
      "Lightweight Qwen3 model with Thinking Mode and multilingual fluency for instant CPU replies.",
  },
  {
    id: "qwen3-4b",
    name: "Qwen3 4B (Deep Thinking & Coding)",
    repo: "unsloth/Qwen3-4B-GGUF",
    fileName: "Qwen3-4B-Q4_K_M.gguf",
    downloadUrl:
      "https://huggingface.co/unsloth/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf",
    sizeLabel: "2.50 GB",
    sizeBytes: 2_500_000_000,
    category: "Thinking",
    capabilities: ["Deep Reasoning", "119 Languages", "Pro App Builder"],
    description:
      "Strongest 4B Qwen3 reasoning and coding model near the container RAM ceiling.",
  },
];

export interface LocalModelFile {
  fileName: string;
  sizeBytes: number;
  modifiedAt: number;
  loaded: boolean;
  fitsInRam: boolean;
  hasVision: boolean;
  supportsThinking: boolean;
}

export interface DownloadState {
  active: boolean;
  fileName: string;
  sourceUrl: string;
  downloadedBytes: number;
  totalBytes: number;
  status: "idle" | "downloading" | "loading" | "done" | "error" | "cancelled";
  message: string;
}

export interface SystemMemoryInfo {
  totalRamBytes: number;
  availableRamBytes: number;
  maxSafeModelBytes: number;
  cpuCores: number;
}

export type LocalContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface LocalChatMessage {
  role: "system" | "user" | "assistant";
  content: string | LocalContentPart[];
}

let serverProc: ChildProcess | null = null;
let loadedModelFile: string | null = null;
let loadedModelHasVision = false;
let serverStatus: "stopped" | "starting" | "running" | "error" = "stopped";
let serverLastError = "";

// Dedicated secondary slot for Vision & Video GGUF (runs simultaneously with optimized q8_0 KV cache)
let visionProc: ChildProcess | null = null;
let loadedVisionModelFile: string | null = null;
let visionServerStatus: "stopped" | "starting" | "running" | "error" = "stopped";
let visionLastError = "";

let downloadAbort: AbortController | null = null;
let downloadState: DownloadState = {
  active: false,
  fileName: "",
  sourceUrl: "",
  downloadedBytes: 0,
  totalBytes: 0,
  status: "idle",
  message: "",
};

async function ensureDirs() {
  await fsp.mkdir(BIN_DIR, { recursive: true });
  await fsp.mkdir(MODELS_DIR, { recursive: true });
  await fsp.mkdir(MMPROJ_DIR, { recursive: true });
}

export function sanitizeModelFileName(name: string): string {
  const base = path.basename(name.trim()).replace(/[^A-Za-z0-9._-]/g, "_");
  const withExt = base.toLowerCase().endsWith(".gguf") ? base : `${base}.gguf`;
  if (!withExt || withExt === ".gguf" || withExt.startsWith(".")) {
    throw new Error("Invalid model filename.");
  }
  return withExt.slice(0, 180);
}

export function resolveSafeModelPath(fileName: string): string {
  const safeName = sanitizeModelFileName(fileName);
  const resolved = path.resolve(MODELS_DIR, safeName);
  if (!resolved.startsWith(MODELS_DIR + path.sep)) {
    throw new Error("Invalid model path.");
  }
  return resolved;
}

function findMatchingMmproj(fileName: string): string | null {
  const exact = path.join(MMPROJ_DIR, `mmproj-${fileName}`);
  if (fs.existsSync(exact)) return exact;
  const curated = CURATED_MODELS.find((m) => m.fileName === fileName && m.mmprojFileName);
  if (curated?.mmprojFileName) {
    const p = path.join(MMPROJ_DIR, curated.mmprojFileName);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function isThinkingModelName(fileName: string): boolean {
  return /qwen3|deepseek-r1|qwq|r1-|think/i.test(fileName);
}

export function stripThinkingTags(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

function isPrivateIpAddress(ip: string): boolean {
  const cleanIp = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  const version = net.isIP(cleanIp);
  if (version === 4) {
    const parts = cleanIp.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    const lower = cleanIp.toLowerCase();
    return (
      lower === "::1" ||
      lower === "::" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe80") ||
      lower.startsWith("ff")
    );
  }
  return true;
}

export function normalizeModelSourceUrl(rawUrl: string): URL {
  let trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/.+\.gguf$/i.test(trimmed)) {
      const [org, repo, ...rest] = trimmed.split("/");
      trimmed = `https://huggingface.co/${org}/${repo}/resolve/main/${rest.join("/")}`;
    } else {
      throw new Error("Enter a full https:// URL from Hugging Face, GitHub, or GitLab.");
    }
  }
  const url = new URL(trimmed);
  if (url.protocol !== "https:") {
    throw new Error("Only https:// model download URLs are supported.");
  }

  if (url.hostname === "huggingface.co") {
    url.pathname = url.pathname.replace(/\/blob\//, "/resolve/");
  } else if (url.hostname === "github.com") {
    url.pathname = url.pathname.replace(/\/blob\//, "/raw/");
  } else if (url.hostname === "gitlab.com") {
    url.pathname = url.pathname.replace(/\/-\/blob\//, "/-/raw/");
  }
  return url;
}

async function assertPublicHost(url: URL): Promise<void> {
  const host = url.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    throw new Error("Private or local network hosts are not allowed.");
  }
  if (net.isIP(host) && isPrivateIpAddress(host)) {
    throw new Error("Private IP addresses are not allowed.");
  }
  const records = await dns.lookup(host, { all: true });
  if (!records.length || records.some((r) => isPrivateIpAddress(r.address))) {
    throw new Error("Host resolved to a restricted network address.");
  }
}

export async function getSystemMemoryInfo(): Promise<SystemMemoryInfo> {
  let totalRamBytes = os.totalmem();
  let usedRamBytes = totalRamBytes - os.freemem();

  try {
    const maxRaw = (await fsp.readFile("/sys/fs/cgroup/memory.max", "utf8")).trim();
    const curRaw = (await fsp.readFile("/sys/fs/cgroup/memory.current", "utf8")).trim();
    if (maxRaw !== "max") {
      const cgroupMax = Number(maxRaw);
      const cgroupCur = Number(curRaw);
      if (Number.isFinite(cgroupMax) && cgroupMax > 0) {
        totalRamBytes = Math.min(totalRamBytes, cgroupMax);
      }
      if (Number.isFinite(cgroupCur) && cgroupCur >= 0) {
        usedRamBytes = cgroupCur;
      }
    }
  } catch {
    // Fallback to os.totalmem / os.freemem
  }

  const availableRamBytes = Math.max(0, totalRamBytes - usedRamBytes);
  // llama-server uses mmap, so already-downloaded GGUF files on tmpfs do not duplicate their full
  // file size in anonymous RAM when loaded—only KV cache + compute buffers (~250-400 MB) are added.
  let existingModelsBytes = 0;
  try {
    const files = await fsp.readdir(MODELS_DIR);
    for (const f of files) {
      if (!f.toLowerCase().endsWith(".gguf")) continue;
      const st = await fsp.stat(path.join(MODELS_DIR, f)).catch(() => null);
      if (st?.isFile()) existingModelsBytes += st.size;
    }
  } catch {
    // ignore
  }

  let reclaimableBytes = 0;
  if (loadedModelFile && serverStatus === "running") {
    reclaimableBytes += 220_000_000;
  }
  if (loadedVisionModelFile && visionServerStatus === "running") {
    reclaimableBytes += 180_000_000;
  }

  const effectivePool = Math.min(
    Math.max(0, totalRamBytes - 1_550_000_000),
    Math.max(0, availableRamBytes + existingModelsBytes + reclaimableBytes - 550_000_000),
  );
  const maxSafeModelBytes = Math.max(256_000_000, effectivePool);

  return {
    totalRamBytes,
    availableRamBytes,
    maxSafeModelBytes,
    cpuCores: Math.max(1, os.cpus().length),
  };
}

async function repairLlamaServerBinDir(): Promise<void> {
  if (fs.existsSync(LLAMA_SERVER_BIN)) {
    await fsp.chmod(LLAMA_SERVER_BIN, 0o755).catch(() => {});
  }
  const files = await fsp.readdir(BIN_DIR).catch(() => [] as string[]);
  for (const file of files) {
    // Reclaim tmpfs RAM from unused CLI tools while keeping llama-server + shared libs
    if (
      file !== "llama-server" &&
      !file.endsWith(".so") &&
      !/\.so(\.\d+)+$/.test(file) &&
      (file.startsWith("llama-") || file === "llama" || file === "ggml-rpc-server")
    ) {
      await fsp.rm(path.join(BIN_DIR, file), { force: true }).catch(() => {});
      continue;
    }
    const match = file.match(/^(lib.+\.so)\.(\d+)\.\d+\.\d+$/);
    if (!match) continue;
    const baseSo = match[1];
    const majorSo = `${baseSo}.${match[2]}`;
    for (const linkName of [majorSo, baseSo]) {
      const linkPath = path.join(BIN_DIR, linkName);
      if (!fs.existsSync(linkPath)) {
        await fsp.symlink(file, linkPath).catch(() => {});
      }
    }
  }
}

export async function ensureLlamaServerBinary(): Promise<boolean> {
  await ensureDirs();
  if (fs.existsSync(LLAMA_SERVER_BIN)) {
    await repairLlamaServerBinDir();
    return true;
  }

  const archivePath = path.join(RUNTIME_ROOT, "llama-server-bin.tar.gz");
  const url = new URL(LLAMA_CPP_RELEASE_URL);
  await assertPublicHost(url);

  const res = await fetch(url.href, {
    redirect: "follow",
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download llama.cpp runtime (HTTP ${res.status}).`);
  }

  const arrayBuf = await res.arrayBuffer();
  await fsp.writeFile(archivePath, Buffer.from(arrayBuf));

  const extractTmp = path.join(RUNTIME_ROOT, "extract_tmp");
  await fsp.rm(extractTmp, { recursive: true, force: true });
  await fsp.mkdir(extractTmp, { recursive: true });

  const tar = spawnSync("tar", ["-xzf", archivePath, "-C", extractTmp], {
    encoding: "utf8",
  });
  if (tar.status !== 0) {
    throw new Error(`Could not extract llama.cpp binary: ${tar.stderr || "tar failed"}`);
  }

  const entries = await fsp.readdir(extractTmp);
  const innerDir = entries.length === 1 ? path.join(extractTmp, entries[0]) : extractTmp;
  const files = await fsp.readdir(innerDir);
  for (const file of files) {
    await fsp.rename(path.join(innerDir, file), path.join(BIN_DIR, file));
  }

  await fsp.rm(extractTmp, { recursive: true, force: true });
  await fsp.rm(archivePath, { force: true });
  await repairLlamaServerBinDir();
  return fs.existsSync(LLAMA_SERVER_BIN);
}

export async function listDownloadedModels(): Promise<LocalModelFile[]> {
  await ensureDirs();
  const mem = await getSystemMemoryInfo();
  const entries = await fsp.readdir(MODELS_DIR, { withFileTypes: true });
  const models: LocalModelFile[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".gguf")) continue;
    const fullPath = path.join(MODELS_DIR, entry.name);
    const stat = await fsp.stat(fullPath);
    models.push({
      fileName: entry.name,
      sizeBytes: stat.size,
      modifiedAt: stat.mtimeMs,
      loaded:
        (loadedModelFile === entry.name && serverStatus === "running") ||
        (loadedVisionModelFile === entry.name && visionServerStatus === "running"),
      fitsInRam: stat.size <= mem.maxSafeModelBytes,
      hasVision: Boolean(findMatchingMmproj(entry.name)),
      supportsThinking: isThinkingModelName(entry.name),
    });
  }

  models.sort((a, b) => Number(b.loaded) - Number(a.loaded) || b.modifiedAt - a.modifiedAt);
  return models;
}

const PROTECTED_CORE_MODELS = new Set([
  "Qwen3-1.7B-Q4_K_M.gguf",
  "SmolVLM2-500M-Video-Instruct-Q8_0.gguf",
]);

export async function deleteDownloadedModel(fileName: string): Promise<void> {
  const target = resolveSafeModelPath(fileName);
  const safeName = path.basename(target);
  if (PROTECTED_CORE_MODELS.has(safeName)) {
    throw new Error(`Built-in GGUF model "${safeName}" is protected and cannot be deleted.`);
  }
  if (loadedModelFile === safeName) {
    await unloadGgufModel("primary");
  }
  if (loadedVisionModelFile === safeName) {
    await unloadVisionModel();
  }
  await fsp.rm(target, { force: true });
}

async function killStaleLlamaServer(): Promise<void> {
  for (const port of [LLAMA_PORT, VISION_PORT]) {
    try {
      spawnSync("pkill", ["-TERM", "-f", `llama-server.*--port ${port}`], {
        stdio: "ignore",
      });
    } catch {
      // ignore
    }
  }

  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const inUse = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: LLAMA_PORT });
      sock.once("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (!inUse) return;
    await new Promise((r) => setTimeout(r, 150));
  }

  try {
    spawnSync("pkill", ["-KILL", "-f", `llama-server.*--port ${LLAMA_PORT}`], {
      stdio: "ignore",
    });
    await new Promise((r) => setTimeout(r, 200));
  } catch {
    // ignore
  }
}

async function stopProcessGracefully(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.killed) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export async function unloadVisionModel(): Promise<void> {
  const proc = visionProc;
  visionProc = null;
  loadedVisionModelFile = null;
  visionServerStatus = "stopped";
  visionLastError = "";
  await stopProcessGracefully(proc);
}

export async function unloadGgufModel(slot: "primary" | "vision" | "all" = "primary"): Promise<void> {
  if (slot === "vision") {
    await unloadVisionModel();
    return;
  }

  const proc = serverProc;
  serverProc = null;
  loadedModelFile = null;
  loadedModelHasVision = false;
  serverStatus = "stopped";
  serverLastError = "";
  await stopProcessGracefully(proc);

  if (slot === "all") {
    await unloadVisionModel();
    await killStaleLlamaServer();
  }
}

async function spawnLlamaSlot(params: {
  slot: "primary" | "vision";
  modelPath: string;
  safeName: string;
  port: number;
  mmprojPath: string | null;
}): Promise<{ fileName: string; status: string; visionReady: boolean; slot: "primary" | "vision" }> {
  const isVisionSlot = params.slot === "vision";
  const baseUrl = isVisionSlot ? VISION_BASE_URL : LLAMA_BASE_URL;
  const threads = String(Math.max(1, os.cpus().length));

  const args = [
    "-m",
    params.modelPath,
    "--host",
    "127.0.0.1",
    "--port",
    String(params.port),
    "-np",
    params.mmprojPath ? "1" : "2",
    "-c",
    params.mmprojPath ? "1536" : "4096",
    "-ctk",
    params.mmprojPath ? "q8_0" : "q4_0",
    "-ctv",
    params.mmprojPath ? "q8_0" : "q4_0",
    "-fa",
    "on",
    "-b",
    params.mmprojPath ? "128" : "512",
    "-ub",
    params.mmprojPath ? "64" : "256",
    "-t",
    threads,
    "--no-warmup",
    "--jinja",
    "--no-webui",
  ];

  if (!params.mmprojPath) {
    args.push("--reasoning-format", "deepseek");
  } else {
    args.push("--mmproj", params.mmprojPath);
  }

  const stderrLines: string[] = [];
  if (isVisionSlot) {
    visionServerStatus = "starting";
    visionLastError = "";
    loadedVisionModelFile = params.safeName;
  } else {
    serverStatus = "starting";
    serverLastError = "";
    loadedModelFile = params.safeName;
    loadedModelHasVision = Boolean(params.mmprojPath);
  }

  const proc = spawn(LLAMA_SERVER_BIN, args, {
    env: {
      ...process.env,
      LD_LIBRARY_PATH: `${BIN_DIR}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ""}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (isVisionSlot) {
    visionProc = proc;
  } else {
    serverProc = proc;
  }

  proc.once("error", (err) => {
    if (isVisionSlot && visionProc === proc) {
      visionProc = null;
      visionServerStatus = "error";
      visionLastError = `Failed to launch vision llama-server: ${err.message}`;
      loadedVisionModelFile = null;
    } else if (!isVisionSlot && serverProc === proc) {
      serverProc = null;
      serverStatus = "error";
      serverLastError = `Failed to launch llama-server: ${err.message}`;
      loadedModelFile = null;
      loadedModelHasVision = false;
    }
  });

  proc.stderr?.on("data", (chunk: Buffer) => {
    const lines = chunk.toString("utf8").split("\n").filter(Boolean);
    stderrLines.push(...lines);
    if (stderrLines.length > 30) {
      stderrLines.splice(0, stderrLines.length - 30);
    }
  });

  proc.once("exit", (code, signal) => {
    const errMsg =
      stderrLines.slice(-3).join(" ") ||
      `llama-server exited unexpectedly (code ${code ?? signal ?? "unknown"}).`;
    if (isVisionSlot && visionProc === proc) {
      visionProc = null;
      if (visionServerStatus === "starting" || visionServerStatus === "running") {
        visionServerStatus = "error";
        visionLastError = errMsg;
        loadedVisionModelFile = null;
      }
    } else if (!isVisionSlot && serverProc === proc) {
      serverProc = null;
      if (serverStatus === "starting" || serverStatus === "running") {
        serverStatus = "error";
        serverLastError = errMsg;
        loadedModelFile = null;
        loadedModelHasVision = false;
      }
    }
  });

  const startedAt = Date.now();
  while (Date.now() - startedAt < 50_000) {
    const activeProc = isVisionSlot ? visionProc : serverProc;
    if (activeProc !== proc) {
      throw new Error((isVisionSlot ? visionLastError : serverLastError) || "llama-server stopped during model load.");
    }
    try {
      const health = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (health.ok) {
        if (isVisionSlot) {
          visionServerStatus = "running";
        } else {
          serverStatus = "running";
        }
        return {
          fileName: params.safeName,
          status: "running",
          visionReady: Boolean(params.mmprojPath),
          slot: params.slot,
        };
      }
    } catch {
      // still loading weights
    }
    await new Promise((r) => setTimeout(r, 350));
  }

  await unloadGgufModel(params.slot);
  const timeoutErr = "Timed out waiting for GGUF model to finish loading.";
  if (isVisionSlot) {
    visionServerStatus = "error";
    visionLastError = timeoutErr;
  } else {
    serverStatus = "error";
    serverLastError = timeoutErr;
  }
  throw new Error(timeoutErr);
}

export async function loadGgufModel(
  fileName: string,
): Promise<{ fileName: string; status: string; visionReady: boolean; slot: "primary" | "vision" }> {
  const modelPath = resolveSafeModelPath(fileName);
  const safeName = path.basename(modelPath);

  if (!fs.existsSync(modelPath)) {
    throw new Error(`Model file "${safeName}" was not found.`);
  }

  const stat = await fsp.stat(modelPath);
  const mem = await getSystemMemoryInfo();
  if (stat.size > mem.maxSafeModelBytes) {
    const gbSize = (stat.size / 1e9).toFixed(2);
    const gbSafe = (mem.maxSafeModelBytes / 1e9).toFixed(2);
    throw new Error(
      `Model "${safeName}" (${gbSize} GB) is larger than this server's safe RAM limit (${gbSafe} GB free). Pick a smaller quantized GGUF (≤ ${gbSafe} GB) or connect an external desktop llama-server.`,
    );
  }

  await ensureLlamaServerBinary();
  const mmprojPath = findMatchingMmproj(safeName);

  // Vision models with mmproj load into the dedicated Vision slot (port 8092).
  // On hosts with >= 950 MB free RAM, BOTH Qwen3 + SmolVLM2 stay warm simultaneously;
  // on tighter 4 GB containers, we gracefully unload primary first so RAM stays safe.
  if (mmprojPath) {
    await unloadVisionModel();
    if (serverProc) {
      const preMem = await getSystemMemoryInfo();
      if (preMem.availableRamBytes < 950_000_000) {
        await unloadGgufModel("primary");
      }
    }
    try {
      return await spawnLlamaSlot({
        slot: "vision",
        modelPath,
        safeName,
        port: VISION_PORT,
        mmprojPath,
      });
    } catch (err) {
      // Fallback: if RAM was too tight to hold both, free primary and retry vision
      if (serverProc) {
        await unloadGgufModel("primary");
        return await spawnLlamaSlot({
          slot: "vision",
          modelPath,
          safeName,
          port: VISION_PORT,
          mmprojPath,
        });
      }
      throw err;
    }
  }

  await unloadGgufModel("primary");
  if (visionProc) {
    const preMem = await getSystemMemoryInfo();
    if (preMem.availableRamBytes < 950_000_000) {
      await unloadVisionModel();
    }
  }
  try {
    return await spawnLlamaSlot({
      slot: "primary",
      modelPath,
      safeName,
      port: LLAMA_PORT,
      mmprojPath: null,
    });
  } catch (err) {
    if (visionProc) {
      await unloadVisionModel();
      return await spawnLlamaSlot({
        slot: "primary",
        modelPath,
        safeName,
        port: LLAMA_PORT,
        mmprojPath: null,
      });
    }
    throw err;
  }
}

async function fetchWithSafeRedirects(startUrl: URL, signal: AbortSignal): Promise<globalThis.Response> {
  let current = startUrl;
  for (let hop = 0; hop < 6; hop++) {
    await assertPublicHost(current);
    const res = await fetch(current.href, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        "User-Agent": "IGORA-AI-GGUF-Loader/1.0",
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error(`Redirect (HTTP ${res.status}) missing location header.`);
      const nextUrl = new URL(loc, current);
      if (nextUrl.protocol !== "https:") {
        throw new Error("Download redirected to a non-HTTPS URL.");
      }
      current = nextUrl;
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects while downloading model.");
}

async function downloadSingleGgufFile(
  parsedUrl: URL,
  destPath: string,
  label: string,
  signal: AbortSignal,
  trackProgress: boolean,
): Promise<void> {
  const partPath = `${destPath}.part`;
  try {
    const res = await fetchWithSafeRedirects(parsedUrl, signal);
    if (!res.ok || !res.body) {
      throw new Error(
        `Download failed with HTTP ${res.status}. Verify the Hugging Face, GitHub, or GitLab file URL.`,
      );
    }

    const contentLength = Number(res.headers.get("content-length") || "0");
    if (trackProgress) {
      downloadState.totalBytes = Number.isFinite(contentLength) ? contentLength : 0;
      const mem = await getSystemMemoryInfo();
      if (downloadState.totalBytes > 25_000_000_000) {
        throw new Error(
          `This file is ${(downloadState.totalBytes / 1e9).toFixed(1)} GB, which cannot run inside this 4 GB RAM container. Choose a ≤ ${(mem.maxSafeModelBytes / 1e9).toFixed(1)} GB GGUF file or run 40 GB models on your own desktop hardware.`,
        );
      }
    }

    const fileStream = fs.createWriteStream(partPath);
    const reader = res.body.getReader();
    let magicChecked = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;

        if (!magicChecked && value.byteLength >= 4) {
          const magic = Buffer.from(value.subarray(0, 4)).toString("ascii");
          if (magic !== "GGUF") {
            throw new Error(
              "Downloaded URL did not return a valid GGUF binary header (use the raw /resolve/ file URL).",
            );
          }
          magicChecked = true;
        }

        if (trackProgress) {
          downloadState.downloadedBytes += value.byteLength;
          downloadState.message = `Downloading ${label}...`;
        }

        if (!fileStream.write(value)) {
          await new Promise<void>((resolve) => fileStream.once("drain", resolve));
        }
      }
    } finally {
      await new Promise<void>((resolve) => fileStream.end(() => resolve()));
    }

    await fsp.rename(partPath, destPath);
  } catch (err) {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    throw err;
  }
}

export function startModelDownload(params: {
  url: string;
  fileName?: string;
  autoLoad?: boolean;
}): DownloadState {
  if (downloadState.active) {
    throw new Error("Another model download is already in progress. Cancel or wait for it to finish.");
  }

  const parsedUrl = normalizeModelSourceUrl(params.url);
  const inferredName = params.fileName || path.basename(parsedUrl.pathname) || "model.gguf";
  const safeName = sanitizeModelFileName(inferredName);

  const controller = new AbortController();
  downloadAbort = controller;
  downloadState = {
    active: true,
    fileName: safeName,
    sourceUrl: parsedUrl.href,
    downloadedBytes: 0,
    totalBytes: 0,
    status: "downloading",
    message: `Connecting to ${parsedUrl.hostname}...`,
  };

  void (async () => {
    const destPath = resolveSafeModelPath(safeName);
    try {
      await ensureDirs();
      await downloadSingleGgufFile(parsedUrl, destPath, safeName, controller.signal, true);

      // If this curated model also has a vision projector (mmproj), fetch it automatically
      const curatedMatch = CURATED_MODELS.find(
        (m) => m.fileName === safeName && m.mmprojUrl && m.mmprojFileName,
      );
      if (curatedMatch?.mmprojUrl && curatedMatch.mmprojFileName) {
        downloadState.message = `Downloading vision projector (${curatedMatch.mmprojFileName})...`;
        const mmprojDest = path.join(MMPROJ_DIR, sanitizeModelFileName(curatedMatch.mmprojFileName));
        if (!fs.existsSync(mmprojDest)) {
          await downloadSingleGgufFile(
            normalizeModelSourceUrl(curatedMatch.mmprojUrl),
            mmprojDest,
            curatedMatch.mmprojFileName,
            controller.signal,
            false,
          );
        }
      }

      if (params.autoLoad !== false) {
        const finalStat = await fsp.stat(destPath);
        const latestMem = await getSystemMemoryInfo();
        if (finalStat.size <= latestMem.maxSafeModelBytes) {
          downloadState.status = "loading";
          downloadState.message = `Auto-loading ${safeName} into llama-server...`;
          await loadGgufModel(safeName);
          downloadState.status = "done";
          downloadState.message = `${safeName} downloaded and loaded cleanly.`;
        } else {
          downloadState.status = "done";
          downloadState.message = `${safeName} saved (${(finalStat.size / 1e9).toFixed(2)} GB). Exceeds server safe RAM (${(latestMem.maxSafeModelBytes / 1e9).toFixed(2)} GB).`;
        }
      } else {
        downloadState.status = "done";
        downloadState.message = `${safeName} downloaded.`;
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        downloadState.status = "cancelled";
        downloadState.message = "Download cancelled.";
      } else {
        downloadState.status = "error";
        downloadState.message = (err as Error)?.message || "Model download failed.";
      }
    } finally {
      downloadState.active = false;
      downloadAbort = null;
    }
  })();

  return downloadState;
}

export function cancelModelDownload(): DownloadState {
  if (downloadAbort) {
    downloadAbort.abort();
  }
  return downloadState;
}

export async function getGgufRuntimeStatus() {
  const [models, memory] = await Promise.all([
    listDownloadedModels(),
    getSystemMemoryInfo(),
  ]);
  const visionActive =
    (visionServerStatus === "running" && Boolean(loadedVisionModelFile)) ||
    (loadedModelHasVision && serverStatus === "running");
  return {
    binaryReady: fs.existsSync(LLAMA_SERVER_BIN),
    serverStatus,
    loadedModelFile,
    visionModelFile: loadedVisionModelFile,
    visionServerStatus,
    dualLoaded:
      serverStatus === "running" &&
      Boolean(loadedModelFile) &&
      visionServerStatus === "running" &&
      Boolean(loadedVisionModelFile),
    visionReady: visionActive,
    thinkingReady: Boolean(loadedModelFile && isThinkingModelName(loadedModelFile)),
    hasVisionModelDownloaded: models.some((m) => m.hasVision),
    serverLastError: serverLastError || visionLastError,
    download: downloadState,
    models,
    memory,
  };
}

export async function searchHuggingFaceGguf(query: string) {
  const q = query.trim();
  const url = q
    ? `https://huggingface.co/api/models?search=${encodeURIComponent(q)}&filter=gguf&sort=downloads&direction=-1&limit=12`
    : `https://huggingface.co/api/models?filter=gguf&sort=downloads&direction=-1&limit=12`;

  const res = await fetch(url, {
    headers: { "User-Agent": "IGORA-AI/1.0" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Hugging Face search returned HTTP ${res.status}.`);
  }
  const list = (await res.json()) as any[];
  return list.map((item) => ({
    id: String(item.id || item.modelId || ""),
    downloads: Number(item.downloads || 0),
    likes: Number(item.likes || 0),
    tags: Array.isArray(item.tags) ? item.tags.slice(0, 6).map(String) : [],
  }));
}

export async function listHuggingFaceRepoGgufFiles(repoId: string) {
  const cleanRepo = repoId.trim().replace(/^\/+|\/+$/g, "");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanRepo)) {
    throw new Error("Invalid Hugging Face repository format. Expected owner/repo.");
  }

  const res = await fetch(`https://huggingface.co/api/models/${cleanRepo}?blobs=true`, {
    headers: { "User-Agent": "IGORA-AI/1.0" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Could not inspect repository "${cleanRepo}" (HTTP ${res.status}).`);
  }
  const data = (await res.json()) as { siblings?: Array<{ rfilename?: string; size?: number }> };
  const mem = await getSystemMemoryInfo();

  const files = (data.siblings ?? [])
    .filter((s) => typeof s.rfilename === "string" && s.rfilename.toLowerCase().endsWith(".gguf"))
    .map((s) => {
      const fileName = String(s.rfilename);
      const sizeBytes = Number(s.size || 0);
      return {
        fileName,
        sizeBytes,
        fitsInServerRam: sizeBytes > 0 ? sizeBytes <= mem.maxSafeModelBytes : true,
        downloadUrl: `https://huggingface.co/${cleanRepo}/resolve/main/${fileName}`,
      };
    })
    .sort((a, b) => a.sizeBytes - b.sizeBytes);

  return {
    repo: cleanRepo,
    maxSafeModelBytes: mem.maxSafeModelBytes,
    files,
  };
}

export function isLocalServerRunning(): boolean {
  return serverStatus === "running" && Boolean(loadedModelFile);
}

export function isLoadedModelVisionCapable(): boolean {
  return (
    (visionServerStatus === "running" && Boolean(loadedVisionModelFile)) ||
    (serverStatus === "running" && loadedModelHasVision)
  );
}

export function getLoadedModelName(): string | null {
  return loadedModelFile;
}

export function getLoadedVisionModelName(): string | null {
  return loadedVisionModelFile;
}

export async function ensureVisionModelForMedia(): Promise<{ switched: boolean; modelFile: string }> {
  if (visionServerStatus === "running" && loadedVisionModelFile) {
    return { switched: false, modelFile: loadedVisionModelFile };
  }
  if (serverStatus === "running" && loadedModelHasVision && loadedModelFile) {
    return { switched: false, modelFile: loadedModelFile };
  }
  const models = await listDownloadedModels();
  const visionModel = models.find((m) => m.hasVision && m.fitsInRam);
  if (!visionModel) {
    throw new Error(
      "Vision GGUF model (SmolVLM2 500M) is still auto-provisioning on the server. Retry in a few seconds.",
    );
  }
  await loadGgufModel(visionModel.fileName);
  return { switched: true, modelFile: visionModel.fileName };
}

export async function ensurePrimaryModelReady(): Promise<{ switched: boolean; modelFile: string } | null> {
  if (serverStatus === "running" && loadedModelFile) {
    return { switched: false, modelFile: loadedModelFile };
  }
  const models = await listDownloadedModels();
  const primary =
    models.find((m) => m.fitsInRam && /qwen3-1\.7b/i.test(m.fileName)) ||
    models.find((m) => m.fitsInRam && !m.hasVision) ||
    models.find((m) => m.fitsInRam);
  if (!primary) return null;
  await loadGgufModel(primary.fileName);
  return { switched: true, modelFile: primary.fileName };
}

async function ensureDefaultModelDownloaded(spec: CuratedModelSpec): Promise<boolean> {
  try {
    await ensureDirs();
    const destPath = resolveSafeModelPath(spec.fileName);
    if (!fs.existsSync(destPath)) {
      downloadState = {
        active: true,
        fileName: spec.fileName,
        sourceUrl: spec.downloadUrl,
        downloadedBytes: 0,
        totalBytes: spec.sizeBytes,
        status: "downloading",
        message: `Auto-downloading ${spec.name}...`,
      };
      const ac = new AbortController();
      await downloadSingleGgufFile(
        normalizeModelSourceUrl(spec.downloadUrl),
        destPath,
        spec.fileName,
        ac.signal,
        true,
      );
    }

    if (spec.mmprojUrl && spec.mmprojFileName) {
      const mmprojDest = path.join(MMPROJ_DIR, sanitizeModelFileName(spec.mmprojFileName));
      if (!fs.existsSync(mmprojDest)) {
        const ac = new AbortController();
        downloadState.message = `Auto-downloading ${spec.mmprojFileName}...`;
        await downloadSingleGgufFile(
          normalizeModelSourceUrl(spec.mmprojUrl),
          mmprojDest,
          spec.mmprojFileName,
          ac.signal,
          false,
        );
      }
    }

    if (downloadState.active) {
      downloadState = {
        ...downloadState,
        active: false,
        status: "done",
        message: `${spec.fileName} ready.`,
      };
    }
    return fs.existsSync(destPath);
  } catch (err) {
    downloadState = {
      ...downloadState,
      active: false,
      status: "error",
      message: (err as Error)?.message || `Auto-download failed for ${spec.fileName}.`,
    };
    return false;
  }
}

export async function autoLoadFirstDownloadedModel(): Promise<void> {
  if (serverStatus === "running" || serverStatus === "starting") return;
  await killStaleLlamaServer();
  await ensureLlamaServerBinary();

  // Auto-provision BOTH core GGUF models automatically in code if missing (zero manual clicking required):
  //   1) Qwen3 1.7B (Thinking + 119 Languages + Coding)
  //   2) SmolVLM2 500M Video & Image Vision (+ mmproj)
  const qwenSpec = CURATED_MODELS.find((m) => m.id === "qwen3-1.7b");
  const visionSpec = CURATED_MODELS.find((m) => m.id === "smolvlm2-500m-video");

  if (qwenSpec) {
    await ensureDefaultModelDownloaded(qwenSpec);
  }

  let models = await listDownloadedModels();

  // 1. Load primary Thinking/Multilingual/Coding GGUF (Qwen3-1.7B) with optimized q8_0 KV cache
  const preferredPrimary =
    models.find((m) => m.fitsInRam && /qwen3-1\.7b/i.test(m.fileName)) ||
    models.find((m) => m.fitsInRam && !m.hasVision) ||
    models.find((m) => m.fitsInRam);

  if (preferredPrimary) {
    await loadGgufModel(preferredPrimary.fileName);
  }

  // 2. Ensure SmolVLM2 500M Vision + mmproj is also downloaded automatically, and warm-load it
  //    on port 8092 when container has >= 700 MB real free RAM headroom
  if (visionSpec) {
    await ensureDefaultModelDownloaded(visionSpec);
    models = await listDownloadedModels();
  }

  const preferredVision = models.find(
    (m) => m.hasVision && m.fitsInRam && m.fileName !== preferredPrimary?.fileName,
  );
  if (preferredVision) {
    const postMem = await getSystemMemoryInfo();
    if (postMem.availableRamBytes >= 1_150_000_000) {
      try {
        await loadGgufModel(preferredVision.fileName);
      } catch (err) {
        // Non-fatal: primary stays loaded, vision will hot-load on demand if RAM is tight
        visionLastError = (err as Error)?.message || "Vision model deferred until media upload.";
      }
    } else {
      visionLastError = "Vision model pre-downloaded and ready on demand.";
    }
  }
}

export async function callLocalCompletion(params: {
  systemPrompt: string;
  userPrompt: string;
  maxTokens?: number;
  temperature?: number;
  thinkingMode?: boolean;
  idSlot?: number;
  jsonSchema?: Record<string, unknown>;
}): Promise<{ content: string; thinking: string }> {
  if (!isLocalServerRunning()) {
    throw new Error(
      "No local GGUF model is loaded yet. Open Local GGUF & System to load Qwen3 1.7B or another Hugging Face model.",
    );
  }

  const enableThinking = Boolean(params.thinkingMode) && !params.jsonSchema;

  const body: Record<string, unknown> = {
    model: loadedModelFile,
    stream: false,
    cache_prompt: true,
    id_slot: params.idSlot ?? 1,
    temperature: params.temperature ?? 0.55,
    max_tokens: params.maxTokens ?? 1800,
    chat_template_kwargs: { enable_thinking: enableThinking },
    messages: [
      { role: "system", content: params.systemPrompt },
      { role: "user", content: params.userPrompt },
    ],
  };

  if (params.jsonSchema) {
    body.response_format = {
      type: "json_schema",
      json_schema: {
        name: "structured_output",
        schema: params.jsonSchema,
      },
    };
  }

  const res = await fetch(`${LLAMA_BASE_URL}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(180_000),
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`Local GGUF server returned HTTP ${res.status}.`);
  }
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
  };

  const rawContent = json.choices?.[0]?.message?.content?.trim() || "";
  const rawReasoning = json.choices?.[0]?.message?.reasoning_content?.trim() || "";

  // Also parse inline <think>...</think> fallback if model emitted raw tags
  let thinking = rawReasoning;
  let content = rawContent;
  const tagMatch = rawContent.match(/<think>([\s\S]*?)<\/think>/i);
  if (tagMatch) {
    if (!thinking) thinking = tagMatch[1].trim();
    content = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  }

  return { content, thinking };
}

export async function streamLocalCompletion(params: {
  messages: LocalChatMessage[];
  thinkingMode?: boolean;
  target?: "primary" | "vision";
  maxTokens?: number;
  temperature?: number;
  idSlot?: number;
  onDelta: (text: string) => void;
  onThinking?: (text: string) => void;
  signal?: AbortSignal;
}): Promise<{ content: string; thinking: string }> {
  const useVisionSlot =
    params.target === "vision" &&
    visionServerStatus === "running" &&
    Boolean(loadedVisionModelFile);

  if (!useVisionSlot && !isLocalServerRunning()) {
    throw new Error(
      "No local GGUF model is loaded yet. Open Local GGUF & System to load a Hugging Face model.",
    );
  }

  const targetUrl = useVisionSlot ? VISION_BASE_URL : LLAMA_BASE_URL;
  const targetModel = useVisionSlot ? loadedVisionModelFile : loadedModelFile;
  const enableThinking = Boolean(params.thinkingMode) && !useVisionSlot && !loadedModelHasVision;

  const reqBody: Record<string, unknown> = {
    model: targetModel,
    stream: true,
    cache_prompt: true,
    temperature: params.temperature ?? (enableThinking ? 0.55 : 0.65),
    top_p: 0.9,
    min_p: 0.05,
    max_tokens: params.maxTokens ?? 2048,
    chat_template_kwargs: { enable_thinking: enableThinking },
    messages: params.messages,
  };
  if (!useVisionSlot) {
    reqBody.id_slot = params.idSlot ?? 0;
  }

  const res = await fetch(`${targetUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: params.signal,
    body: JSON.stringify(reqBody),
  });

  if (!res.ok || !res.body) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Local GGUF engine error (HTTP ${res.status}): ${errBody.slice(0, 180)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullContent = "";
  let fullThinking = "";
  let inThinkTag = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const dataStr = trimmed.slice(5).trim();
      if (dataStr === "[DONE]") continue;
      try {
        const parsed = JSON.parse(dataStr);
        const choiceDelta = parsed?.choices?.[0]?.delta;

        const reasoningChunk = choiceDelta?.reasoning_content;
        if (typeof reasoningChunk === "string" && reasoningChunk) {
          fullThinking += reasoningChunk;
          params.onThinking?.(reasoningChunk);
        }

        let contentChunk: string = typeof choiceDelta?.content === "string" ? choiceDelta.content : "";
        if (!contentChunk) continue;

        // Handle inline <think>...</think> tags if emitted inside content
        if (contentChunk.includes("<think>")) {
          const [before, after] = contentChunk.split("<think>");
          if (before) {
            fullContent += before;
            params.onDelta(before);
          }
          inThinkTag = true;
          contentChunk = after || "";
        }
        if (inThinkTag) {
          if (contentChunk.includes("</think>")) {
            const [thinkPart, after] = contentChunk.split("</think>");
            if (thinkPart) {
              fullThinking += thinkPart;
              params.onThinking?.(thinkPart);
            }
            inThinkTag = false;
            if (after) {
              fullContent += after;
              params.onDelta(after);
            }
          } else if (contentChunk) {
            fullThinking += contentChunk;
            params.onThinking?.(contentChunk);
          }
          continue;
        }

        if (contentChunk) {
          fullContent += contentChunk;
          params.onDelta(contentChunk);
        }
      } catch {
        // ignore partial JSON chunk
      }
    }
  }
  return { content: fullContent, thinking: fullThinking };
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    if (serverProc && !serverProc.killed) {
      try {
        serverProc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  });
}
