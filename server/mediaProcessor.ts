import fsp from "fs/promises";
import os from "os";
import path from "path";
import crypto from "crypto";
import { spawnSync } from "child_process";

export interface ExtractedVideoMedia {
  framesBase64Jpeg: string[];
  summary: string;
}

export async function extractMp4Keyframes(
  base64Data: string,
  fileName: string,
  maxFrames = 4,
): Promise<ExtractedVideoMedia> {
  const workDir = path.join(os.tmpdir(), `igora-vid-${crypto.randomBytes(6).toString("hex")}`);
  await fsp.mkdir(workDir, { recursive: true });

  const ext = path.extname(fileName || ".mp4").replace(/[^a-zA-Z0-9.]/g, "") || ".mp4";
  const inputPath = path.join(workDir, `input${ext}`);

  try {
    const buf = Buffer.from(base64Data, "base64");
    await fsp.writeFile(inputPath, buf);

    // Probe video metadata safely via ffprobe (no shell)
    let durationSec = 0;
    let width = 0;
    let height = 0;
    let codec = "";

    const probe = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=codec_name,width,height:format=duration",
        "-of",
        "json",
        inputPath,
      ],
      { encoding: "utf8", timeout: 8000 },
    );

    if (probe.status === 0 && probe.stdout) {
      try {
        const meta = JSON.parse(probe.stdout);
        const stream = meta?.streams?.[0];
        if (stream) {
          width = Number(stream.width || 0);
          height = Number(stream.height || 0);
          codec = String(stream.codec_name || "");
        }
        durationSec = Number(meta?.format?.duration || 0);
      } catch {
        // ignore probe parse failure
      }
    }

    // Pick evenly spaced timestamps or 1fps cap for short clips
    const safeDuration = Number.isFinite(durationSec) && durationSec > 0.2 ? durationSec : 4;
    const fpsFilter = Math.max(0.1, Math.min(2, maxFrames / safeDuration)).toFixed(3);
    const outPattern = path.join(workDir, "frame_%02d.jpg");

    const ff = spawnSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        inputPath,
        "-vf",
        `fps=${fpsFilter},scale=512:-2`,
        "-frames:v",
        String(maxFrames),
        "-q:v",
        "4",
        outPattern,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );

    if (ff.status !== 0) {
      // Fallback: grab single first frame
      spawnSync(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          inputPath,
          "-frames:v",
          "1",
          "-vf",
          "scale=512:-2",
          "-q:v",
          "4",
          path.join(workDir, "frame_01.jpg"),
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
    }

    const files = (await fsp.readdir(workDir))
      .filter((f) => f.startsWith("frame_") && f.endsWith(".jpg"))
      .sort()
      .slice(0, maxFrames);

    const framesBase64Jpeg: string[] = [];
    for (const f of files) {
      const frameBuf = await fsp.readFile(path.join(workDir, f));
      framesBase64Jpeg.push(frameBuf.toString("base64"));
    }

    const details = [
      fileName,
      durationSec > 0 ? `${durationSec.toFixed(1)}s` : "",
      width && height ? `${width}x${height}` : "",
      codec ? codec.toUpperCase() : "",
      `${framesBase64Jpeg.length} extracted keyframe(s)`,
    ]
      .filter(Boolean)
      .join(", ");

    return {
      framesBase64Jpeg,
      summary: `MP4/Video attachment (${details})`,
    };
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
