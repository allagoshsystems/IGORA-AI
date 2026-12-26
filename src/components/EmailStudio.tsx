import React, { useState } from "react";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Mail,
  MessageSquarePlus,
  Square,
  Trash2,
  Volume2,
} from "lucide-react";
import type { EmailDraft, MemoryItem, SystemSettings } from "../types";
import { createId, downloadTextFile, exportEmailsToCsv, formatClientFetchError } from "../lib/storage";
import { speakText, stopSpeaking } from "../lib/speech";
import { apiUrl, STATIC_PAGES_405_HELP } from "../lib/apiBase";

interface EmailStudioProps {
  drafts: EmailDraft[];
  memories: MemoryItem[];
  settings: SystemSettings;
  onSaveDraft: (draft: EmailDraft) => void;
  onDeleteDraft: (id: string) => void;
  onSendToChat: (promptText: string) => void;
}

const TONES = ["Executive", "Formal", "Warm & Friendly", "Direct", "Persuasive", "Apologetic"];
const LENGTHS = ["Concise", "Standard", "Detailed"];

export function EmailStudio({
  drafts,
  memories,
  settings,
  onSaveDraft,
  onDeleteDraft,
  onSendToChat,
}: EmailStudioProps) {
  const [mode, setMode] = useState<"draft" | "polish" | "reply">("draft");
  const [prompt, setPrompt] = useState("");
  const [existingEmail, setExistingEmail] = useState("");
  const [recipientRole, setRecipientRole] = useState("");
  const [tone, setTone] = useState("Executive");
  const [length, setLength] = useState("Standard");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeDraft, setActiveDraft] = useState<EmailDraft | null>(drafts[0] ?? null);
  const [copied, setCopied] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const generateEmail = async (quickAction?: string) => {
    setError(null);
    const sourcePrompt = prompt.trim();
    const sourceExisting =
      existingEmail.trim() ||
      (quickAction && activeDraft
        ? `Subject: ${activeDraft.subject}\n\n${activeDraft.greeting}\n\n${activeDraft.body}\n\n${activeDraft.signOff}`
        : "");

    if (!sourcePrompt && !sourceExisting) {
      setError("Enter a natural language instruction or paste an email draft first.");
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(apiUrl("/api/email"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: quickAction ? "polish" : mode,
          prompt: sourcePrompt,
          existingEmail: sourceExisting,
          tone,
          length,
          recipientRole: recipientRole.trim(),
          quickAction: quickAction || "",
          memories: memories.filter((m) => m.enabled).map((m) => m.content),
          engineMode: settings.engineMode,
        }),
      });
      if (res.status === 405) {
        throw new Error(STATIC_PAGES_405_HELP);
      }
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || "Could not generate email.");
      }

      const nextDraft: EmailDraft = {
        id: createId("email"),
        mode: quickAction ? "polish" : mode,
        tone,
        length,
        subject: data.subject || "",
        greeting: data.greeting || "",
        body: data.body || "",
        signOff: data.signOff || "",
        summary: data.summary || "",
        suggestedSubjects: Array.isArray(data.suggestedSubjects) ? data.suggestedSubjects : [],
        createdAt: Date.now(),
      };
      setActiveDraft(nextDraft);
      onSaveDraft(nextDraft);
    } catch (err) {
      setError(formatClientFetchError(err, "Email generation failed."));
    } finally {
      setLoading(false);
    }
  };

  const fullEmailText = activeDraft
    ? `Subject: ${activeDraft.subject}\n\n${activeDraft.greeting}\n\n${activeDraft.body}\n\n${activeDraft.signOff}`
    : "";

  const handleCopy = async () => {
    if (!fullEmailText) return;
    await navigator.clipboard.writeText(fullEmailText);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleReadAloud = () => {
    if (!activeDraft) return;
    if (isSpeaking) {
      stopSpeaking();
      setIsSpeaking(false);
      return;
    }
    setIsSpeaking(true);
    speakText({
      text: `${activeDraft.subject}. ${activeDraft.greeting} ${activeDraft.body} ${activeDraft.signOff}`,
      engine: settings.ttsEngine,
      voice: settings.ttsVoice,
      onEnd: () => setIsSpeaking(false),
    });
  };

  const handleMailto = () => {
    if (!activeDraft) return;
    const body = `${activeDraft.greeting}\n\n${activeDraft.body}\n\n${activeDraft.signOff}`;
    const href = `mailto:?subject=${encodeURIComponent(activeDraft.subject)}&body=${encodeURIComponent(body)}`;
    window.location.href = href;
  };

  const filteredDrafts = drafts.filter((d) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return d.subject.toLowerCase().includes(q) || d.body.toLowerCase().includes(q);
  });

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[#F6F7F9] lg:flex-row dark:bg-[#0B0F14]">
      {/* Left composer pane */}
      <div className="flex w-full shrink-0 flex-col overflow-y-auto border-b border-slate-200 bg-white p-5 lg:w-[400px] lg:border-r lg:border-b-0 dark:border-slate-800 dark:bg-[#10161D]">
        <div className="mb-4">
          <h1 className="font-display text-xl font-semibold text-slate-900 dark:text-white">
            Email Studio
          </h1>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Write, rewrite, or reply using plain natural language
          </p>
        </div>

        {/* Mode selector */}
        <div className="mb-4 grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-900">
          {(
            [
              { id: "draft", label: "Draft" },
              { id: "polish", label: "Polish" },
              { id: "reply", label: "Reply" },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              onClick={() => setMode(item.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                mode === item.id
                  ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <label className="mb-1.5 text-xs font-medium text-slate-700 dark:text-slate-300">
          {mode === "polish"
            ? "How should it be improved?"
            : mode === "reply"
              ? "What do you want to say in reply?"
              : "Describe the email"}
        </label>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={4}
          placeholder={
            mode === "draft"
              ? "Ask the vendor politely for a 10% discount on annual renewal because we are expanding to 35 seats..."
              : mode === "polish"
                ? "Make this sharper, diplomatic, and executive-ready..."
                : "Accept Thursday at 2pm, ask them to bring the updated contract..."
          }
          className="mb-4 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
        />

        {(mode === "polish" || mode === "reply") && (
          <>
            <label className="mb-1.5 text-xs font-medium text-slate-700 dark:text-slate-300">
              {mode === "reply" ? "Incoming email to reply to" : "Original draft"}
            </label>
            <textarea
              value={existingEmail}
              onChange={(e) => setExistingEmail(e.target.value)}
              rows={5}
              placeholder="Paste the email text here..."
              className="mb-4 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
            />
          </>
        )}

        <div className="mb-4 grid grid-cols-2 gap-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
              Tone
            </label>
            <select
              value={tone}
              onChange={(e) => setTone(e.target.value)}
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
            >
              {TONES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
              Length
            </label>
            <select
              value={length}
              onChange={(e) => setLength(e.target.value)}
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
            >
              {LENGTHS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </div>
        </div>

        <label className="mb-1 text-xs font-medium text-slate-700 dark:text-slate-300">
          Recipient role (optional)
        </label>
        <input
          value={recipientRole}
          onChange={(e) => setRecipientRole(e.target.value)}
          placeholder="e.g. CFO, Enterprise Client, Hiring Manager"
          className="mb-4 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
        />

        {error && (
          <div className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-200">
            {error}
          </div>
        )}

        <button
          onClick={() => generateEmail()}
          disabled={loading}
          className="w-full rounded-lg bg-teal-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-teal-700 disabled:opacity-50"
        >
          {loading ? "Writing email..." : mode === "polish" ? "Polish Email" : mode === "reply" ? "Write Reply" : "Generate Email"}
        </button>

        {/* Saved drafts list */}
        <div className="mt-6 border-t border-slate-200 pt-4 dark:border-slate-800">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              Saved Drafts ({drafts.length})
            </span>
            {drafts.length > 0 && (
              <button
                onClick={() =>
                  downloadTextFile("igora-email-drafts.csv", exportEmailsToCsv(drafts), "text/csv")
                }
                className="inline-flex items-center gap-1 text-xs text-teal-700 hover:underline dark:text-teal-400"
              >
                <Download className="h-3 w-3" />
                CSV for Sheets
              </button>
            )}
          </div>
          {drafts.length > 2 && (
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search drafts..."
              className="mb-2 w-full rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
            />
          )}
          <div className="flex flex-col divide-y divide-slate-200 dark:divide-slate-800">
            {filteredDrafts.length === 0 ? (
              <p className="py-3 text-xs text-slate-500 dark:text-slate-400">
                Generated drafts are automatically saved here.
              </p>
            ) : (
              filteredDrafts.slice(0, 15).map((d) => (
                <div
                  key={d.id}
                  className="flex items-start justify-between gap-2 py-2.5"
                >
                  <button
                    onClick={() => setActiveDraft(d)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div
                      className={`truncate text-xs font-medium ${
                        activeDraft?.id === d.id
                          ? "text-teal-700 dark:text-teal-400"
                          : "text-slate-800 dark:text-slate-200"
                      }`}
                    >
                      {d.subject || "Untitled Draft"}
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                      {d.tone} · {new Date(d.createdAt).toLocaleDateString()}
                    </div>
                  </button>
                  <button
                    onClick={() => {
                      onDeleteDraft(d.id);
                      if (activeDraft?.id === d.id) setActiveDraft(null);
                    }}
                    className="p-1 text-slate-400 hover:text-red-600"
                    aria-label="Delete draft"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Right preview / editor pane */}
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto p-5 sm:p-8">
        {!activeDraft ? (
          <div className="mx-auto flex max-w-md flex-1 flex-col items-center justify-center text-center">
            <Mail className="h-8 w-8 text-slate-400" />
            <h2 className="mt-3 font-display text-lg font-semibold text-slate-900 dark:text-white">
              Ready to draft or polish
            </h2>
            <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
              Your structured email appears here with editable subject options, one-click tone
              refinements, voice playback, and CSV export for Google Sheets.
            </p>
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs text-slate-500 dark:text-slate-400">
                {activeDraft.summary || `${activeDraft.tone} · ${activeDraft.length}`}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={handleReadAloud}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  {isSpeaking ? <Square className="h-3 w-3 fill-current" /> : <Volume2 className="h-3.5 w-3.5" />}
                  {isSpeaking ? "Stop" : "Read Aloud"}
                </button>
                <button
                  onClick={handleCopy}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? "Copied" : "Copy"}
                </button>
                <button
                  onClick={handleMailto}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open Mail App
                </button>
                <button
                  onClick={() => onSendToChat(`Let's refine this email draft:\n\n${fullEmailText}`)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap dark:bg-teal-600 dark:hover:bg-teal-500"
                >
                  <MessageSquarePlus className="h-3.5 w-3.5" />
                  Open in Chat
                </button>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-[#10161D]">
              <div className="border-b border-slate-200 pb-4 dark:border-slate-800">
                <label className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Subject
                </label>
                <input
                  value={activeDraft.subject}
                  onChange={(e) =>
                    setActiveDraft({ ...activeDraft, subject: e.target.value })
                  }
                  className="mt-1 w-full bg-transparent font-display text-lg font-semibold text-slate-900 focus:outline-none dark:text-white"
                />
                {activeDraft.suggestedSubjects.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {activeDraft.suggestedSubjects.map((s) => (
                      <button
                        key={s}
                        onClick={() => setActiveDraft({ ...activeDraft, subject: s })}
                        className="rounded-md bg-slate-100 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="mt-4 flex flex-col gap-3">
                <input
                  value={activeDraft.greeting}
                  onChange={(e) =>
                    setActiveDraft({ ...activeDraft, greeting: e.target.value })
                  }
                  className="w-full bg-transparent text-sm font-medium text-slate-900 focus:outline-none dark:text-slate-100"
                />
                <textarea
                  value={activeDraft.body}
                  onChange={(e) =>
                    setActiveDraft({ ...activeDraft, body: e.target.value })
                  }
                  rows={12}
                  className="w-full resize-y bg-transparent text-sm leading-relaxed text-slate-800 focus:outline-none dark:text-slate-200"
                />
                <textarea
                  value={activeDraft.signOff}
                  onChange={(e) =>
                    setActiveDraft({ ...activeDraft, signOff: e.target.value })
                  }
                  rows={3}
                  className="w-full resize-none bg-transparent text-sm font-medium text-slate-900 focus:outline-none dark:text-slate-100"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-500 dark:text-slate-400">Quick polish:</span>
              {[
                "Shorten by 35%",
                "Make more formal",
                "Make warmer & friendlier",
                "Add clear call-to-action",
                "Fix grammar only",
              ].map((action) => (
                <button
                  key={action}
                  disabled={loading}
                  onClick={() => generateEmail(action)}
                  className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  {action}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
