import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { executeGoogleShellCommand } from "./googleShell.ts";

const SANDBOX_ROOT = path.resolve(process.cwd(), ".igora-sandbox");
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

export interface RuntimeAvailability {
  name: string;
  installed: boolean;
  path?: string;
  version?: string;
}

export interface CommandExecutionResult {
  ok: boolean;
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  cwd: string;
  truncated: boolean;
  error?: string;
}

// Strict allowlist of developer executables (no raw shell / no arbitrary system binaries)
const ALLOWED_BINARIES: Record<string, string> = {
  python: "python3",
  python3: "python3",
  py: "python3",
  pip: "pip3",
  pip3: "pip3",
  node: "node",
  npm: "npm",
  npx: "npx",
  php: "php",
  gradle: "gradle",
  git: "git",
  ls: "ls",
  pwd: "pwd",
  mkdir: "mkdir",
  touch: "touch",
  cat: "cat",
  head: "head",
  tail: "tail",
  wc: "wc",
  grep: "grep",
  find: "find",
  echo: "echo",
  ffmpeg: "ffmpeg",
  gcloud: "gcloud",
  gws: "gws",
};

const BLOCKED_SHELL_TOKENS = /[;&|`$<>\\]/;

function tokenizeCommand(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Enter a command to execute.");
  if (trimmed.length > 1000) throw new Error("Command exceeds the 1,000-character limit.");
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error("Multi-line commands are not allowed. Run one command at a time.");
  }

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (BLOCKED_SHELL_TOKENS.test(ch)) {
      throw new Error(
        `Shell operator "${ch}" is blocked for security. Run a single direct command (e.g. node -v, python3 -c "...", npm init -y).`,
      );
    }

    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }

  if (quote) {
    throw new Error("Unclosed quote in command.");
  }
  if (current) tokens.push(current);
  return tokens;
}

function validateArguments(binary: string, args: string[]): void {
  const pathRestrictedBins = new Set(["cat", "ls", "mkdir", "touch", "head", "tail", "wc", "grep", "find"]);
  for (const arg of args) {
    if (arg.includes("..")) {
      throw new Error("Parent directory traversal ('..') is blocked inside the sandbox.");
    }
    if (pathRestrictedBins.has(binary) && (arg.startsWith("/") || arg.startsWith("~"))) {
      throw new Error("File arguments must stay relative to the .igora-sandbox workspace.");
    }
  }
}

function buildSanitizedEnv(): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: SANDBOX_ROOT,
    LANG: "C.UTF-8",
    TERM: "dumb",
    NODE_ENV: "development",
    NPM_CONFIG_CACHE: path.join(SANDBOX_ROOT, ".npm-cache"),
    PIP_CACHE_DIR: path.join(SANDBOX_ROOT, ".pip-cache"),
  };
  return safe;
}

export async function ensureSandboxDir(subDir?: string): Promise<string> {
  await fsp.mkdir(SANDBOX_ROOT, { recursive: true });
  if (!subDir || !subDir.trim()) return SANDBOX_ROOT;
  const cleanSub = subDir.trim().replace(/^\/+/, "");
  const resolved = path.resolve(SANDBOX_ROOT, cleanSub);
  if (resolved !== SANDBOX_ROOT && !resolved.startsWith(SANDBOX_ROOT + path.sep)) {
    throw new Error("Working directory must remain inside .igora-sandbox.");
  }
  await fsp.mkdir(resolved, { recursive: true });
  return resolved;
}

export function detectInstalledRuntimes(): RuntimeAvailability[] {
  const checks: Array<{ name: string; bin: string; vFlag: string }> = [
    { name: "node", bin: "node", vFlag: "-v" },
    { name: "npm", bin: "npm", vFlag: "-v" },
    { name: "npx", bin: "npx", vFlag: "-v" },
    { name: "python3", bin: "python3", vFlag: "--version" },
    { name: "pip3", bin: "pip3", vFlag: "--version" },
    { name: "php", bin: "php", vFlag: "-v" },
    { name: "gradle", bin: "gradle", vFlag: "-v" },
    { name: "git", bin: "git", vFlag: "--version" },
    { name: "ffmpeg", bin: "ffmpeg", vFlag: "-version" },
    { name: "gcloud/gws", bin: "gws", vFlag: "help" },
  ];

  return checks.map((c) => {
    if (c.bin === "gws") {
      return {
        name: "gcloud/gws",
        installed: true,
        path: "built-in Google Workspace Shell",
        version: "Built-in gws & gcloud bridge (Drive/Docs/Sheets/Gmail)",
      };
    }
    const found = spawnSync("which", [c.bin], { encoding: "utf8" });
    if (found.status !== 0 || !found.stdout.trim()) {
      return { name: c.name, installed: false };
    }
    const ver = spawnSync(c.bin, [c.vFlag], { encoding: "utf8", timeout: 2500 });
    const firstLine = (ver.stdout || ver.stderr || "").split("\n")[0]?.trim() || "";
    return {
      name: c.name,
      installed: true,
      path: found.stdout.trim(),
      version: firstLine.slice(0, 80),
    };
  });
}

export async function listSandboxFiles(): Promise<Array<{ name: string; isDir: boolean; size: number }>> {
  await ensureSandboxDir();
  const entries = await fsp.readdir(SANDBOX_ROOT, { withFileTypes: true });
  const list: Array<{ name: string; isDir: boolean; size: number }> = [];
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const full = path.join(SANDBOX_ROOT, e.name);
    const stat = await fsp.stat(full).catch(() => null);
    list.push({
      name: e.name,
      isDir: e.isDirectory(),
      size: stat?.size ?? 0,
    });
  }
  return list.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
}

export async function writeSandboxFile(
  fileName: string,
  content: string,
): Promise<{ name: string; created: boolean; bytes: number }> {
  await ensureSandboxDir();
  const safeBase = path.basename(fileName.trim()).replace(/[^A-Za-z0-9._-]/g, "_");
  if (!safeBase || safeBase.startsWith(".")) {
    throw new Error("Invalid sandbox filename.");
  }
  const dest = path.resolve(SANDBOX_ROOT, safeBase);
  if (!dest.startsWith(SANDBOX_ROOT + path.sep)) {
    throw new Error("Invalid sandbox destination path.");
  }
  const existed = fs.existsSync(dest);
  const safeContent = content.slice(0, 200_000);
  await fsp.writeFile(dest, safeContent, "utf8");
  return { name: safeBase, created: !existed, bytes: Buffer.byteLength(safeContent, "utf8") };
}

export async function readSandboxFile(
  relPath: string,
): Promise<{ path: string; content: string; size: number }> {
  await ensureSandboxDir();
  const cleaned = String(relPath || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .trim();
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\0") || cleaned.startsWith(".")) {
    throw new Error("Invalid sandbox file path.");
  }
  const dest = path.resolve(SANDBOX_ROOT, cleaned);
  if (!dest.startsWith(SANDBOX_ROOT + path.sep)) {
    throw new Error("Path must remain strictly inside .igora-sandbox.");
  }
  const stat = await fsp.stat(dest).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw new Error(`File "${cleaned}" not found in .igora-sandbox.`);
  }
  const realRoot = fs.realpathSync(SANDBOX_ROOT);
  const realFile = fs.realpathSync(dest);
  if (!realFile.startsWith(realRoot + path.sep)) {
    throw new Error("Symlink escape blocked.");
  }
  const content = await fsp.readFile(realFile, "utf8");
  return { path: cleaned, content: content.slice(0, 24_000), size: stat.size };
}

export async function executeSandboxCommand(
  rawCommand: string,
  subDir?: string,
  options?: { googleAccessToken?: string; googleUserEmail?: string },
): Promise<CommandExecutionResult> {
  const startedAt = Date.now();
  const cwd = await ensureSandboxDir(subDir);

  let tokens: string[];
  try {
    tokens = tokenizeCommand(rawCommand);
  } catch (err) {
    return {
      ok: false,
      command: rawCommand,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: Date.now() - startedAt,
      cwd: ".igora-sandbox",
      truncated: false,
      error: (err as Error).message,
    };
  }

  const rawBin = tokens[0].toLowerCase();
  if (rawBin === "gws" || rawBin === "gcloud") {
    return await executeGoogleShellCommand(
      rawCommand,
      tokens,
      options?.googleAccessToken,
      options?.googleUserEmail,
    );
  }

  const mappedBin = ALLOWED_BINARIES[rawBin];
  if (!mappedBin) {
    const allowedList = Object.keys(ALLOWED_BINARIES).join(", ");
    return {
      ok: false,
      command: rawCommand,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: Date.now() - startedAt,
      cwd: ".igora-sandbox",
      truncated: false,
      error: `Command "${tokens[0]}" is not in the sandbox allowlist. Allowed commands: ${allowedList}.`,
    };
  }

  const args = tokens.slice(1);
  try {
    validateArguments(mappedBin, args);
  } catch (err) {
    return {
      ok: false,
      command: rawCommand,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: Date.now() - startedAt,
      cwd: ".igora-sandbox",
      truncated: false,
      error: (err as Error).message,
    };
  }

  // Check if binary exists on container PATH
  const which = spawnSync("which", [mappedBin], { encoding: "utf8" });
  if (which.status !== 0 || !which.stdout.trim() || !fs.existsSync(which.stdout.trim())) {
    const installed = detectInstalledRuntimes()
      .filter((r) => r.installed)
      .map((r) => r.name)
      .join(", ");
    return {
      ok: false,
      command: rawCommand,
      exitCode: 127,
      stdout: "",
      stderr: "",
      durationMs: Date.now() - startedAt,
      cwd: ".igora-sandbox",
      truncated: false,
      error: `"${mappedBin}" is not installed in this server container. Installed runtimes right now: ${installed}.`,
    };
  }

  return await new Promise<CommandExecutionResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let settled = false;

    const child = spawn(mappedBin, args, {
      cwd,
      env: buildSanitizedEnv(),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      settled = true;
      resolve({
        ok: false,
        command: rawCommand,
        exitCode: null,
        stdout,
        stderr: stderr + "\n[Command timed out after 20 seconds]",
        durationMs: Date.now() - startedAt,
        cwd: path.relative(process.cwd(), cwd) || ".igora-sandbox",
        truncated,
        error: "Command timed out after 20 seconds.",
      });
    }, DEFAULT_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length >= MAX_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stdout.length);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length >= MAX_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stderr.length);
    });

    child.once("error", (err) => {
      if (settled) return;
      clearTimeout(timer);
      settled = true;
      resolve({
        ok: false,
        command: rawCommand,
        exitCode: null,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        cwd: path.relative(process.cwd(), cwd) || ".igora-sandbox",
        truncated,
        error: err.message,
      });
    });

    child.once("close", (code) => {
      if (settled) return;
      clearTimeout(timer);
      settled = true;
      resolve({
        ok: code === 0,
        command: rawCommand,
        exitCode: code,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        cwd: path.relative(process.cwd(), cwd) || ".igora-sandbox",
        truncated,
      });
    });
  });
}
