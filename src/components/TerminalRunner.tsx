import React, { useEffect, useState } from "react";
import { Play, RefreshCw, Terminal as TerminalIcon, Trash2 } from "lucide-react";
import { apiUrl, isPagesWithoutBackend, STATIC_PAGES_405_HELP } from "../lib/apiBase";

interface RuntimeInfo {
  name: string;
  installed: boolean;
  version?: string;
}

interface TerminalEntry {
  id: string;
  command: string;
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  durationMs: number;
}

interface TerminalRunnerProps {
  compact?: boolean;
  subDir?: string;
  googleAccessToken?: string | null;
  googleUserEmail?: string | null;
  onCommandCompleted?: () => void;
}

export function TerminalRunner({
  compact = false,
  subDir,
  googleAccessToken,
  googleUserEmail,
  onCommandCompleted,
}: TerminalRunnerProps) {
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([]);
  const [command, setCommand] = useState("");
  const [running, setRunning] = useState(false);
  const [history, setHistory] = useState<TerminalEntry[]>([]);

  const loadRuntimes = async () => {
    try {
      const res = await fetch(apiUrl("/api/tools/runtimes"));
      const data = await res.json();
      if (Array.isArray(data.runtimes)) setRuntimes(data.runtimes);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadRuntimes();
  }, []);

  const runCommand = async (cmdToRun?: string) => {
    const clean = (cmdToRun ?? command).trim();
    if (!clean || running) return;
    setRunning(true);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (googleAccessToken) {
        headers.Authorization = `Bearer ${googleAccessToken}`;
      }
      if (googleUserEmail) {
        headers["x-google-user-email"] = googleUserEmail;
      }

      if (isPagesWithoutBackend()) {
        const lower = clean.toLowerCase();
        if (lower === "gcloud auth list" || lower === "gws whoami") {
          setHistory((prev) => [
            ...prev,
            {
              id: `${Date.now()}`,
              command: clean,
              ok: true,
              exitCode: 0,
              stdout: googleAccessToken
                ? `ACTIVE ACCOUNT: ${googleUserEmail || "Signed in via Google"}\nMODE: Browser Google Workspace Session (connect an IGORA backend URL for full shell commands)`
                : "No active Google session. Click 'Continue with Google' in the header to sign in.",
              stderr: "",
              durationMs: 1,
            },
          ]);
          if (!cmdToRun) setCommand("");
          return;
        }
        throw new Error(STATIC_PAGES_405_HELP);
      }

      const res = await fetch(apiUrl("/api/tools/run"), {
        method: "POST",
        headers,
        body: JSON.stringify({ command: clean, subDir }),
      });
      if (res.status === 405) {
        throw new Error(STATIC_PAGES_405_HELP);
      }
      const data = await res.json().catch(() => ({
        ok: false,
        error: `Server returned HTTP ${res.status}.`,
      }));
      setHistory((prev) => [
        ...prev,
        {
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          command: clean,
          ok: Boolean(data.ok),
          exitCode: data.exitCode ?? null,
          stdout: String(data.stdout || ""),
          stderr: String(data.stderr || ""),
          error: data.error ? String(data.error) : undefined,
          durationMs: Number(data.durationMs || 0),
        },
      ]);
      onCommandCompleted?.();
      if (!cmdToRun) setCommand("");
    } catch (err) {
      setHistory((prev) => [
        ...prev,
        {
          id: `${Date.now()}`,
          command: clean,
          ok: false,
          exitCode: null,
          stdout: "",
          stderr: "",
          error: err instanceof Error ? err.message : "Could not run command.",
          durationMs: 0,
        },
      ]);
    } finally {
      setRunning(false);
    }
  };

  const presets = googleAccessToken
    ? [
        "gcloud auth list",
        "gws drive ls",
        "gws gmail ls",
        "node -v",
        'python3 -c "print(sum(range(1, 101)))"',
        "ls -la",
      ]
    : [
        "gcloud info",
        "node -v",
        "python3 --version",
        'python3 -c "print(sum(range(1, 101)))"',
        "ls -la",
      ];

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-[#0B111A] text-slate-100">
      {/* Runtime availability strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-3.5 py-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 font-semibold text-slate-300">
            <TerminalIcon className="h-3.5 w-3.5 text-teal-400" />
            Sandbox (.igora-sandbox)
          </span>
          <span className="text-slate-600">|</span>
          {runtimes.map((r) => (
            <span
              key={r.name}
              title={r.version || (r.installed ? "Installed" : "Not installed on container")}
              className={`rounded px-1.5 py-0.5 font-mono ${
                r.installed
                  ? "bg-teal-950/80 text-teal-300 border border-teal-800/60"
                  : "bg-slate-900 text-slate-500 border border-slate-800"
              }`}
            >
              {r.name}
            </span>
          ))}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => void loadRuntimes()}
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
            title="Refresh runtimes"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
          {history.length > 0 && (
            <button
              onClick={() => setHistory([])}
              className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
              title="Clear output"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Quick preset commands */}
      {!compact && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-800/80 px-3.5 py-2 text-[11px]">
          <span className="text-slate-500">Quick run:</span>
          {presets.map((preset) => (
            <button
              key={preset}
              disabled={running}
              onClick={() => void runCommand(preset)}
              className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-slate-300 hover:border-teal-600 hover:text-white disabled:opacity-40"
            >
              {preset}
            </button>
          ))}
        </div>
      )}

      {/* Output scrollback */}
      <div className="flex-1 overflow-y-auto p-3.5 font-mono text-xs space-y-3">
        {history.length === 0 ? (
          <div className="text-slate-500">
            Run allowlisted developer &amp; Google Workspace shell commands safely inside{" "}
            <span className="text-slate-300">.igora-sandbox/</span> (supports{" "}
            <span className="text-teal-400">node</span>, <span className="text-teal-400">npm</span>,{" "}
            <span className="text-teal-400">npx</span>, <span className="text-teal-400">python3</span>,{" "}
            <span className="text-teal-400">git</span>, <span className="text-teal-400">ffmpeg</span>,{" "}
            <span className="text-teal-400">gcloud</span>, and{" "}
            <span className="text-teal-400">gws</span>). Try{" "}
            <span className="text-slate-300">gws help</span> or{" "}
            <span className="text-slate-300">gcloud auth list</span>.
          </div>
        ) : (
          history.map((entry) => (
            <div key={entry.id} className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-teal-400">$ {entry.command}</span>
                <span className={entry.ok ? "text-emerald-400" : "text-amber-400"}>
                  {entry.ok ? `exit 0` : `exit ${entry.exitCode ?? "err"}`} · {entry.durationMs}ms
                </span>
              </div>
              {entry.error && (
                <pre className="mt-1.5 whitespace-pre-wrap text-amber-300">{entry.error}</pre>
              )}
              {entry.stdout && (
                <pre className="mt-1.5 whitespace-pre-wrap text-slate-200">{entry.stdout}</pre>
              )}
              {entry.stderr && (
                <pre className="mt-1.5 whitespace-pre-wrap text-red-300">{entry.stderr}</pre>
              )}
            </div>
          ))
        )}
      </div>

      {/* Command input */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void runCommand();
        }}
        className="flex items-center gap-2 border-t border-slate-800 bg-slate-950 px-3 py-2.5"
      >
        <span className="font-mono text-xs text-teal-400">$</span>
        <input
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder='gcloud auth list | gws drive ls | python3 -c "print(42)" | node -v'
          className="flex-1 bg-transparent font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none"
        />
        <button
          type="submit"
          disabled={running || !command.trim()}
          className="inline-flex h-7 items-center gap-1 rounded-md bg-teal-600 px-2.5 text-xs font-medium text-white hover:bg-teal-500 disabled:opacity-40"
        >
          <Play className="h-3 w-3" />
          {running ? "Running" : "Run"}
        </button>
      </form>
    </div>
  );
}
