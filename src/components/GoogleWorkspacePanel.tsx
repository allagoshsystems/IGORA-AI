import React, { useEffect, useState } from "react";
import type { User } from "firebase/auth";
import {
  FileSpreadsheet,
  FileText,
  FolderOpen,
  LogOut,
  Mail,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Search,
  Send,
  Terminal,
  Upload,
  X,
} from "lucide-react";
import type { WorkspaceAttachedContext } from "../types";
import { TerminalRunner } from "./TerminalRunner";
import {
  appendSheetRow,
  createDriveTextFile,
  createOrSendGmailMessage,
  getSpreadsheetInfo,
  listDriveFiles,
  listRecentGmailMessages,
  readGoogleDocText,
  readSheetTabValues,
  WorkspaceAuthExpiredError,
  type DriveFileItem,
  type GmailMessageSummary,
} from "../lib/googleWorkspace";

interface GoogleWorkspacePanelProps {
  user: User | null;
  accessToken: string | null;
  isCheckingAuth: boolean;
  isSigningIn: boolean;
  authNotice: string | null;
  onSignIn: () => Promise<void>;
  onSignOut: () => Promise<void>;
  onSessionExpired: () => void;
  onAttachContextToChat: (ctx: WorkspaceAttachedContext) => void;
}

type WsSubTab = "drive" | "docs" | "sheets" | "gmail" | "shell";

interface PendingConfirmation {
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
}

export function GoogleSignInButton({
  onClick,
  disabled,
  label = "Continue with Google",
}: {
  onClick: () => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="inline-flex h-10 items-center justify-center gap-3 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-800 shadow-sm transition-colors hover:bg-slate-50 disabled:opacity-60 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
    >
      <svg className="h-[18px] w-[18px] shrink-0" viewBox="0 0 48 48" aria-hidden="true">
        <path
          fill="#EA4335"
          d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
        />
        <path
          fill="#4285F4"
          d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
        />
        <path
          fill="#FBBC05"
          d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
        />
        <path
          fill="#34A853"
          d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
        />
      </svg>
      <span>{disabled ? "Connecting..." : label}</span>
    </button>
  );
}

export function GoogleWorkspacePanel({
  user,
  accessToken,
  isCheckingAuth,
  isSigningIn,
  authNotice,
  onSignIn,
  onSignOut,
  onSessionExpired,
  onAttachContextToChat,
}: GoogleWorkspacePanelProps) {
  const [subTab, setSubTab] = useState<WsSubTab>("drive");
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Live Google Workspace data (never seeded or mocked)
  const [driveFiles, setDriveFiles] = useState<DriveFileItem[]>([]);
  const [selectedDoc, setSelectedDoc] = useState<{ title: string; text: string } | null>(null);

  const [selectedSheetId, setSelectedSheetId] = useState<string | null>(null);
  const [sheetTitle, setSheetTitle] = useState("");
  const [sheetTabs, setSheetTabs] = useState<string[]>([]);
  const [activeSheetTab, setActiveSheetTab] = useState("");
  const [sheetRows, setSheetRows] = useState<string[][]>([]);
  const [newRowInput, setNewRowInput] = useState("");

  const [gmailMessages, setGmailMessages] = useState<GmailMessageSummary[]>([]);
  const [composeTo, setComposeTo] = useState("");
  const [composeSubject, setComposeSubject] = useState("");
  const [composeBody, setComposeBody] = useState("");

  const [newDriveFileName, setNewDriveFileName] = useState("");
  const [newDriveContent, setNewDriveContent] = useState("");

  // Mandatory explicit confirmation dialog for any mutating Google Workspace call
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmation | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const handleApiError = (err: unknown) => {
    if (err instanceof WorkspaceAuthExpiredError) {
      onSessionExpired();
      setError(err.message);
      return;
    }
    setError(err instanceof Error ? err.message : "Google Workspace request failed.");
  };

  const loadCurrentTab = async (queryOverride?: string) => {
    if (!accessToken) return;
    setLoading(true);
    setError(null);
    const q = queryOverride ?? searchQuery;
    try {
      if (subTab === "drive") {
        setDriveFiles(await listDriveFiles(accessToken, q));
      } else if (subTab === "docs") {
        setDriveFiles(
          await listDriveFiles(accessToken, q, "application/vnd.google-apps.document"),
        );
      } else if (subTab === "sheets") {
        setDriveFiles(
          await listDriveFiles(accessToken, q, "application/vnd.google-apps.spreadsheet"),
        );
      } else if (subTab === "gmail") {
        setGmailMessages(await listRecentGmailMessages(accessToken, q));
      }
    } catch (err) {
      handleApiError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (accessToken && subTab !== "shell") {
      void loadCurrentTab("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accessToken, subTab]);

  const handleOpenDoc = async (file: DriveFileItem) => {
    if (!accessToken) return;
    setLoading(true);
    setError(null);
    try {
      const doc = await readGoogleDocText(accessToken, file.id);
      setSelectedDoc(doc);
    } catch (err) {
      handleApiError(err);
    } finally {
      setLoading(false);
    }
  };

  const handleOpenSpreadsheet = async (file: DriveFileItem) => {
    if (!accessToken) return;
    setLoading(true);
    setError(null);
    try {
      const info = await getSpreadsheetInfo(accessToken, file.id);
      setSelectedSheetId(file.id);
      setSheetTitle(info.title);
      setSheetTabs(info.sheets);
      const firstTab = info.sheets[0] || "";
      setActiveSheetTab(firstTab);
      if (firstTab) {
        setSheetRows(await readSheetTabValues(accessToken, file.id, firstTab));
      } else {
        setSheetRows([]);
      }
    } catch (err) {
      handleApiError(err);
    } finally {
      setLoading(false);
    }
  };

  const handleSwitchSheetTab = async (tabName: string) => {
    if (!accessToken || !selectedSheetId) return;
    setActiveSheetTab(tabName);
    setLoading(true);
    setError(null);
    try {
      setSheetRows(await readSheetTabValues(accessToken, selectedSheetId, tabName));
    } catch (err) {
      handleApiError(err);
    } finally {
      setLoading(false);
    }
  };

  const requestSaveDriveFile = (e: React.FormEvent) => {
    e.preventDefault();
    if (!accessToken || !newDriveFileName.trim() || !newDriveContent.trim()) return;
    const fileName = newDriveFileName.trim();
    const content = newDriveContent;
    setPendingConfirm({
      title: "Save new file to Google Drive?",
      description: `This will create "${fileName}" in your Google Drive with ${content.length} characters of text.`,
      confirmLabel: "Create in Drive",
      onConfirm: async () => {
        const created = await createDriveTextFile(accessToken, fileName, content);
        setNotice(`Saved "${created.name}" to Google Drive.`);
        setNewDriveFileName("");
        setNewDriveContent("");
        await loadCurrentTab();
      },
    });
  };

  const requestAppendSheetRow = (e: React.FormEvent) => {
    e.preventDefault();
    if (!accessToken || !selectedSheetId || !activeSheetTab || !newRowInput.trim()) return;
    const values = newRowInput.split(",").map((v) => v.trim());
    setPendingConfirm({
      title: `Append row to "${sheetTitle}"?`,
      description: `Tab "${activeSheetTab}" will receive a new row with ${values.length} cell(s): ${values.join(" | ")}`,
      confirmLabel: "Append Row",
      onConfirm: async () => {
        await appendSheetRow(accessToken, selectedSheetId, activeSheetTab, values);
        setNotice(`Appended row to "${activeSheetTab}".`);
        setNewRowInput("");
        setSheetRows(await readSheetTabValues(accessToken, selectedSheetId, activeSheetTab));
      },
    });
  };

  const requestGmailAction = (sendNow: boolean) => {
    if (!accessToken || !composeTo.trim() || !composeSubject.trim() || !composeBody.trim()) {
      setError("Recipient, subject, and message body are required.");
      return;
    }
    setPendingConfirm({
      title: sendNow ? "Send email via Gmail?" : "Save draft in Gmail?",
      description: sendNow
        ? `This will immediately send an email to "${composeTo.trim()}" with subject "${composeSubject.trim()}".`
        : `This will create a new draft addressed to "${composeTo.trim()}" with subject "${composeSubject.trim()}".`,
      confirmLabel: sendNow ? "Send Email Now" : "Save Gmail Draft",
      onConfirm: async () => {
        await createOrSendGmailMessage(accessToken, {
          to: composeTo.trim(),
          subject: composeSubject.trim(),
          body: composeBody,
          sendNow,
        });
        setNotice(sendNow ? `Email sent to ${composeTo.trim()}.` : "Saved draft to Gmail.");
        setComposeTo("");
        setComposeSubject("");
        setComposeBody("");
        await loadCurrentTab();
      },
    });
  };

  const executePendingConfirm = async () => {
    if (!pendingConfirm) return;
    setConfirmBusy(true);
    setError(null);
    try {
      await pendingConfirm.onConfirm();
      setPendingConfirm(null);
    } catch (err) {
      handleApiError(err);
      setPendingConfirm(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  if (isCheckingAuth) {
    return (
      <div className="flex flex-1 items-center justify-center bg-[#F6F7F9] p-8 dark:bg-[#0B0F14]">
        <p className="text-sm text-slate-500">Checking Google Workspace connection...</p>
      </div>
    );
  }

  // Cohesive signed-out connect screen (no fake/mocked workspace items)
  if (!user || !accessToken) {
    return (
      <div className="flex flex-1 items-center justify-center overflow-y-auto bg-[#F6F7F9] p-6 dark:bg-[#0B0F14]">
        <div className="w-full max-w-xl rounded-2xl border border-slate-200 bg-white p-7 shadow-sm dark:border-slate-800 dark:bg-[#10161D]">
          <p className="text-xs font-medium text-teal-700 dark:text-teal-400">
            IGORA AI · Google Workspace Bridge
          </p>
          <h1 className="mt-2 font-display text-2xl font-semibold tracking-tight text-slate-900 dark:text-white">
            Connect Google Workspace to your local GGUF AI
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
            Sign in with Google to let your local GGUF model work directly with your real Google
            Drive files, Google Docs, Google Sheets, and Gmail—with your permission and explicit
            confirmation before any file creation, sheet edit, or email send.
          </p>

          <div className="mt-5 grid gap-2.5 sm:grid-cols-2">
            {[
              { icon: FolderOpen, title: "Google Drive", desc: "Browse files and save AI outputs directly to Drive." },
              { icon: FileText, title: "Google Docs", desc: "Read document text and summarize or translate locally." },
              { icon: FileSpreadsheet, title: "Google Sheets", desc: "Inspect live spreadsheet tabs and append new rows." },
              { icon: Mail, title: "Gmail", desc: "Read inbox threads, draft replies, or send with confirmation." },
              { icon: Terminal, title: "Google Command Shell (gcloud / gws)", desc: "Run gcloud auth/info and live gws drive, docs, sheets, and gmail CLI commands." },
            ].map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-[#0B0F14]"
                >
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
                    <Icon className="h-4 w-4 text-teal-600 dark:text-teal-400" />
                    {item.title}
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
                    {item.desc}
                  </p>
                </div>
              );
            })}
          </div>

          {authNotice && (
            <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
              {authNotice}
            </div>
          )}

          <div className="mt-6 flex flex-wrap items-center gap-3">
            <GoogleSignInButton onClick={() => void onSignIn()} disabled={isSigningIn} />
            <span className="text-[11px] text-slate-500">
              Access token stays in memory only and clears on sign-out.
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[#F6F7F9] dark:bg-[#0B0F14]">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-5 py-3 dark:border-slate-800 dark:bg-[#10161D]">
        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              { id: "drive", label: "Google Drive", icon: FolderOpen },
              { id: "docs", label: "Google Docs", icon: FileText },
              { id: "sheets", label: "Google Sheets", icon: FileSpreadsheet },
              { id: "gmail", label: "Gmail", icon: Mail },
              { id: "shell", label: "Shell (gcloud / gws)", icon: Terminal },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                onClick={() => setSubTab(t.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  subTab === t.id
                    ? "bg-slate-900 text-white dark:bg-teal-600"
                    : "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2.5 text-xs">
          <span className="hidden text-slate-600 sm:inline dark:text-slate-400">
            {user.email || user.displayName}
          </span>
          <button
            onClick={() => void loadCurrentTab()}
            className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            title="Refresh"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
          <button
            onClick={() => void onSignOut()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <LogOut className="h-3.5 w-3.5" />
            Disconnect
          </button>
        </div>
      </div>

      {/* Search & Alerts */}
      {subTab !== "shell" && (
        <div className="border-b border-slate-200 bg-white/70 px-5 py-2.5 dark:border-slate-800 dark:bg-[#10161D]/60">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadCurrentTab();
            }}
            className="flex items-center gap-2"
          >
            <div className="relative flex-1 max-w-md">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={`Search your ${subTab}...`}
                className="h-8 w-full rounded-lg border border-slate-200 bg-white pr-3 pl-8 text-xs text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
              />
            </div>
            <button
              type="submit"
              className="h-8 rounded-lg bg-slate-900 px-3 text-xs font-medium text-white hover:bg-slate-800 dark:bg-teal-600 dark:hover:bg-teal-500"
            >
              Search
            </button>
          </form>
          {error && (
            <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-200">
              <span>{error}</span>
              <button onClick={() => void onSignIn()} className="font-semibold underline">
                Re-authenticate
              </button>
            </div>
          )}
          {notice && (
            <div className="mt-2 rounded-lg border border-teal-200 bg-teal-50 px-3 py-2 text-xs text-teal-900 dark:border-teal-900/50 dark:bg-teal-950/30 dark:text-teal-200">
              {notice}
            </div>
          )}
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-5">
        <div className="mx-auto max-w-5xl space-y-5">
          {/* DRIVE */}
          {subTab === "drive" && (
            <div className="grid gap-5 lg:grid-cols-12">
              <div className="rounded-xl border border-slate-200 bg-white p-4 lg:col-span-7 dark:border-slate-800 dark:bg-[#10161D]">
                <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                  Recent Google Drive Files
                </h2>
                {loading ? (
                  <div className="mt-3 space-y-2">
                    {[1, 2, 3, 4].map((n) => (
                      <div key={n} className="h-10 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800" />
                    ))}
                  </div>
                ) : driveFiles.length === 0 ? (
                  <p className="mt-3 text-xs text-slate-500">No matching files found in Drive.</p>
                ) : (
                  <div className="mt-3 divide-y divide-slate-200 dark:divide-slate-800">
                    {driveFiles.map((f) => (
                      <div key={f.id} className="flex items-center justify-between gap-2 py-2.5 text-xs">
                        <div className="min-w-0">
                          <div className="truncate font-medium text-slate-900 dark:text-slate-100">
                            {f.name}
                          </div>
                          <div className="text-[11px] text-slate-500">{f.mimeType}</div>
                        </div>
                        <button
                          onClick={() =>
                            onAttachContextToChat({
                              title: f.name,
                              source: "Drive",
                              content: `Google Drive File: ${f.name}\nType: ${f.mimeType}\nID: ${f.id}\nLink: ${f.webViewLink || "N/A"}`,
                            })
                          }
                          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                          <MessageSquarePlus className="h-3 w-3" />
                          Use in GGUF Chat
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <form
                onSubmit={requestSaveDriveFile}
                className="rounded-xl border border-slate-200 bg-white p-4 lg:col-span-5 dark:border-slate-800 dark:bg-[#10161D]"
              >
                <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                  Save Note or Code to Drive
                </h2>
                <div className="mt-3 space-y-2.5">
                  <input
                    value={newDriveFileName}
                    onChange={(e) => setNewDriveFileName(e.target.value)}
                    placeholder="Filename (e.g. meeting-notes.txt)"
                    className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs dark:border-slate-700 dark:bg-[#0B0F14]"
                  />
                  <textarea
                    value={newDriveContent}
                    onChange={(e) => setNewDriveContent(e.target.value)}
                    rows={6}
                    placeholder="Paste text, code, or summary to save..."
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-700 dark:bg-[#0B0F14]"
                  />
                  <button
                    type="submit"
                    disabled={!newDriveFileName.trim() || !newDriveContent.trim()}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-teal-600 px-3 py-2 text-xs font-medium text-white hover:bg-teal-700 disabled:opacity-50"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    Save to Google Drive
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* DOCS */}
          {subTab === "docs" && (
            <div className="grid gap-5 lg:grid-cols-12">
              <div className="rounded-xl border border-slate-200 bg-white p-4 lg:col-span-5 dark:border-slate-800 dark:bg-[#10161D]">
                <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                  Your Google Docs
                </h2>
                {loading && driveFiles.length === 0 ? (
                  <div className="mt-3 space-y-2">
                    {[1, 2, 3].map((n) => (
                      <div key={n} className="h-9 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800" />
                    ))}
                  </div>
                ) : driveFiles.length === 0 ? (
                  <p className="mt-3 text-xs text-slate-500">No Google Docs found.</p>
                ) : (
                  <div className="mt-3 divide-y divide-slate-200 dark:divide-slate-800">
                    {driveFiles.map((doc) => (
                      <button
                        key={doc.id}
                        onClick={() => void handleOpenDoc(doc)}
                        className="flex w-full items-center justify-between gap-2 py-2.5 text-left text-xs hover:text-teal-700 dark:hover:text-teal-400"
                      >
                        <span className="truncate font-medium">{doc.name}</span>
                        <span className="shrink-0 text-[11px] text-slate-400">Open</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-4 lg:col-span-7 dark:border-slate-800 dark:bg-[#10161D]">
                {selectedDoc ? (
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3 dark:border-slate-800">
                      <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                        {selectedDoc.title}
                      </h3>
                      <button
                        onClick={() =>
                          onAttachContextToChat({
                            title: selectedDoc.title,
                            source: "Docs",
                            content: selectedDoc.text,
                          })
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-700"
                      >
                        <MessageSquarePlus className="h-3.5 w-3.5" />
                        Send Doc to GGUF Chat
                      </button>
                    </div>
                    <pre className="mt-3 max-h-[420px] overflow-y-auto whitespace-pre-wrap font-sans text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                      {selectedDoc.text || "(Empty document)"}
                    </pre>
                  </div>
                ) : (
                  <p className="text-xs text-slate-500">
                    Select a Google Doc on the left to read its content and send it to your local
                    GGUF assistant.
                  </p>
                )}
              </div>
            </div>
          )}

          {/* SHEETS */}
          {subTab === "sheets" && (
            <div className="grid gap-5 lg:grid-cols-12">
              <div className="rounded-xl border border-slate-200 bg-white p-4 lg:col-span-4 dark:border-slate-800 dark:bg-[#10161D]">
                <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                  Your Spreadsheets
                </h2>
                {loading && driveFiles.length === 0 ? (
                  <div className="mt-3 space-y-2">
                    {[1, 2, 3].map((n) => (
                      <div key={n} className="h-9 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800" />
                    ))}
                  </div>
                ) : driveFiles.length === 0 ? (
                  <p className="mt-3 text-xs text-slate-500">No Google Sheets found.</p>
                ) : (
                  <div className="mt-3 divide-y divide-slate-200 dark:divide-slate-800">
                    {driveFiles.map((sh) => (
                      <button
                        key={sh.id}
                        onClick={() => void handleOpenSpreadsheet(sh)}
                        className={`flex w-full items-center justify-between gap-2 py-2.5 text-left text-xs ${
                          selectedSheetId === sh.id
                            ? "font-semibold text-teal-700 dark:text-teal-400"
                            : "text-slate-700 hover:text-slate-900 dark:text-slate-300"
                        }`}
                      >
                        <span className="truncate">{sh.name}</span>
                        <span className="shrink-0 text-[11px] text-slate-400">Open</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-4 lg:col-span-8 dark:border-slate-800 dark:bg-[#10161D]">
                {selectedSheetId ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                          {sheetTitle}
                        </h3>
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {sheetTabs.map((tab) => (
                            <button
                              key={tab}
                              onClick={() => void handleSwitchSheetTab(tab)}
                              className={`rounded-md px-2.5 py-1 text-[11px] font-medium ${
                                activeSheetTab === tab
                                  ? "bg-slate-900 text-white dark:bg-teal-600"
                                  : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                              }`}
                            >
                              {tab}
                            </button>
                          ))}
                        </div>
                      </div>
                      <button
                        onClick={() =>
                          onAttachContextToChat({
                            title: `${sheetTitle} (${activeSheetTab})`,
                            source: "Sheets",
                            content: sheetRows.map((r) => r.join(" | ")).join("\n"),
                          })
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-700"
                      >
                        <MessageSquarePlus className="h-3.5 w-3.5" />
                        Analyze Sheet in GGUF Chat
                      </button>
                    </div>

                    <div className="max-h-64 overflow-auto rounded-lg border border-slate-200 dark:border-slate-800">
                      {sheetRows.length === 0 ? (
                        <p className="p-3 text-xs text-slate-500">This sheet tab is empty.</p>
                      ) : (
                        <table className="w-full border-collapse text-left text-xs">
                          <tbody>
                            {sheetRows.slice(0, 30).map((row, ri) => (
                              <tr
                                key={ri}
                                className={
                                  ri === 0
                                    ? "bg-slate-100 font-semibold dark:bg-slate-800"
                                    : "border-t border-slate-200 dark:border-slate-800"
                                }
                              >
                                {row.map((cell, ci) => (
                                  <td key={ci} className="px-2.5 py-1.5 whitespace-nowrap">
                                    {cell}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>

                    <form onSubmit={requestAppendSheetRow} className="flex gap-2">
                      <input
                        value={newRowInput}
                        onChange={(e) => setNewRowInput(e.target.value)}
                        placeholder="Append row (comma-separated values, e.g. Alice, Q4, 1200)"
                        className="h-9 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs dark:border-slate-700 dark:bg-[#0B0F14]"
                      />
                      <button
                        type="submit"
                        disabled={!newRowInput.trim()}
                        className="inline-flex h-9 items-center gap-1 rounded-lg bg-slate-900 px-3 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-teal-600"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Append Row
                      </button>
                    </form>
                  </div>
                ) : (
                  <p className="text-xs text-slate-500">
                    Choose a spreadsheet on the left to view live tabs, send rows to your local GGUF
                    AI, or append new rows.
                  </p>
                )}
              </div>
            </div>
          )}

          {/* GMAIL */}
          {subTab === "gmail" && (
            <div className="grid gap-5 lg:grid-cols-12">
              <div className="rounded-xl border border-slate-200 bg-white p-4 lg:col-span-7 dark:border-slate-800 dark:bg-[#10161D]">
                <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                  Recent Gmail Messages
                </h2>
                {loading ? (
                  <div className="mt-3 space-y-2">
                    {[1, 2, 3, 4].map((n) => (
                      <div key={n} className="h-14 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800" />
                    ))}
                  </div>
                ) : gmailMessages.length === 0 ? (
                  <p className="mt-3 text-xs text-slate-500">No Gmail messages matched.</p>
                ) : (
                  <div className="mt-3 divide-y divide-slate-200 dark:divide-slate-800">
                    {gmailMessages.map((m) => (
                      <div key={m.id} className="py-3 text-xs">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="truncate font-semibold text-slate-900 dark:text-slate-100">
                              {m.subject}
                            </div>
                            <div className="truncate text-[11px] text-slate-500">{m.from}</div>
                          </div>
                          <button
                            onClick={() =>
                              onAttachContextToChat({
                                title: m.subject,
                                source: "Gmail",
                                content: `From: ${m.from}\nDate: ${m.date}\nSubject: ${m.subject}\n\nSnippet:\n${m.snippet}`,
                              })
                            }
                            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                          >
                            <MessageSquarePlus className="h-3 w-3" />
                            Use in GGUF Chat
                          </button>
                        </div>
                        <p className="mt-1 line-clamp-2 text-slate-600 dark:text-slate-400">
                          {m.snippet}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-4 lg:col-span-5 dark:border-slate-800 dark:bg-[#10161D]">
                <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                  Compose / Save Gmail Draft
                </h2>
                <div className="mt-3 space-y-2.5">
                  <input
                    value={composeTo}
                    onChange={(e) => setComposeTo(e.target.value)}
                    placeholder="To: recipient@example.com"
                    className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs dark:border-slate-700 dark:bg-[#0B0F14]"
                  />
                  <input
                    value={composeSubject}
                    onChange={(e) => setComposeSubject(e.target.value)}
                    placeholder="Subject"
                    className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs dark:border-slate-700 dark:bg-[#0B0F14]"
                  />
                  <textarea
                    value={composeBody}
                    onChange={(e) => setComposeBody(e.target.value)}
                    rows={6}
                    placeholder="Write your message..."
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-700 dark:bg-[#0B0F14]"
                  />
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => requestGmailAction(false)}
                      className="flex-1 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      Save Draft
                    </button>
                    <button
                      type="button"
                      onClick={() => requestGmailAction(true)}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-teal-600 px-3 py-2 text-xs font-medium text-white hover:bg-teal-700"
                    >
                      <Send className="h-3.5 w-3.5" />
                      Send Email
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
          {/* SHELL (gcloud / gws) */}
          {subTab === "shell" && (
            <div className="h-[520px] overflow-hidden rounded-xl border border-slate-700">
              <TerminalRunner
                googleAccessToken={accessToken}
                googleUserEmail={user.email ?? null}
              />
            </div>
          )}
        </div>
      </div>

      {/* Explicit Confirmation Modal for all mutating Google Workspace actions */}
      {pendingConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-700 dark:bg-[#10161D]">
            <div className="flex items-start justify-between gap-2">
              <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                {pendingConfirm.title}
              </h3>
              <button
                onClick={() => !confirmBusy && setPendingConfirm(null)}
                className="rounded p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              {pendingConfirm.description}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                disabled={confirmBusy}
                onClick={() => setPendingConfirm(null)}
                className="rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                disabled={confirmBusy}
                onClick={() => void executePendingConfirm()}
                className="rounded-lg bg-teal-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-teal-700 disabled:opacity-50"
              >
                {confirmBusy ? "Working..." : pendingConfirm.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
