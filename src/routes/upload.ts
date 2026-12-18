import type { Context } from "hono";
import { Readable } from "stream";
import {
  getBasicHeaders,
  isAuthMockEnabled,
} from "../services/auth-playwright.ts";
import { v4 as uuidv4 } from "uuid";
import { ValidationError, ServiceUnavailable } from "../core/errors.js";
import { sendOpenAIError } from "../api/error-helpers.js";
import { buildQwenRequestHeaders } from "../services/qwen-headers.ts";
import { qwenUrl } from "../services/qwen-url.ts";
import { config } from "../core/config.ts";
import {
  UnsafeRemoteUrlError,
  assertSafeRemoteMediaUrl,
  readResponseWithByteCap,
} from "../core/safe-remote-url.ts";

// Cache the heavy ali-oss module so we import it once, not on every upload.
let cachedOSSModule: any = null;
async function getOSSModule() {
  if (!cachedOSSModule) {
    cachedOSSModule = (await import("ali-oss")).default;
  }
  return cachedOSSModule;
}

interface STSResponse {
  success: boolean;
  request_id: string;
  data: {
    access_key_id: string;
    access_key_secret: string;
    security_token: string;
    file_url: string;
    file_path: string;
    file_id: string;
    bucketname: string;
    region: string;
    endpoint: string;
  };
}

interface FileTypeInfo {
  mime: string;
  showType: "image" | "video" | "audio" | "file";
  fileClass: "vision" | "video" | "audio" | "file";
  qwenFileType: "image" | "video" | "audio" | "file";
}

const DEFAULT_FILE_TYPE_INFO: FileTypeInfo = {
  mime: "application/octet-stream",
  showType: "file",
  fileClass: "file",
  qwenFileType: "file",
};

const FILE_TYPE_MAP: Record<string, FileTypeInfo> = {
  png: {
    mime: "image/png",
    showType: "image",
    fileClass: "vision",
    qwenFileType: "image",
  },
  jpg: {
    mime: "image/jpeg",
    showType: "image",
    fileClass: "vision",
    qwenFileType: "image",
  },
  jpeg: {
    mime: "image/jpeg",
    showType: "image",
    fileClass: "vision",
    qwenFileType: "image",
  },
  gif: {
    mime: "image/gif",
    showType: "image",
    fileClass: "vision",
    qwenFileType: "image",
  },
  webp: {
    mime: "image/webp",
    showType: "image",
    fileClass: "vision",
    qwenFileType: "image",
  },
  mp4: {
    mime: "video/mp4",
    showType: "video",
    fileClass: "video",
    qwenFileType: "video",
  },
  mov: {
    mime: "video/quicktime",
    showType: "video",
    fileClass: "video",
    qwenFileType: "video",
  },
  avi: {
    mime: "video/x-msvideo",
    showType: "video",
    fileClass: "video",
    qwenFileType: "video",
  },
  webm: {
    mime: "video/webm",
    showType: "video",
    fileClass: "video",
    qwenFileType: "video",
  },
  mkv: {
    mime: "video/x-matroska",
    showType: "video",
    fileClass: "video",
    qwenFileType: "video",
  },
  mp3: {
    mime: "audio/mpeg",
    showType: "audio",
    fileClass: "audio",
    qwenFileType: "audio",
  },
  wav: {
    mime: "audio/wav",
    showType: "audio",
    fileClass: "audio",
    qwenFileType: "audio",
  },
  ogg: {
    mime: "audio/ogg",
    showType: "audio",
    fileClass: "audio",
    qwenFileType: "audio",
  },
  flac: {
    mime: "audio/flac",
    showType: "audio",
    fileClass: "audio",
    qwenFileType: "audio",
  },
  m4a: {
    mime: "audio/mp4",
    showType: "audio",
    fileClass: "audio",
    qwenFileType: "audio",
  },
  aac: {
    mime: "audio/aac",
    showType: "audio",
    fileClass: "audio",
    qwenFileType: "audio",
  },
  pdf: {
    mime: "application/pdf",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  doc: {
    mime: "application/msword",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  docx: {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  xls: {
    mime: "application/vnd.ms-excel",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  xlsx: {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  ppt: {
    mime: "application/vnd.ms-powerpoint",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  pptx: {
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  txt: {
    mime: "text/plain",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  md: {
    mime: "text/markdown",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  csv: {
    mime: "text/csv",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  json: {
    mime: "application/json",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  xml: {
    mime: "application/xml",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  html: {
    mime: "text/html",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
  zip: {
    mime: "application/zip",
    showType: "file",
    fileClass: "file",
    qwenFileType: "file",
  },
};

const SUPPORTED_MIME_TYPES = new Set(
  Object.values(FILE_TYPE_MAP).map((typeInfo) => typeInfo.mime),
);

function getFileExtension(filename: string): string {
  return filename.split(".").pop()?.toLowerCase() || "";
}

function detectFileType(filename: string, mimeHint?: string): FileTypeInfo {
  // MIME declared by the client wins over the filename extension when the
  // name is generic/extensionless (browser blobs, voice notes, data URLs) —
  // the extension alone misclassifies those as octet-stream documents.
  if (mimeHint) {
    const normalized = mimeHint.split(";")[0].trim().toLowerCase();
    const byMime = Object.values(FILE_TYPE_MAP).find(
      (typeInfo) => typeInfo.mime === normalized,
    );
    if (byMime) return byMime;
  }
  return FILE_TYPE_MAP[getFileExtension(filename)] || DEFAULT_FILE_TYPE_INFO;
}

function getExtensionFromMime(mime: string): string | undefined {
  for (const [ext, typeInfo] of Object.entries(FILE_TYPE_MAP)) {
    if (typeInfo.mime === mime) {
      return ext;
    }
  }
  return undefined;
}

function getMaxUploadSize(fileType: string): number {
  if (fileType.startsWith("video/")) return 100 * 1024 * 1024;
  if (fileType.startsWith("audio/")) return 50 * 1024 * 1024;
  return 20 * 1024 * 1024;
}

function getFilenameFromUrl(url: string, mime?: string): string {
  let filename = "";

  try {
    filename = decodeURIComponent(new URL(url).pathname.split("/").pop() || "");
  } catch {
    filename = url.split("/").pop()?.split("?")[0] || "";
  }

  if (!filename) {
    filename = "file";
  }

  if (!filename.includes(".")) {
    const ext = mime ? getExtensionFromMime(mime) : undefined;
    if (ext) {
      filename = `${filename}.${ext}`;
    }
  }

  return filename || "file.bin";
}

async function downloadRemoteMedia(url: string): Promise<{
  buffer: Buffer;
  filename: string;
  mime: string;
}> {
  await assertSafeRemoteMediaUrl(url);
  const headMimeGuess = detectFileType(getFilenameFromUrl(url)).mime;
  const maxSize = getMaxUploadSize(headMimeGuess);
  const response = await fetch(url, {
    headers: {
      "User-Agent": config.auth.userAgent,
      Accept: "image/*,*/*;q=0.8",
    },
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error(`Remote media download failed: ${response.status}`);
  }

  const headerMime =
    response.headers.get("content-type")?.split(";")[0].trim() || "";
  const filename = getFilenameFromUrl(url, headerMime || undefined);
  let detectedMime =
    headerMime && SUPPORTED_MIME_TYPES.has(headerMime)
      ? headerMime
      : detectFileType(filename).mime;

  // Text/code payloads (.py/.log/.ts...) serve text/* or octet-stream
  // mimes outside FILE_TYPE_MAP; Qwen reads them as documents by filename,
  // so accept any text-ish payload as text/plain instead of dropping it.
  if (
    !SUPPORTED_MIME_TYPES.has(detectedMime) &&
    (detectedMime.startsWith("text/") || headerMime.startsWith("text/"))
  ) {
    detectedMime = "text/plain";
  }

  if (!SUPPORTED_MIME_TYPES.has(detectedMime)) {
    throw new Error(
      `Unsupported remote media type: ${headerMime || detectedMime || "unknown"}`,
    );
  }

  const buffer = await readResponseWithByteCap(
    response,
    getMaxUploadSize(detectedMime) || maxSize,
  );

  return {
    buffer,
    filename,
    mime: detectedMime,
  };
}

/**
 * Get STS token from Qwen for file upload
 */
async function getSTSToken(
  filename: string,
  filesize: number,
  filetype: string,
  headers: Record<string, string>,
  accountId?: string,
): Promise<STSResponse["data"]> {
  const doFetch = (reqHeaders: Record<string, string>) =>
    fetch(qwenUrl("/api/v2/files/getstsToken"), {
      method: "POST",
      headers: buildQwenRequestHeaders({
        cookie: reqHeaders.cookie,
        userAgent: reqHeaders["user-agent"],
        bxUa: reqHeaders["bx-ua"],
        bxUmidtoken: reqHeaders["bx-umidtoken"],
        bxV: reqHeaders["bx-v"],
      }),
      body: JSON.stringify({ filename, filesize: String(filesize), filetype }),
    });

  let data: any = null;
  const { loadAccounts } = await import("../core/accounts.ts");
  const resolvedId = accountId ?? loadAccounts()[0]?.id;

  if (!isAuthMockEnabled() && resolvedId) {
    try {
      const { requestQwenTextInBrowser, buildCapturedQwenHeaders } =
        await import("../services/qwen.ts");
      const browserRes = await requestQwenTextInBrowser(
        resolvedId,
        "POST",
        "/api/v2/files/getstsToken",
        buildCapturedQwenHeaders(headers, { referer: qwenUrl("/") }),
        JSON.stringify({ filename, filesize: String(filesize), filetype }),
      );
      if (browserRes.ok) {
        data = await browserRes.json().catch(() => null);
      }
    } catch {}
  }

  if (!data?.success) {
    const response = await doFetch(headers);
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `STS token request failed: ${response.status} ${errorText.substring(0, 200)}`,
      );
    }
    data = await response.json().catch(() => null);
  }
  const codeLower = (data?.data?.code || data?.code || "").toLowerCase();
  const detailsLower = (typeof data?.data?.details === "string" ? data.data.details : typeof data?.message === "string" ? data.message : "").toLowerCase();
  const is401 =
    data?.success === false &&
    (codeLower === "unauthorized" ||
      detailsLower.includes("401") ||
      detailsLower.includes("token has expired") ||
      detailsLower.includes("unauthorized"));

  if (is401) {
    try {
      const { refreshAccountToken } = await import("../services/playwright.ts");
      const { getBasicHeaders } = await import("../services/auth-playwright.ts");
      const { loadAccounts } = await import("../core/accounts.ts");
      const resolvedId = accountId ?? loadAccounts()[0]?.id;
      if (resolvedId) {
        console.warn(
          `[Upload] STS token 401 — refreshing session with re-auth and retrying...`,
        );
        const refreshResult = await refreshAccountToken(resolvedId);
        if (refreshResult.success) {
          const fresh = await getBasicHeaders(resolvedId);
          headers.cookie = fresh.cookie;
          headers["user-agent"] = fresh.userAgent;
          headers["bx-v"] = fresh.bxV;
          if (fresh.bxUa) headers["bx-ua"] = fresh.bxUa;
          if (fresh.bxUmidtoken) headers["bx-umidtoken"] = fresh.bxUmidtoken;
          const retryRes = await doFetch(headers);
          if (retryRes.ok) {
            data = await retryRes.json().catch(() => null);
          }
        }
      }
    } catch (refreshErr) {
      console.warn(
        `[Upload] Re-auth for STS token failed: ${refreshErr instanceof Error ? refreshErr.message : String(refreshErr)}`,
      );
    }
  }

  if (!data?.success || !data?.data) {
    throw new Error(
      `STS token invalid: ${JSON.stringify(data).substring(0, 200)}`,
    );
  }

  return data.data;
}

/** Minimal OSS client surface used by upload helpers (easy to mock in tests). */
export interface OssUploadClient {
  putStream: (
    name: string,
    stream: Readable,
    options?: {
      contentLength?: number;
      headers?: Record<string, string>;
    },
  ) => Promise<unknown>;
  multipartUpload: (
    name: string,
    file: Buffer | string,
    options?: {
      partSize?: number;
      headers?: Record<string, string>;
    },
  ) => Promise<unknown>;
}

/**
 * Stream-friendly OSS body upload:
 * - small/medium: putStream (avoids ali-oss put() extra buffering path)
 * - large: multipartUpload (better reliability for big media)
 */
export async function uploadBufferToOssClient(
  client: OssUploadClient,
  filePath: string,
  buffer: Buffer,
  contentType: string,
  multipartThresholdBytes: number = config.oss.multipartThresholdBytes,
): Promise<"putStream" | "multipart"> {
  const headers = { "Content-Type": contentType };

  if (buffer.length >= multipartThresholdBytes) {
    const partSize = Math.min(
      5 * 1024 * 1024,
      Math.max(256 * 1024, Math.floor(buffer.length / 4)),
    );
    await client.multipartUpload(filePath, buffer, {
      partSize,
      headers,
    });
    return "multipart";
  }

  await client.putStream(filePath, Readable.from(buffer), {
    contentLength: buffer.length,
    headers,
  });
  return "putStream";
}

/**
 * Upload file to Alibaba Cloud OSS using STS credentials
 */
async function uploadToOSS(
  fileBuffer: ArrayBuffer | Buffer,
  stsData: STSResponse["data"],
  filename: string,
  contentTypeHint?: string,
): Promise<string> {
  if (isAuthMockEnabled()) {
    return stsData.file_url.split("?")[0];
  }
  const {
    access_key_id,
    access_key_secret,
    security_token,
    file_url,
    file_path,
    bucketname,
    region,
    endpoint,
  } = stsData;

  const OSS = await getOSSModule();
  const client = new OSS({
    region,
    accessKeyId: access_key_id,
    accessKeySecret: access_key_secret,
    stsToken: security_token,
    bucket: bucketname,
    endpoint: `https://${endpoint}`,
    secure: true,
    refreshSTSToken: async () => ({
      accessKeyId: access_key_id,
      accessKeySecret: access_key_secret,
      stsToken: security_token,
    }),
    refreshSTSTokenInterval: 300000,
  }) as unknown as OssUploadClient;

  const buffer = Buffer.isBuffer(fileBuffer)
    ? fileBuffer
    : Buffer.from(fileBuffer);
  const contentType = detectFileType(filename, contentTypeHint).mime;

  await uploadBufferToOssClient(client, file_path, buffer, contentType);

  return file_url.split("?")[0];
}

/**
 * Handle image upload endpoint
 * POST /v1/upload
 */
export async function uploadFile(c: Context) {
  try {
    const formData = await c.req.formData();
    const file = formData.get("file") as File | null;

    if (!file) {
      return sendOpenAIError(c, new ValidationError("No file provided"));
    }

    // Detect MIME from filename if the client sends a generic type
    let fileType = file.type;
    if (fileType === "application/octet-stream" || !fileType) {
      fileType = detectFileType(file.name).mime;
    }

    // Validate file type is supported by Qwen
    if (!SUPPORTED_MIME_TYPES.has(fileType)) {
      return sendOpenAIError(
        c,
        new ValidationError(
          `Unsupported file type: ${file.type || "unknown"}. Supported: images, videos, audio, documents (PDF, DOC, XLS, PPT, TXT, MD, CSV, JSON, XML, HTML, ZIP)`,
        ),
      );
    }

    // Determine media category for size limits
    const isVideo = fileType.startsWith("video/");
    const isAudio = fileType.startsWith("audio/");
    const maxSize = getMaxUploadSize(fileType);
    if (file.size > maxSize) {
      const sizeLabel = isVideo
        ? "100MB (video)"
        : isAudio
          ? "50MB (audio)"
          : "20MB (image/doc)";
      return sendOpenAIError(
        c,
        new ValidationError(`File too large. Max size: ${sizeLabel}`),
      );
    }

    let headers: Record<string, string>;
    try {
      const { cookie, userAgent, bxV, bxUa, bxUmidtoken } =
        await getBasicHeaders();
      headers = {
        cookie,
        "user-agent": userAgent,
        "bx-v": bxV,
      };
      if (bxUa) headers["bx-ua"] = bxUa;
      if (bxUmidtoken) headers["bx-umidtoken"] = bxUmidtoken;
    } catch (error) {
      return sendOpenAIError(
        c,
        new ServiceUnavailable(
          `Authentication unavailable: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }

    // Determine Qwen filetype for STS token (client MIME wins over a
    // generic/extensionless filename).
    const qwenFileType = detectFileType(file.name, fileType).qwenFileType;

    const stsData = await getSTSToken(
      file.name,
      file.size,
      qwenFileType,
      headers,
    );
    const fileBuffer = await file.arrayBuffer();
    const fileUrl = await uploadToOSS(fileBuffer, stsData, file.name, fileType);

    return c.json({
      url: fileUrl,
      file_id: stsData.file_id,
      filename: file.name,
      type: qwenFileType,
    });
  } catch (error) {
    console.error(
      "[Upload] Error:",
      error instanceof Error ? error.message : String(error),
    );
    return sendOpenAIError(c, error);
  }
}

/**
 * Qwen file format for images
 */
export interface QwenFileEntry {
  type: string;
  file: {
    created_at: number;
    data: Record<string, unknown>;
    filename: string;
    hash: string | null;
    id: string;
    user_id: string;
    meta: { name: string; size: number; content_type: string };
    update_at: number;
    lastModified: number;
    name: string;
    webkitRelativePath: string;
    size: number;
    type: string;
  };
  id: string;
  url: string;
  name: string;
  collection_name: string;
  progress: number;
  status: string;
  greenNet: string;
  size: number;
  error: string;
  itemId: string;
  file_type: string;
  showType: string;
  file_class: string;
  uploadTaskId: string;
}

type ProcessableContentPart = {
  type: string;
  text?: string;
  image_url?: { url: string };
  video_url?: { url: string };
  audio_url?: { url: string };
  file_url?: { url: string; filename?: string };
  file?: { file_data?: string; filename?: string };
  input_audio?: { data?: string; format?: string };
  mime?: string;
  url?: string;
  filename?: string;
  data?: string;
};

/**
 * Resolve an OpenAI/AI-SDK `file` part to its payload URL + optional
 * filename. Shapes seen in the wild: OpenAI
 * {file:{file_data,filename}} (data URL or raw base64) and AI-SDK/OpenCode
 * pass-through {mime,url,filename} / {data}. Without this, non-image
 * attachments (pasted text, downloaded .txt/.pdf) never matched the
 * *_url filter and were silently dropped before upload — the model then
 * truthfully answered that no attachment had arrived.
 */
function resolveFilePart(
  part: ProcessableContentPart,
): { url: string; filename?: string; mime?: string } | null {
  if (part.type === "input_audio" && part.input_audio?.data) {
    return {
      url: part.input_audio.data,
      mime: `audio/${part.input_audio.format || "mpeg"}`,
    };
  }
  if (part.type !== "file") return null;
  const url =
    part.file?.file_data || part.url || part.file_url?.url || part.data || "";
  if (!url) return null;
  return { url, filename: part.file?.filename || part.filename, mime: part.mime };
}

function isRawBase64(value: string): boolean {
  const compact = value.replace(/\s+/g, "");
  return (
    compact.length > 0 &&
    compact.length % 4 === 0 &&
    /^[A-Za-z0-9+/=]+$/.test(compact)
  );
}

interface RetainedFilePayload {
  buffer: Buffer;
  filename: string;
  accountId?: string;
}

/**
 * Buffers behind each produced QwenFileEntry, keyed by entry identity so
 * cloned entries simply miss the cache. Document files are STS-bound to
 * the uploading account (validation uploads under accounts[0] before the
 * pool picks a completion account) and Qwen silently hides other
 * accounts' documents from the model; images resolve by URL and are not
 * affected. The WeakMap keeps buffers alive only while entries are.
 */
const retainedFilePayloads = new WeakMap<QwenFileEntry, RetainedFilePayload>();

async function buildUploadHeadersForAccount(
  accountId: string,
): Promise<Record<string, string>> {
  const { cookie, userAgent, bxV, bxUa, bxUmidtoken } =
    await getBasicHeaders(accountId);
  const headers: Record<string, string> = {
    cookie,
    "user-agent": userAgent,
    "bx-v": bxV,
  };
  if (bxUa) headers["bx-ua"] = bxUa;
  if (bxUmidtoken) headers["bx-umidtoken"] = bxUmidtoken;
  return headers;
}

/**
 * Re-upload retained document buffers under the completion account when
 * pool rotation picked a different account than the uploader. Entries
 * already owned by the target (or without a retained buffer) are kept
 * as-is; per-entry failures keep the original entry and warn.
 */
export async function reuploadQwenFilesForAccount(
  files: QwenFileEntry[],
  targetAccountId: string,
): Promise<QwenFileEntry[]> {
  if (!targetAccountId || files.length === 0) return files;
  let targetHeaders: Record<string, string> | null = null;
  for (const entry of files) {
    // Only document-class files are account-bound; media resolves by URL.
    if (entry.file_class !== "file") continue;
    const retained = retainedFilePayloads.get(entry);
    if (!retained || retained.accountId === targetAccountId) continue;
    try {
      targetHeaders ??= await buildUploadHeadersForAccount(targetAccountId);
      const typeInfo = detectFileType(retained.filename);
      const stsData = await getSTSToken(
        retained.filename,
        retained.buffer.length,
        typeInfo.qwenFileType,
        targetHeaders,
        targetAccountId,
      );
      const fileUrl = await uploadToOSS(
        retained.buffer,
        stsData,
        retained.filename,
      );
      entry.id = stsData.file_id;
      entry.url = fileUrl;
      entry.file.id = stsData.file_id;
      retained.accountId = targetAccountId;
    } catch (err: any) {
      console.warn(
        `[Upload] Failed to re-upload attachment under completion account, keeping original: ${err?.message}`,
      );
    }
  }
  return files;
}

/**
 * Process OpenAI-style image/video content into Qwen file format
 */
export async function processImagesForQwen(
  content: ProcessableContentPart[],
  headers: Record<string, string>,
  accountId?: string,
): Promise<{ text: string; files: QwenFileEntry[] }> {
  const textParts: string[] = [];
  const files: QwenFileEntry[] = [];
  const ownerAccountId =
    accountId ??
    (await import("../core/accounts.ts")
      .then((m) => m.loadAccounts()[0]?.id)
      .catch(() => undefined));

  for (const part of content) {
    if (part.type === "text" && part.text) {
      textParts.push(part.text);
    } else if (
      (part.type === "image_url" && part.image_url?.url) ||
      (part.type === "video_url" && part.video_url?.url) ||
      (part.type === "audio_url" && part.audio_url?.url) ||
      (part.type === "file_url" && part.file_url?.url) ||
      resolveFilePart(part) !== null
    ) {
      const filePart = resolveFilePart(part);
      const providedFilename =
        filePart?.filename ||
        (part.type === "file_url" ? part.file_url?.filename : undefined);
      const mediaUrl =
        filePart
          ? filePart.url
          : part.type === "video_url"
            ? part.video_url!.url
            : part.type === "audio_url"
              ? part.audio_url!.url
              : part.type === "file_url"
                ? part.file_url!.url
                : part.image_url!.url;
      let fileUrl = "";
      let filename = "";
      let fileSize = 0;
      let fileId = "";
      let retainedBuffer: Buffer | null = null;
      let mimeHint = filePart?.mime || part.mime || "";

      if (mediaUrl.startsWith("http://") || mediaUrl.startsWith("https://")) {
        try {
          const remoteMedia = await downloadRemoteMedia(mediaUrl);
          filename = providedFilename || remoteMedia.filename;
          fileSize = remoteMedia.buffer.length;
          retainedBuffer = remoteMedia.buffer;
          if (!mimeHint) mimeHint = remoteMedia.mime;
          const typeInfo = detectFileType(filename, mimeHint);
          const stsData = await getSTSToken(
            filename,
            fileSize,
            typeInfo.qwenFileType,
            headers,
            accountId,
          );
          fileUrl = await uploadToOSS(remoteMedia.buffer, stsData, filename, mimeHint);
          fileId = stsData.file_id;
        } catch (err: any) {
          if (err instanceof UnsafeRemoteUrlError) {
            console.warn(`[Upload] Blocked unsafe remote media URL: ${err.message}`);
            continue;
          }
          console.warn(
            `[Upload] Failed to re-upload remote media, skipping attachment: ${err.message}`,
          );
          continue;
        }
      } else if (mediaUrl.startsWith("data:") || isRawBase64(mediaUrl)) {
        try {
          // Detect type from data URI (or the file part's declared mime for
          // raw-base64 OpenAI file_data payloads).
          const isDataUrl = mediaUrl.startsWith("data:");
          const dataMime = isDataUrl
            ? mediaUrl.match(/^data:([^;]+)/)?.[1] || ""
            : filePart?.mime || part.mime || "";
          const isVideoData = dataMime.startsWith("video/");
          const isAudioData = dataMime.startsWith("audio/");
          const isFileLikePart =
            part.type === "file" ||
            part.type === "file_url" ||
            part.type === "input_audio";
          const detectedExt =
            getExtensionFromMime(dataMime) ||
            (isVideoData
              ? "mp4"
              : isAudioData
                ? "mp3"
                : isFileLikePart
                  ? dataMime.startsWith("text/")
                    ? "txt"
                    : "bin"
                  : "png");
          const base64Data = isDataUrl ? mediaUrl.split(",")[1] : mediaUrl;
          const buffer = Buffer.from(base64Data, "base64");
          retainedBuffer = buffer;
          filename =
            providedFilename ||
            `${isVideoData ? "video" : isAudioData ? "audio" : "file"}_${Date.now()}.${detectedExt}`;
          fileSize = buffer.length;
          if (!mimeHint) mimeHint = dataMime;
          const typeInfo = detectFileType(filename, mimeHint);
          const stsData = await getSTSToken(
            filename,
            fileSize,
            typeInfo.qwenFileType,
            headers,
            accountId,
          );
          fileUrl = await uploadToOSS(buffer, stsData, filename, mimeHint);
          fileId = stsData.file_id;
        } catch (err: any) {
          console.error("❌ [Upload] Failed to upload media:", err.message);
          continue;
        }
      }

      if (fileUrl) {
        const typeInfo = detectFileType(filename, mimeHint);
        const entry: QwenFileEntry = {
          type: typeInfo.showType,
          file: {
            created_at: Date.now(),
            data: {},
            filename,
            hash: null,
            id: fileId,
            user_id: "proxy-user",
            meta: {
              name: filename,
              size: fileSize,
              content_type: typeInfo.mime,
            },
            update_at: Date.now(),
            lastModified: Date.now(),
            name: filename,
            webkitRelativePath: "",
            size: fileSize,
            type: typeInfo.mime,
          },
          id: fileId,
          url: fileUrl,
          name: filename,
          collection_name: "",
          progress: 100,
          status: "uploaded",
          greenNet: "success",
          size: fileSize,
          error: "",
          itemId: uuidv4(),
          file_type: typeInfo.mime,
          showType: typeInfo.showType,
          file_class: typeInfo.fileClass,
          uploadTaskId: uuidv4(),
        };
        files.push(entry);
        // Only documents are account-bound (see reuploadQwenFilesForAccount);
        // retaining media buffers would pin up to 100MB per upload in RAM
        // and cause a redundant second upload on every rotation.
        if (retainedBuffer && typeInfo.fileClass === "file") {
          retainedFilePayloads.set(entry, {
            buffer: retainedBuffer,
            filename,
            accountId: ownerAccountId,
          });
        }
      }
    }
  }

  return { text: textParts.join("\n"), files };
}
