import React, { useRef, useState } from "react";
import { Download, Image as ImageIcon, Trash2, Upload, X } from "lucide-react";
import type { GeneratedImageItem } from "../types";
import { createId, formatClientFetchError } from "../lib/storage";
import { apiUrl, STATIC_PAGES_405_HELP } from "../lib/apiBase";

interface ImageStudioProps {
  images: GeneratedImageItem[];
  onAddImage: (img: GeneratedImageItem) => void;
  onDeleteImage: (id: string) => void;
  onClearImages: () => void;
}

const RATIOS = ["1:1", "16:9", "4:3", "3:4", "9:16"];

export function ImageStudio({
  images,
  onAddImage,
  onDeleteImage,
  onClearImages,
}: ImageStudioProps) {
  const [prompt, setPrompt] = useState("");
  const [aspectRatio, setAspectRatio] = useState("1:1");
  const [refImage, setRefImage] = useState<{ name: string; mimeType: string; data: string; preview: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const handleUploadRef = (file?: File) => {
    if (!file || !file.type.startsWith("image/")) return;
    if (file.size > 10 * 1024 * 1024) {
      setError("Reference image must be under 10 MB.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || "");
      const idx = url.indexOf(",");
      if (idx < 0) return;
      setRefImage({
        name: file.name,
        mimeType: file.type,
        data: url.slice(idx + 1),
        preview: url,
      });
    };
    reader.readAsDataURL(file);
  };

  const handleGenerate = async () => {
    if (!prompt.trim()) {
      setError("Enter a visual description to generate an image.");
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const res = await fetch(apiUrl("/api/image"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: prompt.trim(),
          aspectRatio,
          sourceImage: refImage
            ? { mimeType: refImage.mimeType, data: refImage.data }
            : undefined,
        }),
      });
      if (res.status === 405) throw new Error(STATIC_PAGES_405_HELP);
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || "Image generation failed.");
      }
      onAddImage({
        id: createId("img"),
        prompt: prompt.trim(),
        aspectRatio,
        dataUrl: data.dataUrl,
        createdAt: Date.now(),
      });
      setPrompt("");
    } catch (err) {
      setError(formatClientFetchError(err, "Could not generate image."));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto bg-[#F6F7F9] p-5 sm:p-8 dark:bg-[#0B0F14]">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-display text-2xl font-semibold text-slate-900 dark:text-white">
              Image Studio
            </h1>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Create images from natural prompts or upload a photo to edit it.
            </p>
          </div>
          {images.length > 0 && (
            <button
              onClick={onClearImages}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clean Image Cache ({images.length})
            </button>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#10161D]">
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={3}
            placeholder="Architectural photography of a modern sunlit glass workspace over a calm fjord, minimalist industrial aesthetic..."
            className="w-full rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-900 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-[#0B0F14] dark:text-slate-100"
          />

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-900">
                {RATIOS.map((r) => (
                  <button
                    key={r}
                    onClick={() => setAspectRatio(r)}
                    className={`rounded-md px-2.5 py-1 text-xs font-mono font-medium ${
                      aspectRatio === r
                        ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white"
                        : "text-slate-600 dark:text-slate-400"
                    }`}
                  >
                    {r}
                  </button>
                ))}
              </div>

              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                onChange={(e) => handleUploadRef(e.target.files?.[0])}
                className="hidden"
              />
              <button
                onClick={() => fileRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <Upload className="h-3.5 w-3.5" />
                {refImage ? "Change Reference" : "Reference Image"}
              </button>
              {refImage && (
                <div className="flex items-center gap-1.5 rounded-md bg-slate-100 px-2 py-1 text-xs dark:bg-slate-800">
                  <img
                    src={refImage.preview}
                    alt="Reference"
                    className="h-5 w-5 rounded object-cover"
                  />
                  <span className="max-w-[120px] truncate">{refImage.name}</span>
                  <button onClick={() => setRefImage(null)} className="text-slate-500 hover:text-slate-900">
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}
            </div>

            <button
              disabled={loading}
              onClick={handleGenerate}
              className="rounded-lg bg-teal-600 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-teal-700 disabled:opacity-50 whitespace-nowrap"
            >
              {loading ? "Generating..." : refImage ? "Edit Image" : "Generate Image"}
            </button>
          </div>

          {error && (
            <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs leading-relaxed text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
              {error}
            </div>
          )}
        </div>

        {images.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 py-16 text-center dark:border-slate-700">
            <ImageIcon className="h-8 w-8 text-slate-400" />
            <p className="mt-3 text-sm font-medium text-slate-700 dark:text-slate-300">
              No generated images yet
            </p>
            <p className="mt-1 max-w-sm text-xs text-slate-500 dark:text-slate-400">
              Images require a billing-enabled Gemini API key in Settings &gt; Secrets. Generated
              assets save locally here and can be cleaned anytime.
            </p>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {images.map((item) => (
              <div
                key={item.id}
                className="flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#10161D]"
              >
                <div className="aspect-square w-full overflow-hidden bg-slate-100 dark:bg-slate-900">
                  <img
                    src={item.dataUrl}
                    alt={item.prompt}
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover"
                  />
                </div>
                <div className="flex flex-1 flex-col justify-between p-3.5">
                  <p className="line-clamp-2 text-xs text-slate-700 dark:text-slate-300">
                    {item.prompt}
                  </p>
                  <div className="mt-3 flex items-center justify-between text-xs text-slate-500">
                    <span className="font-mono">{item.aspectRatio}</span>
                    <div className="flex items-center gap-2">
                      <a
                        href={item.dataUrl}
                        download={`igora-${item.id}.png`}
                        className="inline-flex items-center gap-1 text-teal-700 hover:underline dark:text-teal-400"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Save
                      </a>
                      <button
                        onClick={() => onDeleteImage(item.id)}
                        className="text-slate-400 hover:text-red-600"
                        aria-label="Delete image"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
