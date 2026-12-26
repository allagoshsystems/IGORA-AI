export interface ParsedAgentTools {
  visibleText: string;
  terminalCommands: string[];
  fileWrites: Array<{ path: string; content: string }>;
  memorySaves: string[];
}

const TOOL_OPEN_TAGS = ["<run_terminal>", "<write_file", "<save_memory>"];
const MAX_TAG_LOOKAHEAD = 18;

/**
 * Streams visible assistant prose cleanly while hiding inline tool tags
 * (<run_terminal>, <write_file>, <save_memory>) from the live bubble.
 */
export function createAgentToolStreamFilter(onVisibleDelta: (chunk: string) => void) {
  let rawAll = "";
  let pending = "";
  let insideTag: null | "run_terminal" | "write_file" | "save_memory" = null;

  const findNextOpenIndex = (buf: string): { idx: number; kind: "run_terminal" | "write_file" | "save_memory" } | null => {
    let bestIdx = -1;
    let bestKind: "run_terminal" | "write_file" | "save_memory" | null = null;
    const checks: Array<{ needle: string; kind: "run_terminal" | "write_file" | "save_memory" }> = [
      { needle: "<run_terminal>", kind: "run_terminal" },
      { needle: "<write_file", kind: "write_file" },
      { needle: "<save_memory>", kind: "save_memory" },
    ];
    for (const c of checks) {
      const i = buf.toLowerCase().indexOf(c.needle);
      if (i !== -1 && (bestIdx === -1 || i < bestIdx)) {
        bestIdx = i;
        bestKind = c.kind;
      }
    }
    return bestIdx !== -1 && bestKind ? { idx: bestIdx, kind: bestKind } : null;
  };

  const processBuffer = (flushEnd = false) => {
    while (pending.length > 0) {
      if (insideTag) {
        const closeNeedle = `</${insideTag}>`;
        const closeIdx = pending.toLowerCase().indexOf(closeNeedle);
        if (closeIdx === -1) {
          if (flushEnd) pending = "";
          return;
        }
        pending = pending.slice(closeIdx + closeNeedle.length);
        insideTag = null;
        continue;
      }

      const found = findNextOpenIndex(pending);
      if (found) {
        if (found.idx > 0) {
          onVisibleDelta(pending.slice(0, found.idx));
        }
        pending = pending.slice(found.idx);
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
  const memorySaves: string[] = [];

  let visible = raw;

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

  // Extract <save_memory>...</save_memory>
  visible = visible.replace(/<save_memory>([\s\S]*?)<\/save_memory>/gi, (_m, note: string) => {
    const clean = String(note || "").trim();
    if (clean) memorySaves.push(clean);
    return "";
  });

  return {
    visibleText: visible.trim(),
    terminalCommands: terminalCommands.slice(0, 3),
    fileWrites: fileWrites.slice(0, 3),
    memorySaves: memorySaves.slice(0, 3),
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
