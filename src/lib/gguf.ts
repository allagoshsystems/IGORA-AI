import type { GgufInspectionResult } from "../types";

// GGUF value type IDs per ggml specification
const GGUF_TYPE = {
  UINT8: 0,
  INT8: 1,
  UINT16: 2,
  INT16: 3,
  UINT32: 4,
  INT32: 5,
  FLOAT32: 6,
  BOOL: 7,
  STRING: 8,
  ARRAY: 9,
  UINT64: 10,
  INT64: 11,
  FLOAT64: 12,
} as const;

class BinaryReader {
  private view: DataView;
  private bytes: Uint8Array;
  public offset = 0;
  private decoder = new TextDecoder("utf-8", { fatal: false });

  constructor(buffer: ArrayBuffer) {
    this.view = new DataView(buffer);
    this.bytes = new Uint8Array(buffer);
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  readUint8(): number {
    if (this.remaining < 1) throw new Error("EOF");
    const v = this.view.getUint8(this.offset);
    this.offset += 1;
    return v;
  }

  readUint16(): number {
    if (this.remaining < 2) throw new Error("EOF");
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  readUint32(): number {
    if (this.remaining < 4) throw new Error("EOF");
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  readUint64(): bigint {
    if (this.remaining < 8) throw new Error("EOF");
    const lo = BigInt(this.view.getUint32(this.offset, true));
    const hi = BigInt(this.view.getUint32(this.offset + 4, true));
    this.offset += 8;
    return (hi << 32n) | lo;
  }

  readString(maxLen = 4096): string {
    const len = Number(this.readUint64());
    if (len < 0 || len > this.remaining) throw new Error("EOF");
    const slice = this.bytes.subarray(this.offset, this.offset + Math.min(len, maxLen));
    this.offset += len;
    return this.decoder.decode(slice);
  }

  skipBytes(n: number) {
    if (n < 0 || n > this.remaining) throw new Error("EOF");
    this.offset += n;
  }

  readScalar(typeId: number): string | number | boolean | null {
    switch (typeId) {
      case GGUF_TYPE.UINT8:
      case GGUF_TYPE.INT8:
        return this.readUint8();
      case GGUF_TYPE.UINT16:
      case GGUF_TYPE.INT16:
        return this.readUint16();
      case GGUF_TYPE.UINT32:
      case GGUF_TYPE.INT32:
        return this.readUint32();
      case GGUF_TYPE.FLOAT32: {
        if (this.remaining < 4) throw new Error("EOF");
        const v = this.view.getFloat32(this.offset, true);
        this.offset += 4;
        return v;
      }
      case GGUF_TYPE.BOOL:
        return this.readUint8() !== 0;
      case GGUF_TYPE.STRING:
        return this.readString();
      case GGUF_TYPE.UINT64:
      case GGUF_TYPE.INT64:
        return Number(this.readUint64());
      case GGUF_TYPE.FLOAT64: {
        if (this.remaining < 8) throw new Error("EOF");
        const v = this.view.getFloat64(this.offset, true);
        this.offset += 8;
        return v;
      }
      case GGUF_TYPE.ARRAY: {
        const elemType = this.readUint32();
        const count = Number(this.readUint64());
        if (count > 200_000) throw new Error("EOF"); // huge vocab array — stop scanning cleanly
        for (let i = 0; i < count; i++) {
          this.readScalar(elemType);
        }
        return null;
      }
      default:
        throw new Error("UNKNOWN_TYPE");
    }
  }
}

function detectQuantHint(fileName: string): string | undefined {
  const match = fileName.match(/\b(Q[2-8]_[A-Z0-9_]+|IQ[1-4]_[A-Z0-9_]+|F16|BF16|F32|Q8_0)\b/i);
  return match ? match[1].toUpperCase() : undefined;
}

/**
 * Parses only the first 256 KB slice of a local .gguf file so even 40GB+ models
 * inspect instantaneously in browser memory without crashing.
 */
export async function inspectGgufFile(file: File): Promise<GgufInspectionResult> {
  const slice = file.slice(0, 262_144);
  const buffer = await slice.arrayBuffer();
  const quantizationHint = detectQuantHint(file.name);

  if (buffer.byteLength < 24) {
    return {
      fileName: file.name,
      fileSizeBytes: file.size,
      magic: "",
      valid: false,
      quantizationHint,
      error: "File is too small to contain a valid GGUF header.",
    };
  }

  const reader = new BinaryReader(buffer);
  const magicBytes = new Uint8Array(buffer, 0, 4);
  const magic = new TextDecoder("ascii").decode(magicBytes);
  reader.skipBytes(4);

  if (magic !== "GGUF") {
    return {
      fileName: file.name,
      fileSizeBytes: file.size,
      magic,
      valid: false,
      quantizationHint,
      error: `Expected GGUF header bytes, found "${magic || "unknown"}".`,
    };
  }

  const version = reader.readUint32();
  const tensorCount = reader.readUint64().toString();
  const kvCountBig = reader.readUint64();
  const kvCount = kvCountBig.toString();

  let architecture: string | undefined;
  let modelName: string | undefined;
  let contextLength: number | undefined;

  // Read metadata keys safely until buffer ends or a giant tokenizer array appears
  const scanLimit = Math.min(Number(kvCountBig), 64);
  try {
    for (let i = 0; i < scanLimit; i++) {
      const key = reader.readString(256);
      const valueType = reader.readUint32();
      const val = reader.readScalar(valueType);
      if (key === "general.architecture" && typeof val === "string") {
        architecture = val;
      } else if (key === "general.name" && typeof val === "string") {
        modelName = val;
      } else if (key.endsWith(".context_length") && typeof val === "number") {
        contextLength = val;
      }
    }
  } catch {
    // Expected if metadata header exceeds the 256 KB preview slice
  }

  return {
    fileName: file.name,
    fileSizeBytes: file.size,
    magic,
    valid: true,
    version,
    tensorCount,
    kvCount,
    architecture,
    modelName,
    contextLength,
    quantizationHint,
  };
}
