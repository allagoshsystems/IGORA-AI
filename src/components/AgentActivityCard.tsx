import React, { useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  FileCode2,
  FilePenLine,
  FilePlus2,
  FileSearch,
  FolderPlus,
  Globe,
  ListTodo,
  Loader2,
  Rocket,
  Search,
  Terminal,
  XCircle,
} from "lucide-react";
import type { AgentActivityItem, AgentTodoItem } from "../types";

interface AgentActivityCardProps {
  todos?: AgentTodoItem[];
  activities?: AgentActivityItem[];
  compact?: boolean;
  onOpenFile?: (path: string) => void;
  onOpenPreview?: () => void;
}

function getDomain(url: string, fallback?: string): string {
  if (fallback) return fallback.replace(/^www\./i, "");
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

function MiniFavicon({ url, domain }: { url: string; domain?: string }) {
  const [failed, setFailed] = useState(false);
  const host = getDomain(url, domain);
  if (!host || failed) {
    return (
      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-white text-teal-600 dark:border-slate-700 dark:bg-slate-900 dark:text-teal-400">
        <Globe className="h-2.5 w-2.5" />
      </span>
    );
  }
  return (
    <img
      src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`}
      alt={host}
      width={16}
      height={16}
      loading="lazy"
      onError={() => setFailed(true)}
      className="h-4 w-4 shrink-0 rounded-full border border-slate-200 bg-white object-contain dark:border-slate-700 dark:bg-slate-900"
    />
  );
}

function ActivityIcon({ item }: { item: AgentActivityItem }) {
  if (item.status === "running") {
    return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-teal-600 dark:text-teal-400" />;
  }
  if (item.status === "error") {
    return <XCircle className="h-3.5 w-3.5 shrink-0 text-red-500" />;
  }
  switch (item.kind) {
    case "read_file":
      return <FileSearch className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />;
    case "edit_file":
      return <FilePenLine className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />;
    case "write_file":
      return <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-teal-600 dark:text-teal-400" />;
    case "mkdir":
      return <FolderPlus className="h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-400" />;
    case "web_search":
      return <Search className="h-3.5 w-3.5 shrink-0 text-teal-600 dark:text-teal-400" />;
    case "run_terminal":
      return <Terminal className="h-3.5 w-3.5 shrink-0 text-slate-600 dark:text-slate-300" />;
    case "deploy":
      return <Rocket className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
    default:
      return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-slate-500" />;
  }
}

export const AgentActivityCard: React.FC<AgentActivityCardProps> = ({
  todos,
  activities,
  compact = false,
  onOpenFile,
  onOpenPreview,
}) => {
  const hasTodos = Boolean(todos && todos.length > 0);
  const hasActivities = Boolean(activities && activities.length > 0);
  const [todosOpen, setTodosOpen] = useState(true);
  const [activitiesOpen, setActivitiesOpen] = useState(true);

  if (!hasTodos && !hasActivities) return null;

  const doneCount = (todos ?? []).filter((t) => t.status === "done").length;
  const totalTodos = (todos ?? []).length;
  const allTodosDone = totalTodos > 0 && doneCount === totalTodos;
  const runningActivities = (activities ?? []).filter((a) => a.status === "running").length;

  return (
    <div className={`space-y-2 ${compact ? "mb-2" : "mb-3"}`}>
      {/* Live Agent Todo / Progress Checklist */}
      {hasTodos && todos && (
        <div className="overflow-hidden rounded-lg border border-slate-200/90 bg-white dark:border-slate-800 dark:bg-[#0D131A]">
          <button
            type="button"
            onClick={() => setTodosOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-900/60"
          >
            <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
              {todosOpen ? (
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
              )}
              <ListTodo className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" />
              <span>Tasks</span>
            </span>
            <span
              className={`font-mono text-[11px] font-medium ${
                allTodosDone
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-slate-500 dark:text-slate-400"
              }`}
            >
              {doneCount}/{totalTodos} {allTodosDone ? "done" : ""}
            </span>
          </button>

          {todosOpen && (
            <div className="border-t border-slate-100 px-3 py-2 space-y-1.5 dark:border-slate-800/80">
              {todos.map((item) => (
                <div key={item.id} className="flex items-start gap-2 text-xs">
                  {item.status === "done" ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  ) : item.status === "in_progress" ? (
                    <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-teal-600 dark:text-teal-400" />
                  ) : item.status === "failed" ? (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-500" />
                  ) : (
                    <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-300 dark:text-slate-600" />
                  )}
                  <span
                    className={`leading-snug ${
                      item.status === "done"
                        ? "text-slate-500 line-through decoration-slate-300 dark:text-slate-400 dark:decoration-slate-600"
                        : item.status === "in_progress"
                          ? "font-medium text-slate-900 dark:text-slate-100"
                          : item.status === "failed"
                            ? "text-red-600 dark:text-red-400"
                            : "text-slate-600 dark:text-slate-400"
                    }`}
                  >
                    {item.title}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Live Google AI Studio-style Activity Timeline (Read, Search, Edit, Create, Run, Deploy) */}
      {hasActivities && activities && (
        <div className="overflow-hidden rounded-lg border border-slate-200/90 bg-slate-50/70 dark:border-slate-800 dark:bg-[#0B1016]">
          <button
            type="button"
            onClick={() => setActivitiesOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[11px] font-medium text-slate-600 transition-colors hover:bg-slate-100/80 dark:text-slate-300 dark:hover:bg-slate-900/60"
          >
            <span className="flex items-center gap-1.5">
              {activitiesOpen ? (
                <ChevronDown className="h-3 w-3 text-slate-400" />
              ) : (
                <ChevronRight className="h-3 w-3 text-slate-400" />
              )}
              <span>
                {runningActivities > 0
                  ? `Agent working (${activities.length} action${activities.length === 1 ? "" : "s"})`
                  : `Agent activity · ${activities.length} action${activities.length === 1 ? "" : "s"}`}
              </span>
            </span>
            {runningActivities > 0 && (
              <Loader2 className="h-3 w-3 animate-spin text-teal-600 dark:text-teal-400" />
            )}
          </button>

          {activitiesOpen && (
            <div className="border-t border-slate-200/70 divide-y divide-slate-200/60 dark:border-slate-800/80 dark:divide-slate-800/60">
              {activities.map((item) => {
                const isClickableFile =
                  Boolean(onOpenFile && item.targetPath) &&
                  (item.kind === "read_file" || item.kind === "write_file" || item.kind === "edit_file");
                const isClickableDeploy = Boolean(onOpenPreview) && item.kind === "deploy";

                const inner = (
                  <>
                    <ActivityIcon item={item} />
                    <span className="min-w-0 flex-1 truncate font-medium text-slate-800 dark:text-slate-200">
                      {item.label}
                    </span>
                    {item.kind === "web_search" && item.sources && item.sources.length > 0 && (
                      <span className="flex shrink-0 items-center -space-x-1">
                        {item.sources.slice(0, 4).map((src) => (
                          <MiniFavicon key={src.url} url={src.url} domain={src.domain} />
                        ))}
                      </span>
                    )}
                    {item.detail && (
                      <span className="shrink-0 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                        {item.detail}
                      </span>
                    )}
                  </>
                );

                if (isClickableFile && item.targetPath) {
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onOpenFile?.(item.targetPath!)}
                      title={`Open ${item.targetPath} in Code Explorer`}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] transition-colors hover:bg-teal-50/70 dark:hover:bg-teal-950/30"
                    >
                      {inner}
                    </button>
                  );
                }

                if (isClickableDeploy) {
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onOpenPreview?.()}
                      title="View Live Dev Server"
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] transition-colors hover:bg-emerald-50/70 dark:hover:bg-emerald-950/30"
                    >
                      {inner}
                    </button>
                  );
                }

                return (
                  <div
                    key={item.id}
                    className="flex items-center gap-2 px-3 py-1.5 text-[11px]"
                  >
                    {inner}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
