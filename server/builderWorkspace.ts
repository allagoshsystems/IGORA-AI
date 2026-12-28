import fs from "fs";
import fsp from "fs/promises";
import path from "path";

const APPS_ROOT = path.resolve(process.cwd(), ".igora-sandbox", "apps");
const MAX_FILE_BYTES = 300_000;

export interface WorkspaceTreeNode {
  name: string;
  path: string;
  type: "folder" | "file";
  size?: number;
  children?: WorkspaceTreeNode[];
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

const IGNORED_ENTRIES = new Set(["node_modules", ".git", ".npm-cache", ".pip-cache", ".DS_Store"]);

export function sanitizeProjectId(raw: string): string {
  const clean = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 64);
  if (!clean || clean === "." || clean === "..") {
    return "default_app";
  }
  return clean;
}

export function getProjectDir(projectId: string): string {
  const safeId = sanitizeProjectId(projectId);
  const resolved = path.resolve(APPS_ROOT, safeId);
  if (!resolved.startsWith(APPS_ROOT + path.sep)) {
    throw new Error("Invalid project workspace identifier.");
  }
  return resolved;
}

export function resolveSafeProjectPath(projectId: string, relPath: string): {
  projectRoot: string;
  resolved: string;
  normalizedRel: string;
} {
  const projectRoot = getProjectDir(projectId);
  const cleaned = String(relPath || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .trim();

  if (!cleaned || cleaned.includes("\0")) {
    throw new Error("File or folder path is required.");
  }
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "." || s === ".." || s.startsWith(".git"))) {
    throw new Error("Path traversal or restricted path segment is not allowed.");
  }

  const normalizedRel = segments.join("/");
  const resolved = path.resolve(projectRoot, normalizedRel);
  if (!resolved.startsWith(projectRoot + path.sep)) {
    throw new Error("Path must remain strictly inside the project workspace.");
  }
  return { projectRoot, resolved, normalizedRel };
}

const STARTER_INDEX_HTML = `<!doctype html>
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
      Describe any interactive app on the left. IGORA creates folders &amp; files, runs commands, checks the web if logic is needed, and deploys live right here.
    </p>
    <div class="mt-6 flex items-center justify-between border-t border-slate-100 pt-4">
      <span id="count" class="font-mono text-sm font-semibold text-slate-800">Clicks: 0</span>
      <button id="demo-btn" class="px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 transition">
        Test Live Interactivity
      </button>
    </div>
  </main>
  <script src="./src/app.js"></script>
</body>
</html>
`;

const STARTER_CSS = `/* Project styles loaded live by the IGORA Dev Server */
:root {
  --accent: #0d9488;
}

body {
  font-feature-settings: "cv02", "cv03", "cv04", "cv11";
}
`;

const STARTER_JS = `// Project entry script loaded live by the IGORA Dev Server
let clicks = 0;

document.addEventListener("DOMContentLoaded", () => {
  const btn = document.getElementById("demo-btn");
  const counter = document.getElementById("count");
  if (btn && counter) {
    btn.addEventListener("click", () => {
      clicks += 1;
      counter.textContent = "Clicks: " + clicks;
    });
  }
});
`;

const STARTER_README = `# IGORA App Workspace

Multi-file web project managed by IGORA AI App Builder.

- \`index.html\` — Entry HTML page served by the live Dev Server
- \`styles/main.css\` — Custom stylesheets
- \`src/app.js\` — Application logic
`;

export async function ensureProjectWorkspace(
  projectId: string,
  seedHtml?: string,
): Promise<{ projectId: string; projectRoot: string }> {
  const safeId = sanitizeProjectId(projectId);
  const projectRoot = getProjectDir(safeId);
  await fsp.mkdir(projectRoot, { recursive: true });

  const entries = await fsp.readdir(projectRoot);
  if (entries.length === 0) {
    await fsp.mkdir(path.join(projectRoot, "src"), { recursive: true });
    await fsp.mkdir(path.join(projectRoot, "styles"), { recursive: true });

    const useCustomSeed =
      typeof seedHtml === "string" &&
      seedHtml.trim().length > 80 &&
      !seedHtml.includes("IGORA Live Dev Server");

    await Promise.all([
      fsp.writeFile(
        path.join(projectRoot, "index.html"),
        useCustomSeed ? seedHtml.slice(0, MAX_FILE_BYTES) : STARTER_INDEX_HTML,
        "utf8",
      ),
      fsp.writeFile(path.join(projectRoot, "styles", "main.css"), STARTER_CSS, "utf8"),
      fsp.writeFile(path.join(projectRoot, "src", "app.js"), STARTER_JS, "utf8"),
      fsp.writeFile(path.join(projectRoot, "README.md"), STARTER_README, "utf8"),
    ]);
  }
  return { projectId: safeId, projectRoot };
}

async function walkTree(rootDir: string, relDir = "", depth = 0): Promise<WorkspaceTreeNode[]> {
  if (depth > 6) return [];
  const fullDir = relDir ? path.join(rootDir, relDir) : rootDir;
  const entries = await fsp.readdir(fullDir, { withFileTypes: true }).catch(() => []);
  const nodes: WorkspaceTreeNode[] = [];

  for (const entry of entries) {
    if (IGNORED_ENTRIES.has(entry.name) || entry.name.startsWith(".")) continue;
    const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
    const fullPath = path.join(fullDir, entry.name);
    if (entry.isDirectory()) {
      const children = await walkTree(rootDir, relPath, depth + 1);
      nodes.push({
        name: entry.name,
        path: relPath,
        type: "folder",
        children,
      });
    } else if (entry.isFile()) {
      const stat = await fsp.stat(fullPath).catch(() => null);
      nodes.push({
        name: entry.name,
        path: relPath,
        type: "file",
        size: stat?.size ?? 0,
      });
    }
  }

  return nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export async function listProjectTree(projectId: string, seedHtml?: string): Promise<WorkspaceTreeNode[]> {
  const { projectRoot } = await ensureProjectWorkspace(projectId, seedHtml);
  return await walkTree(projectRoot);
}

export async function createProjectFolder(projectId: string, relPath: string): Promise<string> {
  await ensureProjectWorkspace(projectId);
  const { resolved, normalizedRel } = resolveSafeProjectPath(projectId, relPath);
  await fsp.mkdir(resolved, { recursive: true });
  return normalizedRel;
}

export async function writeProjectFile(
  projectId: string,
  relPath: string,
  content: string,
): Promise<{ path: string; bytes: number; created: boolean }> {
  await ensureProjectWorkspace(projectId);
  const { resolved, normalizedRel } = resolveSafeProjectPath(projectId, relPath);
  const existed = fs.existsSync(resolved);
  await fsp.mkdir(path.dirname(resolved), { recursive: true });
  const safeContent = String(content ?? "").slice(0, MAX_FILE_BYTES);
  await fsp.writeFile(resolved, safeContent, "utf8");
  return { path: normalizedRel, bytes: Buffer.byteLength(safeContent, "utf8"), created: !existed };
}

export async function readProjectFile(
  projectId: string,
  relPath: string,
): Promise<{ path: string; content: string; size: number }> {
  await ensureProjectWorkspace(projectId);
  const { resolved, normalizedRel } = resolveSafeProjectPath(projectId, relPath);
  const stat = await fsp.stat(resolved).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw new Error(`File "${normalizedRel}" was not found.`);
  }
  const content = await fsp.readFile(resolved, "utf8");
  return {
    path: normalizedRel,
    content: content.slice(0, MAX_FILE_BYTES),
    size: stat.size,
  };
}

export async function deleteProjectEntry(projectId: string, relPath: string): Promise<string> {
  await ensureProjectWorkspace(projectId);
  const { resolved, normalizedRel } = resolveSafeProjectPath(projectId, relPath);
  await fsp.rm(resolved, { recursive: true, force: true });
  return normalizedRel;
}

export function flattenTreePaths(nodes: WorkspaceTreeNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    out.push(n.type === "folder" ? `${n.path}/` : n.path);
    if (n.children && n.children.length > 0) {
      out.push(...flattenTreePaths(n.children));
    }
  }
  return out;
}

export async function buildProjectContextSummary(projectId: string): Promise<{
  tree: WorkspaceTreeNode[];
  treeText: string;
  keyFilesSnippet: string;
  indexHtml: string;
}> {
  const tree = await listProjectTree(projectId);
  const paths = flattenTreePaths(tree);
  const treeText = paths.length > 0 ? paths.join("\n") : "(empty workspace)";

  const filePaths = paths.filter((p) => !p.endsWith("/"));
  const prioritized = [
    ...filePaths.filter((p) => p === "index.html"),
    ...filePaths.filter((p) => p !== "index.html" && /\.(css|js|ts|tsx|jsx|json|html)$/i.test(p)),
  ].slice(0, 6);

  const snippets: string[] = [];
  let totalBudget = 3200;
  let indexHtml = "";

  for (const fp of prioritized) {
    try {
      const { content } = await readProjectFile(projectId, fp);
      if (fp === "index.html") indexHtml = content;
      if (totalBudget <= 0) continue;
      const chunk = content.slice(0, Math.min(1800, totalBudget));
      snippets.push(`--- FILE: ${fp} ---\n${chunk}`);
      totalBudget -= chunk.length;
    } catch {
      // skip unreadable file
    }
  }

  return {
    tree,
    treeText,
    keyFilesSnippet: snippets.join("\n\n"),
    indexHtml,
  };
}

export function resolvePreviewAsset(
  projectId: string,
  reqSubPath: string,
): { filePath: string; contentType: string } | null {
  const safeId = sanitizeProjectId(projectId);
  const projectRoot = getProjectDir(safeId);
  const cleanRel = String(reqSubPath || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("?")[0]
    .trim();

  const targetRel = cleanRel || "index.html";
  if (targetRel.includes("..") || targetRel.includes("\0")) {
    return null;
  }

  let resolved = path.resolve(projectRoot, targetRel);
  if (resolved !== projectRoot && !resolved.startsWith(projectRoot + path.sep)) {
    return null;
  }

  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    resolved = path.join(resolved, "index.html");
  }

  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return null;
  }

  // Verify realpath stays inside projectRoot (prevents symlink escape)
  const realRoot = fs.realpathSync(projectRoot);
  const realFile = fs.realpathSync(resolved);
  if (!realFile.startsWith(realRoot + path.sep)) {
    return null;
  }

  const ext = path.extname(realFile).toLowerCase();
  const contentType = MIME_BY_EXT[ext] || "application/octet-stream";
  return { filePath: realFile, contentType };
}
