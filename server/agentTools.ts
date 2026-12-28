export type AgentToolKind =
  | "run_terminal"
  | "write_file"
  | "read_file"
  | "mkdir"
  | "todo"
  | "todo_done"
  | "deploy_dev_server"
  | "save_memory"
  | "web_search";

export interface ParsedAgentTools {
  visibleText: string;
  terminalCommands: string[];
  fileWrites: Array<{ path: string; content: string }>;
  fileReads: string[];
  foldersToCreate: string[];
  todos: string[];
  todosCompleted: string[];
  memorySaves: string[];
  webSearches: string[];
  deployRequested: boolean;
  deployNote?: string;
}

const TOOL_OPEN_TAGS = [
  "<run_terminal>",
  "<write_file",
  "<read_file>",
  "<mkdir>",
  "<todo>",
  "<todo_done>",
  "<deploy_dev_server>",
  "<deploy_dev_server/>",
  "<save_memory>",
  "<web_search>",
];
const MAX_TAG_LOOKAHEAD = 22;

export function parseTodoItemsFromText(raw: string): string[] {
  return String(raw || "")
    .split(/\r?\n|\|/)
    .map((line) =>
      line
        .replace(/^[-*•\d.)\[\]xX\s]+/, "")
        .trim()
        .slice(0, 90),
    )
    .filter((s) => s.length >= 2)
    .slice(0, 8);
}

/**
 * Streams visible assistant prose cleanly while hiding inline tool tags
 * (<run_terminal>, <write_file>, <read_file>, <mkdir>, <todo>, <todo_done>, <deploy_dev_server>, <save_memory>, <web_search>)
 * from the live bubble and firing callbacks immediately as tags open and close.
 */
export function createAgentToolStreamFilter(
  onVisibleDelta: (chunk: string) => void,
  onToolStart?: (kind: AgentToolKind) => void,
  onToolComplete?: (kind: AgentToolKind, innerText: string) => void,
) {
  let rawAll = "";
  let pending = "";
  let insideTag: null | AgentToolKind = null;
  let activeTagBuffer = "";

  const findNextOpenIndex = (buf: string): { idx: number; kind: AgentToolKind; selfClosingLen?: number } | null => {
    const lower = buf.toLowerCase();
    let bestIdx = -1;
    let bestKind: AgentToolKind | null = null;
    let bestSelfClosingLen: number | undefined;
    const checks: Array<{ needle: string; kind: AgentToolKind; selfClosing?: boolean }> = [
      { needle: "<run_terminal>", kind: "run_terminal" },
      { needle: "<write_file", kind: "write_file" },
      { needle: "<read_file>", kind: "read_file" },
      { needle: "<mkdir>", kind: "mkdir" },
      { needle: "<todo>", kind: "todo" },
      { needle: "<todo_done>", kind: "todo_done" },
      { needle: "<deploy_dev_server/>", kind: "deploy_dev_server", selfClosing: true },
      { needle: "<deploy_dev_server />", kind: "deploy_dev_server", selfClosing: true },
      { needle: "<deploy_dev_server>", kind: "deploy_dev_server" },
      { needle: "<save_memory>", kind: "save_memory" },
      { needle: "<web_search>", kind: "web_search" },
    ];
    for (const c of checks) {
      const i = lower.indexOf(c.needle);
      if (i !== -1 && (bestIdx === -1 || i < bestIdx)) {
        bestIdx = i;
        bestKind = c.kind;
        bestSelfClosingLen = c.selfClosing ? c.needle.length : undefined;
      }
    }
    return bestIdx !== -1 && bestKind
      ? { idx: bestIdx, kind: bestKind, selfClosingLen: bestSelfClosingLen }
      : null;
  };

  const processBuffer = (flushEnd = false) => {
    while (pending.length > 0) {
      if (insideTag) {
        const closeNeedle = `</${insideTag}>`;
        const closeIdx = pending.toLowerCase().indexOf(closeNeedle);
        if (closeIdx === -1) {
          if (flushEnd) {
            activeTagBuffer = "";
            pending = "";
          } else {
            // Keep tail so closing tag split across chunks still matches
            const keep = Math.max(0, pending.length - closeNeedle.length);
            if (keep > 0) {
              activeTagBuffer += pending.slice(0, keep);
              pending = pending.slice(keep);
            }
          }
          return;
        }
        const rawBlock = activeTagBuffer + pending.slice(0, closeIdx);
        const gtIdx = rawBlock.indexOf(">");
        const inner = gtIdx !== -1 ? rawBlock.slice(gtIdx + 1) : rawBlock;
        onToolComplete?.(insideTag, inner);
        activeTagBuffer = "";
        pending = pending.slice(closeIdx + closeNeedle.length);
        insideTag = null;
        continue;
      }

      const found = findNextOpenIndex(pending);
      if (found) {
        if (found.idx > 0) {
          onVisibleDelta(pending.slice(0, found.idx));
        }
        onToolStart?.(found.kind);
        if (found.selfClosingLen) {
          onToolComplete?.(found.kind, "");
          pending = pending.slice(found.idx + found.selfClosingLen);
          continue;
        }
        pending = pending.slice(found.idx);
        activeTagBuffer = "";
        insideTag = found.kind;
        continue;
      }

      if (flushEnd) {
        onVisibleDelta(pending);
        pending = "";
        return;
      }

      // Keep a tiny tail in case a tag boundary spans two chunks
      const lastLt = pending.lastIndexOf("<");
      if (lastLt !== -1 && pending.length - lastLt < MAX_TAG_LOOKAHEAD) {
        const tail = pending.slice(lastLt).toLowerCase();
        const maybePrefix = TOOL_OPEN_TAGS.some((t) => t.startsWith(tail));
        if (maybePrefix) {
          if (lastLt > 0) {
            onVisibleDelta(pending.slice(0, lastLt));
            pending = pending.slice(lastLt);
          }
          return;
        }
      }

      onVisibleDelta(pending);
      pending = "";
      return;
    }
  };

  return {
    push(chunk: string) {
      rawAll += chunk;
      pending += chunk;
      processBuffer(false);
    },
    flush(): ParsedAgentTools {
      processBuffer(true);
      return parseAgentToolCalls(rawAll);
    },
  };
}

export function parseAgentToolCalls(raw: string): ParsedAgentTools {
  const terminalCommands: string[] = [];
  const fileWrites: Array<{ path: string; content: string }> = [];
  const fileReads: string[] = [];
  const foldersToCreate: string[] = [];
  const todos: string[] = [];
  const todosCompleted: string[] = [];
  const memorySaves: string[] = [];
  const webSearches: string[] = [];
  let deployRequested = false;
  let deployNote: string | undefined;

  let visible = raw;

  // Extract <todo>step 1 | step 2 | ...</todo>
  visible = visible.replace(/<todo>([\s\S]*?)<\/todo>/gi, (_m, body: string) => {
    for (const item of parseTodoItemsFromText(body)) {
      if (!todos.includes(item)) todos.push(item);
    }
    return "";
  });

  // Extract <todo_done>...</todo_done>
  visible = visible.replace(/<todo_done>([\s\S]*?)<\/todo_done>/gi, (_m, body: string) => {
    for (const item of parseTodoItemsFromText(body)) {
      if (!todosCompleted.includes(item)) todosCompleted.push(item);
    }
    return "";
  });

  // Extract <read_file>...</read_file>
  visible = visible.replace(/<read_file>([\s\S]*?)<\/read_file>/gi, (_m, filePath: string) => {
    const cleanPath = String(filePath || "")
      .trim()
      .replace(/^["'`]+|["'`]+$/g, "")
      .split(/\r?\n/)[0]
      ?.trim();
    if (cleanPath && !fileReads.includes(cleanPath)) fileReads.push(cleanPath);
    return "";
  });

  // Extract <mkdir>...</mkdir>
  visible = visible.replace(/<mkdir>([\s\S]*?)<\/mkdir>/gi, (_m, dirPath: string) => {
    const cleanDir = String(dirPath || "")
      .trim()
      .replace(/^["'`]+|["'`]+$/g, "")
      .split(/\r?\n/)[0]
      ?.trim();
    if (cleanDir) foldersToCreate.push(cleanDir);
    return "";
  });

  // Extract <write_file path="...">...</write_file>
  visible = visible.replace(
    /<write_file\s+[^>]*path=["']([^"']+)["'][^>]*>([\s\S]*?)<\/write_file>/gi,
    (_m, filePath: string, content: string) => {
      const cleanPath = String(filePath || "").trim();
      if (cleanPath) {
        fileWrites.push({ path: cleanPath, content: String(content || "").replace(/^\r?\n/, "") });
      }
      return "";
    },
  );

  // Extract <run_terminal>...</run_terminal>
  visible = visible.replace(/<run_terminal>([\s\S]*?)<\/run_terminal>/gi, (_m, cmd: string) => {
    const cleanCmd = String(cmd || "")
      .trim()
      .replace(/^`+|`+$/g, "")
      .split(/\r?\n/)[0]
      ?.trim();
    if (cleanCmd) terminalCommands.push(cleanCmd);
    return "";
  });

  // Extract <web_search>...</web_search>
  visible = visible.replace(/<web_search>([\s\S]*?)<\/web_search>/gi, (_m, query: string) => {
    const cleanQuery = String(query || "")
      .trim()
      .replace(/^["'`]+|["'`]+$/g, "")
      .replace(/\s+/g, " ")
      .slice(0, 180);
    if (cleanQuery) webSearches.push(cleanQuery);
    return "";
  });

  // Extract <deploy_dev_server>...</deploy_dev_server> or <deploy_dev_server />
  visible = visible.replace(
    /<deploy_dev_server\s*\/>|<deploy_dev_server>([\s\S]*?)<\/deploy_dev_server>/gi,
    (_m, note?: string) => {
      deployRequested = true;
      if (note && note.trim()) deployNote = note.trim().slice(0, 140);
      return "";
    },
  );

  // Extract <save_memory>...</save_memory>
  visible = visible.replace(/<save_memory>([\s\S]*?)<\/save_memory>/gi, (_m, note: string) => {
    const clean = String(note || "").trim();
    if (clean) memorySaves.push(clean);
    return "";
  });

  return {
    visibleText: visible.trim(),
    terminalCommands: terminalCommands.slice(0, 4),
    fileWrites: fileWrites.slice(0, 10),
    fileReads: fileReads.slice(0, 6),
    foldersToCreate: foldersToCreate.slice(0, 8),
    todos: todos.slice(0, 8),
    todosCompleted: todosCompleted.slice(0, 8),
    memorySaves: memorySaves.slice(0, 3),
    webSearches: webSearches.slice(0, 2),
    deployRequested,
    deployNote,
  };
}

/**
 * Detects if a user explicitly asked to remember / store data or library info.
 */
export function extractExplicitRememberRequest(userText: string): string | null {
  const trimmed = userText.trim();
  if (!trimmed || trimmed.length > 600) return null;
  const match = trimmed.match(
    /^(?:please\s+)?(?:remember(?:\s+that)?|save\s+(?:this\s+)?to\s+(?:my\s+)?(?:memory|library|data)|don'?t\s+forget(?:\s+that)?|store\s+(?:this\s+)?(?:in\s+)?(?:memory|library))\s*[:,-]?\s*(.+)$/i,
  );
  if (match && match[1] && match[1].trim().length >= 4) {
    return match[1].trim();
  }
  return null;
}

/**
 * Classifies whether an App Builder message is conversational (e.g. "thank you", "explain this",
 * "hi", "what did you change?") versus an instruction to build/modify the app code.
 */
export function isConversationalBuilderMessage(prompt: string, hasExistingCode: boolean): boolean {
  const clean = prompt.trim();
  const lower = clean.toLowerCase().replace(/[!.,?]+$/g, "").trim();
  if (!lower) return true;

  // Explicit gratitude, greetings, short acknowledgments (multi-language)
  const conversationalExact =
    /^(thanks?|thank\s+you(?:\s+(?:so\s+much|very\s+much|a\s+lot|bro|mate|igora|ai))?|thx|ty|tysm|appreciated|cheers|ok|okay|got\s+it|cool|nice|awesome|great|perfect|good\s+job|well\s+done|love\s+it|looks\s+great|looks\s+good|amazing|hi|hello|hey|yo|good\s+(?:morning|afternoon|evening)|hola|gracias|muchas\s+gracias|merci|danke|arigato|shukran|شكرا|شكرًا|جزاك\s+الله\s+خير|السلام\s+عليكم|مرحبا)$/i;
  if (conversationalExact.test(lower)) {
    return true;
  }

  // Action/build verbs strongly indicate code generation or modification
  const buildActionRegex =
    /\b(build|create|make|generate|design|code|implement|add|change|update|modify|edit|fix|debug|refactor|redesign|improve|enhance|upgrade|style|restyle|remove|delete|replace|convert|turn\s+into|switch\s+to|dark\s+mode|light\s+mode|responsive|button|navbar|header|footer|sidebar|form|input|modal|chart|graph|table|dashboard|landing\s+page|calculator|timer|game|todo|tracker|portfolio|website|app|page|component|animation|color|font|layout|grid|search\s+bar|filter|export|save|login|signup)\b/i;

  if (buildActionRegex.test(lower)) {
    // Unless it's clearly a pure explanation question like "how does the button work?"
    const pureQuestion =
      /^(?:can\s+you\s+)?(?:explain|describe|tell\s+me|what\s+(?:is|are|does|did)|how\s+(?:does|do|did)|why\s+(?:does|did))\b/i.test(
        lower,
      ) && !/\b(add|change|fix|update|make|build|create|redesign|modify|remove)\b/i.test(lower);
    return pureQuestion;
  }

  // If the user already has an app and asks a short question or sends a short chat remark
  if (hasExistingCode && clean.length < 160) {
    if (
      clean.endsWith("?") ||
      /^(?:thank|thanks|nice|great|awesome|cool|wow|explain|what|how|why|who|can\s+you\s+explain|tell\s+me|hi|hello|hey)\b/i.test(
        lower,
      )
    ) {
      return true;
    }
  }

  return false;
}

export function extractCleanHtmlDocument(raw: string, fallbackTitle: string): string {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:html)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  const htmlMatch =
    cleaned.match(/<!doctype\s+html[\s\S]*<\/html>/i) ||
    cleaned.match(/<html[\s\S]*<\/html>/i);

  if (htmlMatch) return htmlMatch[0].trim();

  // Handle truncated HTML where </html> got cut off near max_tokens
  const openIdx = cleaned.search(/<!doctype\s+html|<html[\s>]/i);
  if (openIdx !== -1) {
    let partial = cleaned.slice(openIdx).trim();
    if (!/<\/body>/i.test(partial)) partial += "\n</body>";
    if (!/<\/html>/i.test(partial)) partial += "\n</html>";
    return partial;
  }

  const safeTitle = fallbackTitle.slice(0, 48).replace(/[<>&"]/g, "") || "IGORA App";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <script src="https://cdn.tailwindcss.com"></script>
  <title>${safeTitle}</title>
</head>
<body class="bg-slate-50 text-slate-900 min-h-screen p-6">
${cleaned}
</body>
</html>`;
}
