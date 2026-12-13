import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { UserInput } from "@earendil-works/pi-durable";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";

export const SUPPORTED_VISION_MIMES = new Set<string>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES_PER_MESSAGE = 8;
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_EXTRACTED_TEXT_CHARS = 12_000;
export const MAX_IMAGE_DIMENSION = 2048;
export const MAX_USER_TEXT_CHARS = 16_384;
const MAX_PDF_PAGES = 100;

export interface MediaProcessorDeps {
  runner?: CommandRunner;
  which?: (bin: string) => string | null;
}

const TEXT_EXTENSIONS = new Set<string>([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".csv",
  ".tsv",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".log",
  ".diff",
  ".patch",
  ".svg",
]);

const TEXT_MIMES = new Set<string>([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-javascript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/sql",
  "application/x-sh",
  "application/x-shellscript",
  "image/svg+xml",
]);

const CONVERTIBLE_IMAGE_EXTENSIONS = new Set<string>([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".heic",
  ".heif",
  ".bmp",
  ".tif",
  ".tiff",
]);

const CONVERTIBLE_IMAGE_MIMES = new Set<string>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/bmp",
  "image/tiff",
]);

const RICH_DOC_EXTENSIONS = new Set<string>([".docx", ".doc", ".rtf", ".odt", ".webarchive"]);

const RICH_DOC_MIMES = new Set<string>([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/msword",
  "application/rtf",
  "text/rtf",
  "application/vnd.oasis.opendocument.text",
]);

const JXA_EXTRACT_PDF_TEXT = `
function run(argv) {
  ObjC.import("Foundation");
  ObjC.import("PDFKit");
  const filePath = argv[0];
  const maxPages = Number(argv[1]) || 100;
  const maxChars = Number(argv[2]) || 12000;
  const url = $.NSURL.fileURLWithPath(filePath);
  const doc = $.PDFDocument.alloc.initWithURL(url);
  if (!doc || doc.isNil()) {
    throw new Error("Could not open PDF document");
  }
  const pageCount = Number(doc.pageCount);
  const limit = Math.min(pageCount, maxPages);
  const parts = [];
  let total = 0;
  for (let i = 0; i < limit; i++) {
    const page = doc.pageAtIndex(i);
    if (!page || page.isNil()) continue;
    const raw = page.string;
    const text = raw && !raw.isNil() ? String(ObjC.unwrap(raw)) : "";
    if (text.trim()) {
      parts.push(text.trim());
      total += text.length;
      if (total >= maxChars + 512) break;
    }
  }
  return JSON.stringify({ pageCount, text: parts.join("\\n\\n") });
}
`;

export function isSupportedVisionMime(mime: string): boolean {
  return SUPPORTED_VISION_MIMES.has(mime.toLowerCase());
}

/** Sniffs image MIME type from magic bytes; returns null if unrecognized. */
export function detectImageMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // GIF: GIF87a or GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  // TIFF: II*\0 or MM\0*
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  ) {
    return "image/tiff";
  }
  // HEIC / HEIF: ISO BMFF 'ftyp' box
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
    if (
      brand === "heic" ||
      brand === "heix" ||
      brand === "hevc" ||
      brand === "hevx" ||
      brand === "mif1" ||
      brand === "msf1"
    ) {
      return "image/heic";
    }
  }
  return null;
}

export function isImageDocument(filename?: string, mimeType?: string): boolean {
  const mime = mimeType?.toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime === "image/svg+xml") return false;
  if (CONVERTIBLE_IMAGE_MIMES.has(mime)) return true;
  const ext = filename ? extname(filename).toLowerCase() : "";
  return CONVERTIBLE_IMAGE_EXTENSIONS.has(ext);
}

export function isAudioDocument(filename?: string, mimeType?: string): boolean {
  const mime = mimeType?.toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime.startsWith("audio/")) return true;
  const ext = filename ? extname(filename).toLowerCase() : "";
  return [".ogg", ".oga", ".mp3", ".m4a", ".wav", ".flac", ".aac", ".opus"].includes(ext);
}

function isPdfDocument(bytes: Uint8Array, filename?: string, mimeType?: string): boolean {
  const mime = mimeType?.toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime === "application/pdf") return true;
  if (filename && extname(filename).toLowerCase() === ".pdf") return true;
  return (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

function isRichOfficeDocument(filename?: string, mimeType?: string): boolean {
  const mime = mimeType?.toLowerCase().split(";")[0]?.trim() ?? "";
  if (RICH_DOC_MIMES.has(mime)) return true;
  const ext = filename ? extname(filename).toLowerCase() : "";
  return RICH_DOC_EXTENSIONS.has(ext);
}

function isTextDocument(filename?: string, mimeType?: string): boolean {
  const mime = mimeType?.toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime.startsWith("text/") || TEXT_MIMES.has(mime)) return true;
  const ext = filename ? extname(filename).toLowerCase() : "";
  return TEXT_EXTENSIONS.has(ext);
}

function hasBinaryNullByte(bytes: Uint8Array): boolean {
  const inspectLen = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < inspectLen; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function boundExtractedText(raw: string, maxChars: number): { text: string; truncated: boolean } {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }
  const suffix = `\n\n[truncated: showing ${maxChars} of ${normalized.length} chars]`;
  const keep = Math.max(0, maxChars - suffix.length);
  return {
    text: `${normalized.slice(0, keep).trimEnd()}${suffix}`,
    truncated: true,
  };
}

function safeExt(filename?: string, fallback = ".bin"): string {
  const ext = filename ? extname(filename).toLowerCase() : "";
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : fallback;
}

async function convertImageWithSips(
  bytes: Uint8Array,
  ext: string,
  maxBytes: number,
  deps: MediaProcessorDeps,
): Promise<ImageContent> {
  const which = deps.which ?? ((bin: string) => Bun.which(bin));
  const runner = deps.runner ?? bunCommandRunner;
  const sips = which("sips");
  if (!sips) {
    throw new Error("Image conversion/resizing requires `sips` (macOS)");
  }

  const workDir = await mkdtemp(join(tmpdir(), "agent-media-img-"));
  try {
    const inPath = join(workDir, `in${ext}`);
    const outPath = join(workDir, "out.jpg");
    await writeFile(inPath, bytes, { mode: 0o600 });

    const res = await runner.exec(
      [
        sips,
        "-Z",
        String(MAX_IMAGE_DIMENSION),
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        "85",
        inPath,
        "--out",
        outPath,
      ],
      { timeoutMs: 30_000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`Image conversion failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
    }

    const converted = new Uint8Array(await readFile(outPath));
    if (converted.byteLength === 0 || converted.byteLength > maxBytes) {
      throw new Error("Converted image exceeds size limit");
    }
    const detected = detectImageMime(converted);
    if (!detected || !isSupportedVisionMime(detected)) {
      throw new Error("Converted image has unsupported format");
    }
    return {
      type: "image",
      data: Buffer.from(converted).toString("base64"),
      mimeType: detected,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Validates image bytes via magic numbers and returns a provider-ready `ImageContent`.
 * Oversized or convertible formats (HEIC/BMP/TIFF) are downscaled/converted to JPEG via `sips`.
 */
export async function prepareImageAttachment(
  bytes: Uint8Array,
  options: { filename?: string; mimeType?: string; maxBytes?: number } = {},
  deps: MediaProcessorDeps = {},
): Promise<ImageContent> {
  if (bytes.byteLength === 0) {
    throw new Error("Image payload is empty");
  }
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  const detected = detectImageMime(bytes);
  if (!detected) {
    throw new Error("Unrecognized image format");
  }

  if (isSupportedVisionMime(detected) && bytes.byteLength <= maxBytes) {
    return {
      type: "image",
      data: Buffer.from(bytes).toString("base64"),
      mimeType: detected,
    };
  }

  return convertImageWithSips(bytes, safeExt(options.filename, ".img"), maxBytes, deps);
}

export interface ExtractedDocument {
  text: string;
  truncated: boolean;
  format: "text" | "pdf" | "rich_doc";
  pageCount?: number;
}

/**
 * Extracts bounded UTF-8 text from plain text/code files, PDFs (`pdftotext` or macOS PDFKit),
 * and rich documents (`.docx`/`.rtf`/`.odt` via macOS `textutil`). Returns `null` for unsupported binaries.
 */
export async function extractDocumentText(
  bytes: Uint8Array,
  options: { filename?: string; mimeType?: string; maxChars?: number } = {},
  deps: MediaProcessorDeps = {},
): Promise<ExtractedDocument | null> {
  const maxChars = options.maxChars ?? MAX_EXTRACTED_TEXT_CHARS;
  const which = deps.which ?? ((bin: string) => Bun.which(bin));
  const runner = deps.runner ?? bunCommandRunner;

  if (isPdfDocument(bytes, options.filename, options.mimeType)) {
    const workDir = await mkdtemp(join(tmpdir(), "agent-media-pdf-"));
    try {
      const pdfPath = join(workDir, "document.pdf");
      await writeFile(pdfPath, bytes, { mode: 0o600 });

      const pdftotext = which("pdftotext");
      if (pdftotext) {
        const res = await runner.exec([pdftotext, "-layout", "-q", pdfPath, "-"], {
          timeoutMs: 30_000,
        });
        if (res.exitCode === 0) {
          const bounded = boundExtractedText(res.stdout, maxChars);
          return { ...bounded, format: "pdf" };
        }
      }

      const osascript = which("osascript");
      if (osascript) {
        const res = await runner.exec(
          [
            osascript,
            "-l",
            "JavaScript",
            "-e",
            JXA_EXTRACT_PDF_TEXT,
            pdfPath,
            String(MAX_PDF_PAGES),
            String(maxChars),
          ],
          { timeoutMs: 30_000 },
        );
        if (res.exitCode === 0 && res.stdout.trim()) {
          const parsed = JSON.parse(res.stdout.trim()) as {
            pageCount?: number;
            text?: string;
          };
          const bounded = boundExtractedText(parsed.text ?? "", maxChars);
          return {
            ...bounded,
            format: "pdf",
            pageCount: typeof parsed.pageCount === "number" ? parsed.pageCount : undefined,
          };
        }
      }
      throw new Error(
        "PDF text extraction unavailable (neither `pdftotext` nor `osascript` succeeded)",
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }

  if (isRichOfficeDocument(options.filename, options.mimeType)) {
    const textutil = which("textutil");
    if (!textutil) return null;
    const workDir = await mkdtemp(join(tmpdir(), "agent-media-doc-"));
    try {
      const docPath = join(workDir, `document${safeExt(options.filename, ".docx")}`);
      await writeFile(docPath, bytes, { mode: 0o600 });
      const res = await runner.exec([textutil, "-convert", "txt", "-stdout", docPath], {
        timeoutMs: 30_000,
      });
      if (res.exitCode !== 0) {
        throw new Error(
          `Document conversion failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
        );
      }
      const bounded = boundExtractedText(res.stdout, maxChars);
      return { ...bounded, format: "rich_doc" };
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }

  if (isTextDocument(options.filename, options.mimeType)) {
    if (hasBinaryNullByte(bytes)) return null;
    const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const bounded = boundExtractedText(decoded, maxChars);
    return { ...bounded, format: "text" };
  }

  return null;
}

/** Extracts a single representative JPEG frame from a video/animation via `ffmpeg`. */
export async function extractVideoFrame(
  bytes: Uint8Array,
  options: { ext?: string; maxBytes?: number } = {},
  deps: MediaProcessorDeps = {},
): Promise<ImageContent | null> {
  const which = deps.which ?? ((bin: string) => Bun.which(bin));
  const runner = deps.runner ?? bunCommandRunner;
  const ffmpeg = which("ffmpeg");
  if (!ffmpeg) return null;

  const workDir = await mkdtemp(join(tmpdir(), "agent-media-vid-"));
  try {
    const inPath = join(
      workDir,
      `video${safeExt(options.ext ? `x${options.ext}` : undefined, ".mp4")}`,
    );
    const outPath = join(workDir, "frame.jpg");
    await writeFile(inPath, bytes, { mode: 0o600 });

    const res = await runner.exec(
      [
        ffmpeg,
        "-y",
        "-loglevel",
        "error",
        "-i",
        inPath,
        "-vf",
        "thumbnail,scale='min(1280,iw)':-2",
        "-frames:v",
        "1",
        outPath,
      ],
      { timeoutMs: 30_000 },
    );
    if (res.exitCode !== 0) {
      // Fallback: grab the very first frame (handles very short animations/clips).
      const fallback = await runner.exec(
        [
          ffmpeg,
          "-y",
          "-loglevel",
          "error",
          "-i",
          inPath,
          "-vf",
          "scale='min(1280,iw)':-2",
          "-frames:v",
          "1",
          outPath,
        ],
        { timeoutMs: 30_000 },
      );
      if (fallback.exitCode !== 0) return null;
    }

    const frame = new Uint8Array(await readFile(outPath));
    if (frame.byteLength === 0) return null;
    return await prepareImageAttachment(
      frame,
      { filename: "frame.jpg", maxBytes: options.maxBytes ?? MAX_IMAGE_BYTES },
      deps,
    );
  } catch {
    return null;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/** Builds a Pi Durable `UserInput` from text and optional image attachments. */
export function buildUserInput(text: string, images?: readonly ImageContent[]): UserInput {
  if (!images || images.length === 0) {
    return text;
  }
  const blocks: (TextContent | ImageContent)[] = [];
  if (text.length > 0) {
    blocks.push({ type: "text", text });
  }
  for (const image of images) {
    blocks.push(image);
  }
  return blocks;
}

/** Prepends a header line (e.g. timestamp) to either string or structured `UserInput`. */
export function prependTextToUserInput(
  header: string,
  input: UserInput,
  maxTextChars = MAX_USER_TEXT_CHARS,
): UserInput {
  if (typeof input === "string") {
    return header.length + 1 + input.length <= maxTextChars ? `${header}\n${input}` : input;
  }

  let currentTextChars = 0;
  let firstTextIdx = -1;
  for (let i = 0; i < input.length; i += 1) {
    const block = input[i];
    if (block?.type === "text") {
      if (firstTextIdx === -1) firstTextIdx = i;
      currentTextChars += block.text.length;
    }
  }

  const addedChars = firstTextIdx === -1 ? header.length : header.length + 1;
  if (currentTextChars + addedChars > maxTextChars) {
    return input;
  }

  if (firstTextIdx === -1) {
    return [{ type: "text", text: header }, ...input];
  }

  return input.map((block, idx) =>
    idx === firstTextIdx && block.type === "text"
      ? { ...block, text: `${header}\n${block.text}` }
      : block,
  );
}

/** Validates a `UserInput` payload against text length, image count, MIME, and byte caps. */
export function validateUserInput(
  input: UserInput,
  limits: { maxTextChars?: number; maxImages?: number; maxImageBytes?: number } = {},
): void {
  const maxTextChars = limits.maxTextChars ?? MAX_USER_TEXT_CHARS;
  const maxImages = limits.maxImages ?? MAX_IMAGES_PER_MESSAGE;
  const maxImageBytes = limits.maxImageBytes ?? MAX_IMAGE_BYTES;
  const maxBase64Chars = Math.ceil(maxImageBytes / 3) * 4 + 4;

  if (typeof input === "string") {
    if (input.length < 1 || input.length > maxTextChars) {
      throw new Error("Invalid input");
    }
    return;
  }

  if (!Array.isArray(input) || input.length === 0) {
    throw new Error("Invalid input");
  }

  let totalTextChars = 0;
  let imageCount = 0;
  for (const block of input) {
    if (block.type === "text") {
      if (typeof block.text !== "string") throw new Error("Invalid input");
      totalTextChars += block.text.length;
    } else if (block.type === "image") {
      imageCount += 1;
      if (
        typeof block.mimeType !== "string" ||
        !isSupportedVisionMime(block.mimeType) ||
        typeof block.data !== "string" ||
        block.data.length === 0 ||
        block.data.length > maxBase64Chars
      ) {
        throw new Error("Invalid image input");
      }
    } else {
      throw new Error("Invalid input");
    }
  }

  if (totalTextChars > maxTextChars || imageCount > maxImages) {
    throw new Error("Invalid input");
  }
  if (totalTextChars === 0 && imageCount === 0) {
    throw new Error("Invalid input");
  }
}
