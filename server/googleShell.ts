import fs from "fs";
import path from "path";
import type { CommandExecutionResult } from "./commandRunner.ts";

interface FirebaseAppletConfig {
  projectId?: string;
  authDomain?: string;
}

function readFirebaseConfigSafe(): FirebaseAppletConfig {
  try {
    const configPath = path.resolve(process.cwd(), "firebase-applet-config.json");
    if (!fs.existsSync(configPath)) return {};
    return JSON.parse(fs.readFileSync(configPath, "utf8")) as FirebaseAppletConfig;
  } catch {
    return {};
  }
}

function escapeDriveQuery(q: string): string {
  return q.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function makeResult(
  command: string,
  startedAt: number,
  ok: boolean,
  stdout: string,
  stderr = "",
  error?: string,
): CommandExecutionResult {
  return {
    ok,
    command,
    exitCode: ok ? 0 : 1,
    stdout,
    stderr,
    durationMs: Date.now() - startedAt,
    cwd: "google-workspace-shell",
    truncated: false,
    error,
  };
}

async function googleJson(url: string, token: string): Promise<any> {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401) {
    throw new Error("Google OAuth token expired. Click 'Continue with Google' to sign in again.");
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = `Google API error (HTTP ${res.status})`;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error?.message) msg = parsed.error.message;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return text ? JSON.parse(text) : {};
}

export async function executeGoogleShellCommand(
  rawCommand: string,
  tokens: string[],
  googleAccessToken?: string,
  googleUserEmail?: string,
): Promise<CommandExecutionResult> {
  const startedAt = Date.now();
  const cmd = tokens[0]?.toLowerCase() || "";
  const sub = tokens[1]?.toLowerCase() || "help";
  const action = tokens[2]?.toLowerCase() || "";
  const restArgs = tokens.slice(3);
  const fbConfig = readFirebaseConfigSafe();

  const helpText = [
    "IGORA Google Cloud & Workspace Shell (gws / gcloud)",
    "--------------------------------------------------",
    "Account & Project Commands:",
    "  gcloud auth list                    Show connected Google account & OAuth status",
    "  gcloud config list                  Show configured Cloud / Firebase project",
    "  gcloud info                         Show environment & Workspace shell info",
    "  gws whoami                          Verify active Google Workspace user",
    "",
    "Live Google Workspace Read Commands (requires 'Continue with Google'):",
    "  gws drive ls [search query]         List or search Google Drive files",
    "  gws docs read <docId>               Read plain text from a Google Doc",
    "  gws sheets info <spreadsheetId>     List sheet tabs in a Google Spreadsheet",
    "  gws sheets read <id> [tabName]      Read cells from a Google Sheet tab",
    "  gws gmail ls [query]                List recent Gmail messages",
    "",
    "Note: Mutating writes (creating Drive files, appending Sheets, sending Gmail)",
    "require explicit confirmation in the Google Workspace panel for safety.",
  ].join("\n");

  if (sub === "help" || sub === "--help" || sub === "-h") {
    return makeResult(rawCommand, startedAt, true, helpText);
  }

  // gcloud info / auth / config commands (honest status without requiring system gcloud binary)
  if (cmd === "gcloud") {
    if (sub === "--version" || sub === "version") {
      return makeResult(
        rawCommand,
        startedAt,
        true,
        [
          "IGORA Google Workspace & Cloud Shell Bridge v1.0",
          "Note: Full Google Cloud SDK (`gcloud` binary) is not preinstalled in this container;",
          "built-in `gcloud auth/config/info` and live `gws` Workspace API commands are active.",
        ].join("\n"),
      );
    }
    if (sub === "auth" && (action === "list" || !action)) {
      if (googleAccessToken) {
        return makeResult(
          rawCommand,
          startedAt,
          true,
          [
            "Credentialed Accounts (Active Browser OAuth Session)",
            "ACTIVE  ACCOUNT",
            `*       ${googleUserEmail || "(signed-in Google account)"}`,
            "",
            "Active Workspace Scopes: Drive (read/file), Docs (read), Sheets (read/write), Gmail (read/compose)",
          ].join("\n"),
        );
      }
      return makeResult(
        rawCommand,
        startedAt,
        true,
        "No active Google session. Click 'Continue with Google' in the header or Google Workspace tab to authenticate.",
      );
    }
    if (sub === "config" || sub === "info" || sub === "projects") {
      return makeResult(
        rawCommand,
        startedAt,
        true,
        [
          "[core]",
          `account = ${googleAccessToken ? googleUserEmail || "authenticated" : "(not signed in)"}`,
          `project = ${fbConfig.projectId || "(not configured)"}`,
          `auth_domain = ${fbConfig.authDomain || "(not configured)"}`,
          `oauth_session = ${googleAccessToken ? "ACTIVE (in-memory Bearer token)" : "SIGNED_OUT"}`,
          "",
          "Tip: Run `gws drive ls`, `gws gmail ls`, `gws docs read <id>`, or `gws sheets info <id>`.",
        ].join("\n"),
      );
    }
    return makeResult(
      rawCommand,
      startedAt,
      false,
      "",
      "",
      `gcloud subcommand "${sub}" is not installed in this container. Supported built-in commands: gcloud auth list, gcloud config list, gcloud info, gcloud projects list, and live \`gws\` Workspace commands (run \`gws help\`).`,
    );
  }

  // gws (Google Workspace Shell) commands
  if (sub === "whoami") {
    if (!googleAccessToken) {
      return makeResult(
        rawCommand,
        startedAt,
        false,
        "",
        "",
        "Not signed in with Google. Click 'Continue with Google' first.",
      );
    }
    return makeResult(
      rawCommand,
      startedAt,
      true,
      `Signed in as: ${googleUserEmail || "Google Workspace User"}\nProject: ${fbConfig.projectId || "default"}\nStatus: Ready for live Drive, Docs, Sheets, and Gmail commands.`,
    );
  }

  if (!googleAccessToken) {
    return makeResult(
      rawCommand,
      startedAt,
      false,
      "",
      "",
      "Google Workspace is not connected yet. Click 'Continue with Google' to authorize Drive, Docs, Sheets, and Gmail.",
    );
  }

  try {
    if (sub === "drive") {
      if (action === "ls" || action === "list" || action === "search" || !action) {
        const searchTerm = restArgs.join(" ").trim();
        const q = searchTerm
          ? `trashed = false and name contains '${escapeDriveQuery(searchTerm)}'`
          : "trashed = false";
        const params = new URLSearchParams({
          pageSize: "15",
          q,
          orderBy: "modifiedTime desc",
          fields: "files(id,name,mimeType,modifiedTime)",
        });
        const data = await googleJson(
          `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
          googleAccessToken,
        );
        const files = Array.isArray(data.files) ? data.files : [];
        if (files.length === 0) {
          return makeResult(rawCommand, startedAt, true, "No Drive files matched your query.");
        }
        const lines = files.map(
          (f: any) =>
            `${String(f.id).padEnd(36)}  ${String(f.mimeType).replace("application/vnd.google-apps.", "g-").padEnd(18)}  ${f.name}`,
        );
        return makeResult(
          rawCommand,
          startedAt,
          true,
          `ID                                    TYPE                NAME\n${lines.join("\n")}`,
        );
      }
      return makeResult(
        rawCommand,
        startedAt,
        false,
        "",
        "",
        `Unsupported drive action "${action}". Use \`gws drive ls [query]\`. Mutating Drive writes require explicit confirmation in the Google Workspace panel.`,
      );
    }

    if (sub === "docs") {
      if (action === "read" && restArgs[0]) {
        const docId = restArgs[0].trim();
        const doc = await googleJson(
          `https://docs.googleapis.com/v1/documents/${encodeURIComponent(docId)}`,
          googleAccessToken,
        );
        const parts: string[] = [];
        for (const item of doc?.body?.content ?? []) {
          for (const el of item?.paragraph?.elements ?? []) {
            if (el?.textRun?.content) parts.push(el.textRun.content);
          }
        }
        const body = parts.join("").trim().slice(0, 12_000);
        return makeResult(
          rawCommand,
          startedAt,
          true,
          `Title: ${doc.title || docId}\n---\n${body || "(empty document)"}`,
        );
      }
      return makeResult(rawCommand, startedAt, false, "", "", "Usage: gws docs read <docId>");
    }

    if (sub === "sheets") {
      const sheetId = restArgs[0]?.trim();
      if (!sheetId) {
        return makeResult(
          rawCommand,
          startedAt,
          false,
          "",
          "",
          "Usage: gws sheets info <spreadsheetId>  OR  gws sheets read <spreadsheetId> [tabName]",
        );
      }
      if (action === "info") {
        const meta = await googleJson(
          `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=properties.title,sheets.properties`,
          googleAccessToken,
        );
        const tabs = (meta.sheets ?? [])
          .map((s: any) => s?.properties?.title)
          .filter(Boolean);
        return makeResult(
          rawCommand,
          startedAt,
          true,
          `Spreadsheet: ${meta?.properties?.title || sheetId}\nTabs: ${tabs.join(", ") || "(none)"}`,
        );
      }
      if (action === "read") {
        let tabName = restArgs.slice(1).join(" ").trim();
        if (!tabName) {
          const meta = await googleJson(
            `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=sheets.properties.title`,
            googleAccessToken,
          );
          tabName = meta?.sheets?.[0]?.properties?.title || "";
          if (!tabName) {
            return makeResult(rawCommand, startedAt, false, "", "", "No tabs found in spreadsheet.");
          }
        }
        const range = `'${tabName.replace(/'/g, "''")}'!A1:M30`;
        const data = await googleJson(
          `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}`,
          googleAccessToken,
        );
        const rows: string[][] = Array.isArray(data.values) ? data.values : [];
        if (rows.length === 0) {
          return makeResult(rawCommand, startedAt, true, `Tab "${tabName}" is empty.`);
        }
        const formatted = rows.map((r) => r.join(" | ")).join("\n");
        return makeResult(rawCommand, startedAt, true, `Tab: ${tabName}\n---\n${formatted}`);
      }
      return makeResult(
        rawCommand,
        startedAt,
        false,
        "",
        "",
        `Unsupported sheets action "${action}". Use \`gws sheets info <id>\` or \`gws sheets read <id> [tab]\`.`,
      );
    }

    if (sub === "gmail") {
      if (action === "ls" || action === "list" || action === "search" || !action) {
        const q = restArgs.join(" ").trim();
        const params = new URLSearchParams({ maxResults: "10" });
        if (q) params.set("q", q);
        const list = await googleJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages?${params.toString()}`,
          googleAccessToken,
        );
        const msgs = Array.isArray(list.messages) ? list.messages.slice(0, 8) : [];
        if (msgs.length === 0) {
          return makeResult(rawCommand, startedAt, true, "No Gmail messages matched.");
        }
        const summaries = await Promise.all(
          msgs.map(async (m: any) => {
            const detail = await googleJson(
              `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
              googleAccessToken,
            );
            const headers: Array<{ name: string; value: string }> =
              detail?.payload?.headers ?? [];
            const getH = (n: string) =>
              headers.find((h) => h.name.toLowerCase() === n.toLowerCase())?.value || "";
            return `[${m.id}] ${getH("Subject") || "(No subject)"}\n  From: ${getH("From")} | ${getH("Date")}\n  ${String(detail.snippet || "").slice(0, 140)}`;
          }),
        );
        return makeResult(rawCommand, startedAt, true, summaries.join("\n\n"));
      }
      return makeResult(
        rawCommand,
        startedAt,
        false,
        "",
        "",
        `Unsupported gmail action "${action}". Use \`gws gmail ls [query]\`. Sending or drafting email requires explicit confirmation in the Google Workspace panel.`,
      );
    }

    return makeResult(rawCommand, startedAt, false, "", "", `Unknown gws command "${sub}". Run \`gws help\`.`);
  } catch (err) {
    return makeResult(
      rawCommand,
      startedAt,
      false,
      "",
      "",
      err instanceof Error ? err.message : "Google Workspace shell command failed.",
    );
  }
}
