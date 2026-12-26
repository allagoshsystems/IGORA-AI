import fsp from "fs/promises";
import path from "path";
import { ensureSandboxDir, listSandboxFiles } from "./commandRunner.ts";

export interface LibraryEntry {
  id: string;
  title: string;
  category: "Library" | "Data" | "Fact" | "Snippet";
  content: string;
  createdAt: number;
  updatedAt: number;
}

const LIBRARY_FILE_NAME = ".igora-library.json";

async function getLibraryPath(): Promise<string> {
  const root = await ensureSandboxDir();
  return path.join(root, LIBRARY_FILE_NAME);
}

export async function listLibraryEntries(): Promise<LibraryEntry[]> {
  try {
    const filePath = await getLibraryPath();
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is LibraryEntry =>
          Boolean(item) &&
          typeof item.id === "string" &&
          typeof item.content === "string",
      )
      .slice(0, 120);
  } catch {
    return [];
  }
}

async function saveLibraryEntries(entries: LibraryEntry[]): Promise<void> {
  const filePath = await getLibraryPath();
  const tmpPath = `${filePath}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(entries.slice(0, 120), null, 2), "utf8");
  await fsp.rename(tmpPath, filePath);
}

export async function upsertLibraryEntry(params: {
  title?: string;
  category?: "Library" | "Data" | "Fact" | "Snippet";
  content: string;
}): Promise<LibraryEntry> {
  const cleanContent = params.content.trim().slice(0, 12_000);
  if (!cleanContent) {
    throw new Error("Library entry content cannot be empty.");
  }
  const cleanTitle = (params.title || cleanContent.slice(0, 48)).trim().slice(0, 100);
  const category = params.category || "Data";

  const entries = await listLibraryEntries();
  const duplicate = entries.find(
    (e) => e.content.toLowerCase() === cleanContent.toLowerCase(),
  );
  if (duplicate) {
    duplicate.updatedAt = Date.now();
    await saveLibraryEntries(entries);
    return duplicate;
  }

  const now = Date.now();
  const created: LibraryEntry = {
    id: `lib_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    title: cleanTitle,
    category,
    content: cleanContent,
    createdAt: now,
    updatedAt: now,
  };
  await saveLibraryEntries([created, ...entries]);
  return created;
}

export async function deleteLibraryEntry(id: string): Promise<boolean> {
  const entries = await listLibraryEntries();
  const next = entries.filter((e) => e.id !== id);
  if (next.length === entries.length) return false;
  await saveLibraryEntries(next);
  return true;
}

export async function buildPersistentLibraryPromptBlock(): Promise<string> {
  const [entries, sandboxFiles] = await Promise.all([
    listLibraryEntries(),
    listSandboxFiles().catch(() => []),
  ]);

  const sections: string[] = [];

  if (entries.length > 0) {
    const lines = entries
      .slice(0, 30)
      .map((e) => `- [${e.category}] ${e.title}: ${e.content.slice(0, 800)}`);
    sections.push(`Saved Persistent Library & User Data (ALWAYS remember and reference these):\n${lines.join("\n")}`);
  }

  if (sandboxFiles.length > 0) {
    const fileList = sandboxFiles
      .slice(0, 25)
      .map((f) => `${f.name}${f.isDir ? "/" : ` (${f.size} B)`}`)
      .join(", ");
    sections.push(`Files currently saved in .igora-sandbox/ workspace: ${fileList}`);
  }

  return sections.join("\n\n");
}
