import type { ChatMessage, LocalLlmConfig } from "../types";

export class LocalLlmConnectionError extends Error {
  public readonly isLocalConnectionError = true;
  constructor(message: string) {
    super(message);
    this.name = "LocalLlmConnectionError";
  }
}

export async function testLocalLlmEndpoint(config: LocalLlmConfig): Promise<{
  ok: boolean;
  models: string[];
  message: string;
}> {
  const base = config.endpoint.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) {
    return { ok: false, models: [], message: "Endpoint must start with http:// or https://." };
  }
  try {
    const headers: Record<string, string> = {};
    if (config.apiKey?.trim()) {
      headers.Authorization = `Bearer ${config.apiKey.trim()}`;
    }
    const res = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      return {
        ok: false,
        models: [],
        message: `Local server responded with HTTP ${res.status}.`,
      };
    }
    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    const models = Array.isArray(json.data)
      ? json.data.map((m) => m.id).filter((id): id is string => Boolean(id))
      : [];
    return {
      ok: true,
      models,
      message: models.length
        ? `Connected. Found ${models.length} model(s).`
        : "Connected to local OpenAI-compatible server.",
    };
  } catch {
    return {
      ok: false,
      models: [],
      message:
        "Could not reach the local server from your browser. Ensure llama-server or Ollama is running with CORS enabled, or use an HTTPS tunnel if your browser blocks http://localhost from HTTPS.",
    };
  }
}

export async function streamLocalLlmChat(params: {
  config: LocalLlmConfig;
  messages: ChatMessage[];
  memories: string[];
  onDelta: (chunk: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const base = params.config.endpoint.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) {
    throw new LocalLlmConnectionError(
      "Local GGUF endpoint URL is invalid. Open Local GGUF & System to configure a valid http:// or https:// URL, or switch to Cloud AI.",
    );
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (params.config.apiKey?.trim()) {
    headers.Authorization = `Bearer ${params.config.apiKey.trim()}`;
  }

  const sysText = [
    "You are IGORA AI, created by Mashariq Allagosh Systems.",
    params.memories.length
      ? `Persistent memory:\n${params.memories.map((m, i) => `${i + 1}. ${m}`).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const payload = {
    model: params.config.modelName || "local-gguf-model",
    stream: true,
    messages: [
      { role: "system", content: sysText },
      ...params.messages.slice(-40).map((m) => ({ role: m.role, content: m.text })),
    ],
  };

  let res: Response;
  try {
    res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: params.signal,
    });
  } catch (err) {
    if ((err as Error)?.name === "AbortError") {
      throw err;
    }
    throw new LocalLlmConnectionError(
      `Could not reach the local GGUF server at ${base}. Start llama-server or Ollama locally with CORS enabled (or use an HTTPS tunnel if blocked by browser mixed-content rules), or switch back to Cloud AI below.`,
    );
  }

  if (!res.ok || !res.body) {
    throw new LocalLlmConnectionError(
      `Local GGUF server returned HTTP ${res.status}. Verify the server and model name in Local GGUF & System, or switch to Cloud AI.`,
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const dataStr = trimmed.slice(5).trim();
      if (dataStr === "[DONE]") continue;
      try {
        const parsed = JSON.parse(dataStr);
        const delta = parsed?.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta) {
          full += delta;
          params.onDelta(delta);
        }
      } catch {
        // ignore partial chunk
      }
    }
  }
  return full;
}
