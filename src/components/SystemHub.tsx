import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Database,
  Download,
  ExternalLink,
  FileCode2,
  HardDrive,
  Link2,
  Play,
  RefreshCw,
  Search,
  Server,
  Square,
  Trash2,
  Upload,
} from "lucide-react";
import type {
  GgufInspectionResult,
  LocalRuntimeStatus,
  SystemSettings,
  TtsEngine,
  TtsVoice,
} from "../types";
import { inspectGgufFile } from "../lib/gguf";
import { testLocalLlmEndpoint } from "../lib/localLlm";
import {
  downloadTextFile,
  formatBytes,
  formatClientFetchError,
  formatNumber,
  getStorageBreakdown,
} from "../lib/storage";
import { apiUrl, getApiBaseUrl, isStaticPagesHost, setApiBaseUrl } from "../lib/apiBase";

interface SystemHubProps {
  settings: SystemSettings;
  onUpdateSettings: (partial: Partial<SystemSettings>) => void;
  onCleanImages: () => void;
  onPruneDrafts: () => void;
  onResetWorkspace: () => void;
  onExportBackup: () => string;
  onImportBackup: (jsonString: string) => { ok: boolean; message: string };
  onExportEmailsCsv: () => void;
  onLocalModelChanged?: (modelName: string | null, visionModelName?: string | null) => void;
  onOpenGoogleWorkspace?: () => void;
  googleConnected?: boolean;
}

const VOICES: TtsVoice[] = ["Kore", "Puck", "Charon", "Fenrir", "Zephyr"];

export function SystemHub({
  settings,
  onUpdateSettings,
  onCleanImages,
  onPruneDrafts,
  onResetWorkspace,
  onExportBackup,
  onImportBackup,
  onExportEmailsCsv,
  onLocalModelChanged,
  onOpenGoogleWorkspace,
  googleConnected,
}: SystemHubProps) {
  const [runtime, setRuntime] = useState<LocalRuntimeStatus | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  // Direct URL downloader (HF / GitHub / GitLab)
  const [directUrl, setDirectUrl] = useState("");
  const [autoLoadOnDownload, setAutoLoadOnDownload] = useState(true);

  // Hugging Face live repo search
  const [hfQuery, setHfQuery] = useState("");
  const [hfSearching, setHfSearching] = useState(false);
  const [hfRepos, setHfRepos] = useState<
    Array<{ id: string; downloads: number; likes: number; tags: string[] }>
  >([]);
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null);
  const [repoFiles, setRepoFiles] = useState<
    Array<{ fileName: string; sizeBytes: number; fitsInServerRam: boolean; downloadUrl: string }>
  >([]);
  const [loadingRepoFiles, setLoadingRepoFiles] = useState(false);

  // External server test
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    models: string[];
  } | null>(null);

  // GGUF header inspector
  const [ggufInfo, setGgufInfo] = useState<GgufInspectionResult | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [backupMsg, setBackupMsg] = useState<string | null>(null);
  const [backendUrlInput, setBackendUrlInput] = useState<string>(() => getApiBaseUrl());
  const [backendStatusMsg, setBackendStatusMsg] = useState<string | null>(null);
  const backupInputRef = useRef<HTMLInputElement>(null);
  const ggufInputRef = useRef<HTMLInputElement>(null);

  const storage = getStorageBreakdown();

  const refreshStatus = useCallback(async () => {
    try {
      const res = await fetch(apiUrl("/api/local/status"));
      const data = (await res.json()) as LocalRuntimeStatus;
      if (res.ok) {
        setRuntime(data);
        onLocalModelChanged?.(data.loadedModelFile, data.visionModelFile ?? null);
      }
    } catch {
      // ignore background poll error
    }
  }, [onLocalModelChanged]);

  const handleSaveBackendUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setBackendStatusMsg(null);
    const saved = setApiBaseUrl(backendUrlInput);
    setBackendUrlInput(saved);
    try {
      const res = await fetch(apiUrl("/api/health"), { signal: AbortSignal.timeout(6000) });
      const data = await res.json();
      if (res.ok && data?.ok) {
        setBackendStatusMsg(
          `Connected${saved ? ` to ${saved}` : " (same-origin)"} · ${data.loadedModelFile || "Backend ready"}`,
        );
        await refreshStatus();
      } else {
        setBackendStatusMsg("Backend URL saved, but health check did not return OK.");
      }
    } catch {
      setBackendStatusMsg(
        saved
          ? `Saved ${saved}, but could not reach /api/health yet. Make sure the IGORA container is running.`
          : "Reset to same-origin backend.",
      );
    }
  };

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    const active =
      runtime?.download?.active ||
      runtime?.serverStatus === "starting" ||
      runtime?.visionServerStatus === "starting";
    if (!active) return;
    const timer = window.setInterval(refreshStatus, 1000);
    return () => window.clearInterval(timer);
  }, [runtime?.download?.active, runtime?.serverStatus, runtime?.visionServerStatus, refreshStatus]);

  const handleDownloadUrl = async (url: string, fileName?: string) => {
    setRuntimeError(null);
    setActionBusy("download");
    try {
      const res = await fetch(apiUrl("/api/local/download"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, fileName, autoLoad: autoLoadOnDownload }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Could not start download.");
      onUpdateSettings({
        engineMode: "local",
        localLlm: { ...settings.localLlm, localTarget: "server", enabled: true },
      });
      await refreshStatus();
    } catch (err) {
      setRuntimeError(formatClientFetchError(err, "Download failed."));
    } finally {
      setActionBusy(null);
    }
  };

  const handleCancelDownload = async () => {
    await fetch(apiUrl("/api/local/download/cancel"), { method: "POST" });
    await refreshStatus();
  };

  const handleLoadModel = async (fileName: string) => {
    setRuntimeError(null);
    setActionBusy(fileName);
    try {
      const res = await fetch(apiUrl("/api/local/load"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Could not load GGUF model.");
      onUpdateSettings({
        engineMode: "local",
        localLlm: {
          ...settings.localLlm,
          localTarget: "server",
          enabled: true,
          modelName: fileName,
        },
      });
      await refreshStatus();
    } catch (err) {
      setRuntimeError(formatClientFetchError(err, "Model load failed."));
    } finally {
      setActionBusy(null);
    }
  };

  const handleUnloadModel = async (slot: "primary" | "vision" | "all" = "all") => {
    setActionBusy(`unload:${slot}`);
    await fetch(apiUrl("/api/local/unload"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slot }),
    });
    await refreshStatus();
    setActionBusy(null);
  };

  const handleDeleteModel = async (fileName: string) => {
    setActionBusy(`del:${fileName}`);
    await fetch(apiUrl(`/api/local/models/${encodeURIComponent(fileName)}`), { method: "DELETE" });
    await refreshStatus();
    setActionBusy(null);
  };

  const handleHfSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    setRuntimeError(null);
    setHfSearching(true);
    setSelectedRepo(null);
    setRepoFiles([]);
    try {
      const res = await fetch(apiUrl(`/api/local/hf/search?q=${encodeURIComponent(hfQuery.trim())}`));
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Hugging Face search failed.");
      setHfRepos(Array.isArray(data.results) ? data.results : []);
    } catch (err) {
      setRuntimeError(formatClientFetchError(err, "Hugging Face search failed."));
    } finally {
      setHfSearching(false);
    }
  };

  const handleInspectRepo = async (repoId: string) => {
    setSelectedRepo(repoId);
    setLoadingRepoFiles(true);
    setRepoFiles([]);
    setRuntimeError(null);
    try {
      const res = await fetch(apiUrl(`/api/local/hf/files?repo=${encodeURIComponent(repoId)}`));
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Could not list GGUF files.");
      setRepoFiles(Array.isArray(data.files) ? data.files : []);
    } catch (err) {
      setRuntimeError(formatClientFetchError(err, "Could not list GGUF files."));
    } finally {
      setLoadingRepoFiles(false);
    }
  };

  const handleTestEndpoint = async () => {
    setTesting(true);
    setTestResult(null);
    const res = await testLocalLlmEndpoint(settings.localLlm);
    setTestResult(res);
    if (res.ok && res.models.length > 0 && !settings.localLlm.modelName) {
      onUpdateSettings({
        localLlm: { ...settings.localLlm, modelName: res.models[0], enabled: true },
      });
    }
    setTesting(false);
  };

  const handleGgufSelected = async (file?: File) => {
    if (!file) return;
    setInspecting(true);
    try {
      const result = await inspectGgufFile(file);
      setGgufInfo(result);
    } finally {
      setInspecting(false);
      if (ggufInputRef.current) ggufInputRef.current.value = "";
    }
  };

  const handleCopyCmd = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedCmd(key);
    window.setTimeout(() => setCopiedCmd(null), 1600);
  };

  const handleImportFile = async (file?: File) => {
    if (!file) return;
    const raw = await file.text();
    const res = onImportBackup(raw);
    setBackupMsg(res.message);
    window.setTimeout(() => setBackupMsg(null), 3500);
    if (backupInputRef.current) backupInputRef.current.value = "";
  };

  const dl = runtime?.download;
  const dlPct =
    dl && dl.totalBytes > 0
      ? Math.min(100, Math.round((dl.downloadedBytes / dl.totalBytes) * 100))
      : 0;

  const llamaCmd = `llama-server -m ./your-model.gguf --port 8080 -c 32768 --host 127.0.0.1`;
  const ollamaCmd = `OLLAMA_ORIGINS="*" ollama serve`;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto bg-[#F6F7F9] p-5 sm:p-8 dark:bg-[#0B0F14]">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
        <div>
          <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
            Local GGUF &amp; System Hub
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Download and run open-source GGUF models directly from Hugging Face, GitHub, or GitLab
            with zero Cloud API keys.
          </p>
        </div>

        {/* GitHub Pages / Remote Backend Bridge URL */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-[#10161D]">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                IGORA Backend Bridge (Cloudflare Workers &amp; Container Runtime)
              </h2>
              <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                {isStaticPagesHost()
                  ? "Connect your running IGORA Dual-GGUF + Sandboxed Terminal backend URL below to enable both pre-baked GGUF models, Terminal, and persistent Library."
                  : "Leave empty when running full-stack locally or in Cloud Run. On Cloudflare Workers (workers.dev), set IGORA_BACKEND_URL in Worker Variables or paste your backend URL here."}
              </p>
            </div>
          </div>
          <form onSubmit={handleSaveBackendUrl} className="mt-3 flex flex-col gap-2 sm:flex-row">
            <input
              value={backendUrlInput}
              onChange={(e) => setBackendUrlInput(e.target.value)}
              placeholder="https://your-igora-backend.example.com (leave empty for same-origin)"
              className="h-9 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 font-mono text-xs text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
            />
            <button
              type="submit"
              className="h-9 shrink-0 rounded-lg bg-slate-900 px-4 text-xs font-medium text-white hover:bg-slate-800 dark:bg-teal-600 dark:hover:bg-teal-500"
            >
              Save &amp; Connect
            </button>
          </form>
          {backendStatusMsg && (
            <p className="mt-2 text-xs text-teal-700 dark:text-teal-400">{backendStatusMsg}</p>
          )}
        </section>

        {/* Engine Mode & Runtime Status */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-[#10161D]">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <Server className="mt-0.5 h-5 w-5 text-slate-600 dark:text-slate-400" />
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                  Built-in Dual-GGUF Runtime (Zero API Key)
                </h2>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                  {runtime?.dualLoaded
                    ? `Dual-Loaded (RAM Optimized): ${runtime.loadedModelFile} + ${runtime.visionModelFile}`
                    : runtime?.loadedModelFile
                      ? `Primary active: ${runtime.loadedModelFile}${runtime.visionModelFile ? ` · Vision: ${runtime.visionModelFile}` : ""}`
                      : "Auto-provisioning & loading built-in Qwen3 1.7B + SmolVLM2 500M GGUF models..."}
                </p>
                {(runtime?.loadedModelFile || runtime?.visionModelFile) && (
                  <div className="mt-2 flex flex-wrap gap-2 text-[11px] font-mono">
                    {runtime.loadedModelFile && (
                      <span className="inline-flex items-center gap-1.5 rounded-md border border-teal-200 bg-teal-50 px-2 py-0.5 text-teal-800 dark:border-teal-800 dark:bg-teal-950/40 dark:text-teal-300">
                        Primary (Thinking/Code/Agent): {runtime.loadedModelFile}
                      </span>
                    )}
                    {runtime.visionModelFile && (
                      <span className="inline-flex items-center gap-1.5 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-indigo-800 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300">
                        Vision/Video (JPG/MP4): {runtime.visionModelFile}
                      </span>
                    )}
                  </div>
                )}
                {runtime?.memory && (
                  <p className="mt-1.5 font-mono text-[11px] tabular-nums text-slate-500">
                    Server RAM: {formatBytes(runtime.memory.availableRamBytes)} free of{" "}
                    {formatBytes(runtime.memory.totalRamBytes)} · Safe GGUF limit:{" "}
                    {formatBytes(runtime.memory.maxSafeModelBytes)} · {runtime.memory.cpuCores} vCPU
                    {" · "}Q8 KV Cache + Flash Attention
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex rounded-lg bg-slate-100 p-1 dark:bg-slate-900">
                <button
                  onClick={() =>
                    onUpdateSettings({
                      engineMode: "local",
                      localLlm: { ...settings.localLlm, localTarget: "server", enabled: true },
                    })
                  }
                  className={`rounded-md px-3 py-1 text-xs font-medium whitespace-nowrap ${
                    settings.engineMode === "local" && settings.localLlm.localTarget === "server"
                      ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                      : "text-slate-600 dark:text-slate-400"
                  }`}
                >
                  Built-in GGUF
                </button>
                <button
                  onClick={() =>
                    onUpdateSettings({
                      engineMode: "local",
                      localLlm: { ...settings.localLlm, localTarget: "external", enabled: true },
                    })
                  }
                  className={`rounded-md px-3 py-1 text-xs font-medium whitespace-nowrap ${
                    settings.engineMode === "local" && settings.localLlm.localTarget === "external"
                      ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                      : "text-slate-600 dark:text-slate-400"
                  }`}
                >
                  External URL
                </button>
                <button
                  onClick={() => onUpdateSettings({ engineMode: "cloud" })}
                  className={`rounded-md px-3 py-1 text-xs font-medium whitespace-nowrap ${
                    settings.engineMode === "cloud"
                      ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                      : "text-slate-600 dark:text-slate-400"
                  }`}
                >
                  Cloud AI
                </button>
              </div>
              <button
                onClick={refreshStatus}
                className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                title="Refresh status"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {runtimeError && (
            <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-200">
              {runtimeError}
            </div>
          )}

          {runtime?.serverLastError && runtime.serverStatus === "error" && (
            <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
              {runtime.serverLastError}
            </div>
          )}

          {/* Active Download Progress */}
          {dl && (dl.active || (dl.status !== "idle" && dl.message)) && (
            <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-[#0B0F14]">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-medium text-slate-800 dark:text-slate-200">
                  {dl.message || dl.fileName}
                </span>
                <div className="flex items-center gap-3 font-mono tabular-nums text-slate-500">
                  <span>
                    {formatBytes(dl.downloadedBytes)}
                    {dl.totalBytes > 0 ? ` / ${formatBytes(dl.totalBytes)} (${dlPct}%)` : ""}
                  </span>
                  {dl.active && (
                    <button
                      onClick={handleCancelDownload}
                      className="rounded border border-slate-300 px-2 py-0.5 text-[11px] font-sans font-medium text-slate-700 hover:bg-slate-200 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
              {dl.active && (
                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                  <div
                    className="h-full bg-teal-600 transition-all duration-300"
                    style={{ width: `${dl.totalBytes > 0 ? Math.max(2, dlPct) : 35}%` }}
                  />
                </div>
              )}
            </div>
          )}

          {/* Downloaded GGUF Models on Server */}
          <div className="mt-5 border-t border-slate-200 pt-4 dark:border-slate-800">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                Downloaded GGUF Models ({runtime?.models.length ?? 0})
              </h3>
              {(runtime?.loadedModelFile || runtime?.visionModelFile) && (
                <div className="flex items-center gap-1.5">
                  {runtime?.loadedModelFile && (
                    <button
                      onClick={() => handleUnloadModel("primary")}
                      disabled={actionBusy !== null}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <Square className="h-2.5 w-2.5 fill-current" />
                      Unload Primary
                    </button>
                  )}
                  {runtime?.visionModelFile && (
                    <button
                      onClick={() => handleUnloadModel("vision")}
                      disabled={actionBusy !== null}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <Square className="h-2.5 w-2.5 fill-current" />
                      Unload Vision
                    </button>
                  )}
                  {runtime?.dualLoaded && (
                    <button
                      onClick={() => handleUnloadModel("all")}
                      disabled={actionBusy !== null}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      Unload Both
                    </button>
                  )}
                </div>
              )}
            </div>

            {!runtime?.models.length ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                No GGUF files saved on the server yet. Download any model from the catalog, Hugging
                Face search, or direct URL below.
              </p>
            ) : (
              <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                {runtime.models.map((m) => (
                  <div
                    key={m.fileName}
                    className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono font-medium text-slate-900 dark:text-slate-100">
                        {m.fileName}
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
                        {formatBytes(m.sizeBytes)} ·{" "}
                        {m.loaded
                          ? "Loaded & running"
                          : m.fitsInRam
                            ? "Ready to load"
                            : "Exceeds server RAM"}
                        {m.supportsThinking ? " · Thinking Mode" : ""}
                        {m.hasVision ? " · Vision/Video (mmproj)" : ""}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      {m.loaded ? (
                        <span className="font-medium text-teal-700 dark:text-teal-400">
                          Active
                        </span>
                      ) : (
                        <button
                          disabled={actionBusy !== null || !m.fitsInRam}
                          onClick={() => handleLoadModel(m.fileName)}
                          className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2.5 py-1 font-medium text-white hover:bg-slate-800 disabled:opacity-40 dark:bg-teal-600 dark:hover:bg-teal-500"
                        >
                          <Play className="h-3 w-3" />
                          {actionBusy === m.fileName ? "Loading..." : "Load"}
                        </button>
                      )}
                      {m.fileName !== "Qwen3-1.7B-Q4_K_M.gguf" &&
                        m.fileName !== "SmolVLM2-500M-Video-Instruct-Q8_0.gguf" && (
                          <button
                            disabled={actionBusy !== null}
                            onClick={() => handleDeleteModel(m.fileName)}
                            className="rounded p-1 text-slate-400 hover:text-red-600"
                            title="Delete model file"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* Curated Quick-Install Hugging Face GGUF Models */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-[#10161D]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                Built-in &amp; Optional GGUF Models
              </h2>
              <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                Qwen3 1.7B (Thinking + 119 Languages + Coding) and SmolVLM2 500M (JPG/MP4 Vision)
                are pre-downloaded and auto-loaded automatically on server startup.
              </p>
            </div>
            <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
              <input
                type="checkbox"
                checked={autoLoadOnDownload}
                onChange={(e) => setAutoLoadOnDownload(e.target.checked)}
                className="accent-teal-600"
              />
              Auto-load after download
            </label>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {(runtime?.curated ?? []).map((item) => {
              const alreadyDownloaded = runtime?.models.some((m) => m.fileName === item.fileName);
              const isLoaded =
                runtime?.loadedModelFile === item.fileName ||
                runtime?.visionModelFile === item.fileName;
              const fits = runtime?.memory ? item.sizeBytes <= runtime.memory.maxSafeModelBytes : true;
              return (
                <div
                  key={item.id}
                  className="flex flex-col justify-between rounded-lg border border-slate-200 p-4 dark:border-slate-800"
                >
                  <div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      {item.category} · <span className="font-mono tabular-nums">{item.sizeLabel}</span>
                    </div>
                    <h3 className="mt-1 font-display text-sm font-semibold text-slate-900 dark:text-white">
                      {item.name}
                    </h3>
                    <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                      {item.description}
                    </p>
                    {item.capabilities && item.capabilities.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] text-teal-700 dark:text-teal-400">
                        {item.capabilities.map((cap) => (
                          <span
                            key={cap}
                            className="rounded bg-teal-50 px-1.5 py-0.5 dark:bg-teal-950/40"
                          >
                            {cap}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800/80">
                    <a
                      href={`https://huggingface.co/${item.repo}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-900 dark:hover:text-slate-200"
                    >
                      Hugging Face
                      <ExternalLink className="h-3 w-3" />
                    </a>
                    {isLoaded ? (
                      <span className="text-xs font-medium text-teal-700 dark:text-teal-400">
                        Auto-Loaded · Active
                      </span>
                    ) : alreadyDownloaded ? (
                      <button
                        disabled={actionBusy !== null || !fits}
                        onClick={() => handleLoadModel(item.fileName)}
                        className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-40 dark:bg-teal-600 dark:hover:bg-teal-500"
                      >
                        Load Model
                      </button>
                    ) : item.fileName === "Qwen3-1.7B-Q4_K_M.gguf" ||
                      item.fileName === "SmolVLM2-500M-Video-Instruct-Q8_0.gguf" ? (
                      <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                        Auto-provisioning on boot...
                      </span>
                    ) : (
                      <button
                        disabled={Boolean(dl?.active) || actionBusy !== null || !fits}
                        onClick={() => handleDownloadUrl(item.downloadUrl, item.fileName)}
                        className="inline-flex items-center gap-1.5 rounded-md bg-teal-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-700 disabled:opacity-40"
                      >
                        <Download className="h-3.5 w-3.5" />
                        {fits ? "Download & Load" : "Exceeds RAM"}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Search Hugging Face OR Paste HF/GitHub/GitLab URL */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-[#10161D]">
          <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
            Search Hugging Face or Download from GitHub / GitLab
          </h2>
          <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
            Search any public GGUF repository on Hugging Face, or paste a direct `.gguf` link from
            Hugging Face, GitHub, or GitLab.
          </p>

          {/* Direct URL Form */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (directUrl.trim()) handleDownloadUrl(directUrl.trim());
            }}
            className="mt-4 flex flex-col gap-2 sm:flex-row"
          >
            <div className="relative flex-1">
              <Link2 className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                value={directUrl}
                onChange={(e) => setDirectUrl(e.target.value)}
                placeholder="https://huggingface.co/.../resolve/main/model.gguf (or github.com / gitlab.com URL)"
                className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 pr-3 pl-9 font-mono text-xs text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
              />
            </div>
            <button
              type="submit"
              disabled={Boolean(dl?.active) || !directUrl.trim()}
              className="h-9 shrink-0 rounded-lg bg-slate-900 px-4 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-40 dark:bg-teal-600 dark:hover:bg-teal-500"
            >
              Download GGUF
            </button>
          </form>

          {/* Hugging Face Search */}
          <form onSubmit={handleHfSearch} className="mt-4 flex flex-col gap-2 sm:flex-row">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                value={hfQuery}
                onChange={(e) => setHfQuery(e.target.value)}
                placeholder="Search Hugging Face GGUF models (e.g. qwen3, qwen2.5-coder, smolvlm2, llama-3.2)..."
                className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 pr-3 pl-9 text-xs text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
              />
            </div>
            <button
              type="submit"
              disabled={hfSearching}
              className="h-9 shrink-0 rounded-lg border border-slate-200 px-4 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {hfSearching ? "Searching..." : "Search Hugging Face"}
            </button>
          </form>

          {hfRepos.length > 0 && (
            <div className="mt-4 grid gap-3 lg:grid-cols-2">
              <div className="max-h-72 overflow-y-auto divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                {hfRepos.map((repo) => (
                  <button
                    key={repo.id}
                    onClick={() => handleInspectRepo(repo.id)}
                    className={`flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs ${
                      selectedRepo === repo.id
                        ? "bg-teal-50 text-teal-900 dark:bg-teal-950/40 dark:text-teal-200"
                        : "hover:bg-slate-50 dark:hover:bg-slate-900"
                    }`}
                  >
                    <span className="truncate font-mono font-medium">{repo.id}</span>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-500">
                      {formatNumber(repo.downloads)} dl
                    </span>
                  </button>
                ))}
              </div>

              <div className="max-h-72 overflow-y-auto rounded-lg border border-slate-200 p-3 dark:border-slate-800">
                {!selectedRepo ? (
                  <p className="text-xs text-slate-500">
                    Select a repository on the left to list its `.gguf` files and sizes.
                  </p>
                ) : loadingRepoFiles ? (
                  <p className="text-xs text-slate-500">Loading GGUF files from {selectedRepo}...</p>
                ) : repoFiles.length === 0 ? (
                  <p className="text-xs text-slate-500">No `.gguf` files found in {selectedRepo}.</p>
                ) : (
                  <div className="divide-y divide-slate-200 dark:divide-slate-800">
                    {repoFiles.map((f) => (
                      <div key={f.fileName} className="flex items-center justify-between gap-2 py-2 text-xs">
                        <div className="min-w-0">
                          <div className="truncate font-mono text-slate-900 dark:text-slate-100">
                            {f.fileName}
                          </div>
                          <div className="font-mono text-[11px] tabular-nums text-slate-500">
                            {f.sizeBytes > 0 ? formatBytes(f.sizeBytes) : "Unknown size"} ·{" "}
                            {f.fitsInServerRam ? "Fits server RAM" : "Desktop GPU/RAM only"}
                          </div>
                        </div>
                        <button
                          disabled={Boolean(dl?.active) || !f.fitsInServerRam}
                          onClick={() => handleDownloadUrl(f.downloadUrl, f.fileName)}
                          className="shrink-0 rounded-md bg-teal-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-teal-700 disabled:opacity-40"
                        >
                          Get
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>

        {/* External Desktop Server (Optional for 40 GB models on user's own hardware) */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-[#10161D]">
          <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
            External Desktop Server (For 40 GB+ Models on Your Own Hardware)
          </h2>
          <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
            Want to run a 40 GB model using your own workstation GPU/RAM? Start `llama-server` or
            Ollama locally and connect via an HTTPS tunnel or local browser URL.
          </p>

          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                OpenAI-compatible Base URL
              </label>
              <input
                value={settings.localLlm.endpoint}
                onChange={(e) =>
                  onUpdateSettings({
                    localLlm: { ...settings.localLlm, endpoint: e.target.value },
                  })
                }
                placeholder="http://localhost:8080/v1"
                className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Model Name
              </label>
              <input
                value={settings.localLlm.modelName}
                onChange={(e) =>
                  onUpdateSettings({
                    localLlm: { ...settings.localLlm, modelName: e.target.value },
                  })
                }
                placeholder="qwen2.5-coder-32b"
                className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
              />
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              onClick={handleTestEndpoint}
              disabled={testing}
              className="rounded-lg border border-slate-200 px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {testing ? "Testing..." : "Test External Connection"}
            </button>
            {testResult && (
              <span
                className={`text-xs ${
                  testResult.ok
                    ? "text-teal-700 dark:text-teal-400"
                    : "text-amber-700 dark:text-amber-400"
                }`}
              >
                {testResult.message}
              </span>
            )}
          </div>

          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            {[
              { key: "llama", label: "llama.cpp desktop command", cmd: llamaCmd },
              { key: "ollama", label: "Ollama with CORS", cmd: ollamaCmd },
            ].map((item) => (
              <div
                key={item.key}
                className="rounded-lg bg-slate-900 p-3 font-mono text-[11px] text-slate-200"
              >
                <div className="mb-1.5 flex items-center justify-between text-slate-400">
                  <span>{item.label}</span>
                  <button
                    onClick={() => handleCopyCmd(item.key, item.cmd)}
                    className="inline-flex items-center gap-1 hover:text-white"
                  >
                    {copiedCmd === item.key ? (
                      <Check className="h-3 w-3" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    {copiedCmd === item.key ? "Copied" : "Copy"}
                  </button>
                </div>
                <div className="overflow-x-auto whitespace-nowrap">{item.cmd}</div>
              </div>
            ))}
          </div>
        </section>

        {/* Browser Binary GGUF Header Inspector */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-[#10161D]">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <FileCode2 className="mt-0.5 h-5 w-5 text-slate-600 dark:text-slate-400" />
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                  GGUF File Header Inspector
                </h2>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                  Select any local <code className="font-mono">.gguf</code> file to inspect its
                  binary header instantaneously. Reads only the first 256 KB—safe for 40 GB+ models.
                </p>
              </div>
            </div>
            <input
              ref={ggufInputRef}
              type="file"
              accept=".gguf"
              onChange={(e) => handleGgufSelected(e.target.files?.[0])}
              className="hidden"
            />
            <button
              onClick={() => ggufInputRef.current?.click()}
              disabled={inspecting}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Upload className="h-3.5 w-3.5" />
              {inspecting ? "Inspecting..." : "Inspect .gguf File"}
            </button>
          </div>

          {ggufInfo && (
            <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 font-mono text-xs dark:border-slate-800 dark:bg-[#0B0F14]">
              {!ggufInfo.valid ? (
                <p className="text-red-700 dark:text-red-400">{ggufInfo.error}</p>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2">
                  <div>
                    <span className="text-slate-500">File: </span>
                    <span className="text-slate-900 dark:text-slate-100">{ggufInfo.fileName}</span>
                  </div>
                  <div>
                    <span className="text-slate-500">Size: </span>
                    <span className="tabular-nums text-slate-900 dark:text-slate-100">
                      {formatBytes(ggufInfo.fileSizeBytes)}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">GGUF Version: </span>
                    <span className="tabular-nums text-slate-900 dark:text-slate-100">
                      v{ggufInfo.version}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">Tensors / KV: </span>
                    <span className="tabular-nums text-slate-900 dark:text-slate-100">
                      {ggufInfo.tensorCount} / {ggufInfo.kvCount}
                    </span>
                  </div>
                  {ggufInfo.architecture && (
                    <div>
                      <span className="text-slate-500">Architecture: </span>
                      <span className="text-slate-900 dark:text-slate-100">
                        {ggufInfo.architecture}
                      </span>
                    </div>
                  )}
                  {ggufInfo.quantizationHint && (
                    <div>
                      <span className="text-slate-500">Quantization: </span>
                      <span className="text-slate-900 dark:text-slate-100">
                        {ggufInfo.quantizationHint}
                      </span>
                    </div>
                  )}
                  {ggufInfo.modelName && (
                    <div className="sm:col-span-2">
                      <span className="text-slate-500">Model Name: </span>
                      <span className="text-slate-900 dark:text-slate-100">
                        {ggufInfo.modelName}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        {/* TTS Voice Settings */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-[#10161D]">
          <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
            Voice Mode &amp; TTS
          </h2>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Speech Engine
              </label>
              <select
                value={settings.ttsEngine}
                onChange={(e) => onUpdateSettings({ ttsEngine: e.target.value as TtsEngine })}
                className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
              >
                <option value="browser">Browser SpeechSynthesis (No API key)</option>
                <option value="gemini">Server AI TTS (Requires Cloud key)</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                Voice Persona
              </label>
              <select
                value={settings.ttsVoice}
                onChange={(e) => onUpdateSettings({ ttsVoice: e.target.value as TtsVoice })}
                className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
              >
                {VOICES.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </section>

        {/* Real Browser Storage & Auto-Clean */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-[#10161D]">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <HardDrive className="mt-0.5 h-5 w-5 text-slate-600 dark:text-slate-400" />
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                  Storage &amp; Auto-Clean
                </h2>
                <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                  Total local workspace storage:{" "}
                  <span className="font-mono font-medium tabular-nums text-slate-900 dark:text-slate-200">
                    {formatBytes(storage.totalBytes)}
                  </span>
                </p>
              </div>
            </div>
            <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
              <input
                type="checkbox"
                checked={settings.autoCleanImagesOnLimit}
                onChange={(e) =>
                  onUpdateSettings({ autoCleanImagesOnLimit: e.target.checked })
                }
                className="accent-teal-600"
              />
              Auto-clean oldest images when cache fills
            </label>
          </div>

          <div className="mt-4 divide-y divide-slate-200 border-y border-slate-200 text-xs dark:divide-slate-800 dark:border-slate-800">
            {storage.items.map((item) => (
              <div key={item.key} className="flex items-center justify-between py-2.5">
                <span className="text-slate-700 dark:text-slate-300">{item.label}</span>
                <span className="font-mono tabular-nums text-slate-500">
                  {formatBytes(item.bytes)}
                </span>
              </div>
            ))}
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <button
              onClick={onCleanImages}
              className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Clean Image Cache
            </button>
            <button
              onClick={onPruneDrafts}
              className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Keep Latest 10 Email Drafts
            </button>
            <button
              onClick={() =>
                downloadTextFile("igora-ai-backup.json", onExportBackup(), "application/json")
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5" />
              Export Backup JSON
            </button>
            <input
              ref={backupInputRef}
              type="file"
              accept=".json"
              onChange={(e) => handleImportFile(e.target.files?.[0])}
              className="hidden"
            />
            <button
              onClick={() => backupInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Upload className="h-3.5 w-3.5" />
              Import Backup
            </button>
            <button
              onClick={onResetWorkspace}
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:text-red-400 dark:hover:bg-red-950/30"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clear Local Data
            </button>
          </div>
          {backupMsg && (
            <p className="mt-2 text-xs text-teal-700 dark:text-teal-400">{backupMsg}</p>
          )}
        </section>

        {/* Live Workspace Connectors */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-[#10161D]">
          <div className="flex items-start gap-3">
            <Database className="mt-0.5 h-5 w-5 text-slate-600 dark:text-slate-400" />
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                Workspace Connectors
              </h2>
              <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                Connect your Google account directly to feed Drive files, Google Docs, Sheets, and
                Gmail into Local GGUF Chat, or export backups offline.
              </p>
            </div>
          </div>

          <div className="mt-4 divide-y divide-slate-200 border-t border-slate-200 text-xs dark:divide-slate-800 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">
                  Google Workspace (Drive, Docs, Sheets, Gmail)
                </div>
                <div className="text-slate-500">
                  {googleConnected
                    ? "Connected with live Google OAuth. Browse files or send context straight to Local GGUF Chat."
                    : "Sign in with Google to read, create, and update Drive, Docs, Sheets, and Gmail with confirmation."}
                </div>
              </div>
              {onOpenGoogleWorkspace && (
                <button
                  onClick={onOpenGoogleWorkspace}
                  className="rounded-md bg-teal-600 px-3 py-1.5 font-medium text-white hover:bg-teal-700"
                >
                  {googleConnected ? "Open Workspace" : "Connect Google"}
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 py-3">
              <div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">
                  Offline CSV &amp; JSON Export
                </div>
                <div className="text-slate-500">
                  Download email drafts as CSV or full workspace backups as JSON at any time.
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  onClick={onExportEmailsCsv}
                  className="rounded-md border border-slate-200 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Export CSV
                </button>
                <button
                  onClick={() =>
                    downloadTextFile("igora-ai-backup.json", onExportBackup(), "application/json")
                  }
                  className="rounded-md border border-slate-200 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Export JSON
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
