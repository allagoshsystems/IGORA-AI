import type { TtsEngine, TtsVoice } from "../types";
import { apiUrl } from "./apiBase";

let activeAudioEl: HTMLAudioElement | null = null;
let activeAbort: AbortController | null = null;

export function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " Code block omitted. ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#*_>~-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 3500);
}

export function stopSpeaking() {
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
  if (activeAudioEl) {
    activeAudioEl.pause();
    activeAudioEl.src = "";
    activeAudioEl = null;
  }
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
}

export async function speakText(options: {
  text: string;
  engine: TtsEngine;
  voice: TtsVoice;
  onStart?: () => void;
  onEnd?: () => void;
  onError?: (msg: string) => void;
}): Promise<void> {
  stopSpeaking();
  const clean = stripMarkdownForSpeech(options.text);
  if (!clean) {
    options.onEnd?.();
    return;
  }

  if (options.engine === "browser") {
    speakWithBrowser(clean, options.onStart, options.onEnd, options.onError);
    return;
  }

  const controller = new AbortController();
  activeAbort = controller;

  try {
    const res = await fetch(apiUrl("/api/tts"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: clean, voice: options.voice }),
      signal: controller.signal,
    });

    if (!res.ok) {
      // Gracefully fall back to browser speech if server TTS is unavailable
      speakWithBrowser(clean, options.onStart, options.onEnd, options.onError);
      return;
    }

    const data = (await res.json()) as { audioDataUrl?: string };
    if (!data.audioDataUrl) {
      speakWithBrowser(clean, options.onStart, options.onEnd, options.onError);
      return;
    }

    const audio = new Audio(data.audioDataUrl);
    activeAudioEl = audio;
    audio.onended = () => {
      activeAudioEl = null;
      options.onEnd?.();
    };
    audio.onerror = () => {
      activeAudioEl = null;
      options.onError?.("Could not play synthesized audio.");
      options.onEnd?.();
    };
    options.onStart?.();
    await audio.play();
  } catch (err) {
    if ((err as Error)?.name === "AbortError") {
      options.onEnd?.();
      return;
    }
    speakWithBrowser(clean, options.onStart, options.onEnd, options.onError);
  } finally {
    if (activeAbort === controller) {
      activeAbort = null;
    }
  }
}

function speakWithBrowser(
  text: string,
  onStart?: () => void,
  onEnd?: () => void,
  onError?: (msg: string) => void,
) {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) {
    onError?.("Speech synthesis is not supported in this browser.");
    onEnd?.();
    return;
  }
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 1.02;
  utterance.pitch = 1;
  utterance.onstart = () => onStart?.();
  utterance.onend = () => onEnd?.();
  utterance.onerror = () => onEnd?.();
  window.speechSynthesis.speak(utterance);
}

export function isSpeechRecognitionSupported(): boolean {
  if (typeof window === "undefined") return false;
  const w = window as unknown as Record<string, unknown>;
  return Boolean(w.SpeechRecognition || w.webkitSpeechRecognition);
}

export function startDictation(options: {
  onTranscript: (text: string) => void;
  onEnd?: () => void;
  onError?: (msg: string) => void;
}): (() => void) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as Record<string, any>;
  const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
  if (!Ctor) {
    options.onError?.("Voice dictation is not supported in this browser.");
    return null;
  }
  const recognition = new Ctor();
  recognition.lang = "en-US";
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;

  recognition.onresult = (event: any) => {
    const transcript = event?.results?.[0]?.[0]?.transcript;
    if (typeof transcript === "string" && transcript.trim()) {
      options.onTranscript(transcript.trim());
    }
  };
  recognition.onerror = () => {
    options.onError?.("Microphone capture stopped or permission denied.");
    options.onEnd?.();
  };
  recognition.onend = () => options.onEnd?.();

  try {
    recognition.start();
  } catch {
    options.onError?.("Could not start microphone.");
    return null;
  }

  return () => {
    try {
      recognition.stop();
    } catch {
      // ignore stop errors
    }
  };
}
