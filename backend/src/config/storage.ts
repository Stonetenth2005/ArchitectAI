import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { SUPPORTED_AUDIO_MIME_TYPES, type AudioMimeType } from "../schemas/plan.schema.js";

/**
 * The project's base URL. Supabase's dashboard also shows the REST endpoint (".../rest/v1/"), and
 * pasting that one sends every Storage call to the wrong service, so only the origin is kept.
 */
function projectOrigin(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    return new URL(value.trim()).origin;
  } catch {
    console.warn("SUPABASE_URL is not a valid URL.");
    return undefined;
  }
}

const supabaseUrl = projectOrigin(process.env.SUPABASE_URL);
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

/** A private bucket: recordings are only ever reached through signed URLs or this server's key. */
export const STORAGE_BUCKET = process.env.SUPABASE_STORAGE_BUCKET?.trim() || "voice-uploads";

if (!supabaseUrl || !serviceRoleKey) {
  console.warn(
    "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set: signed audio uploads are switched off (inline audioBase64 still works).",
  );
}

/** Null when Storage is not configured. Uses the service-role key, so it must never leave the server. */
export const supabaseAdmin: SupabaseClient | null =
  supabaseUrl && serviceRoleKey
    ? createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;

/** A storage problem, with whether trying again could help. */
export class StorageError extends Error {
  readonly code: "STORAGE_NOT_CONFIGURED" | "UPLOAD_NOT_FOUND" | "AUDIO_TOO_LARGE" | "STORAGE_FAILED";
  readonly permanent: boolean;

  constructor(code: StorageError["code"], message: string, permanent: boolean, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StorageError";
    this.code = code;
    this.permanent = permanent;
  }
}

/** File extension for each accepted recording type. */
export const AUDIO_EXTENSIONS: Record<AudioMimeType, string> = {
  "audio/m4a": "m4a",
  "audio/mp4": "mp4",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
  "audio/webm": "webm",
};

/**
 * Largest recording the worker will pull into memory and hand to Gemini. The signed URL itself
 * does not cap the size, so set the same limit as the bucket's "file size limit" in Supabase.
 */
export const MAX_AUDIO_BYTES = Number(process.env.MAX_AUDIO_UPLOAD_BYTES) || 15 * 1024 * 1024;

function requireStorage(): SupabaseClient {
  if (!supabaseAdmin) throw new StorageError("STORAGE_NOT_CONFIGURED", "Supabase Storage is not configured", true);
  return supabaseAdmin;
}

export interface SignedUpload {
  /** Where the client PUTs the recording. Valid for two hours, for this one path only. */
  uploadUrl: string;
  token: string;
  /** What the client sends back as `audioPath` once the upload is done. */
  audioPath: string;
}

/** A one-time upload slot inside the client's own folder. */
export async function createSignedUploadUrl(clientId: string, ext: string): Promise<SignedUpload> {
  const audioPath = `${clientId}/${randomUUID()}.${ext}`;
  const { data, error } = await requireStorage().storage.from(STORAGE_BUCKET).createSignedUploadUrl(audioPath);
  if (error || !data) {
    throw new StorageError("STORAGE_FAILED", `Could not create a signed upload URL: ${error?.message ?? "no data"}`, false, {
      cause: error,
    });
  }
  return { uploadUrl: data.signedUrl, token: data.token, audioPath };
}

const isSupportedMimeType = (value: string): value is AudioMimeType =>
  (SUPPORTED_AUDIO_MIME_TYPES as readonly string[]).includes(value);

const isNotFound = (error: unknown): boolean => {
  // Storage reports a missing object as statusCode "404" (with HTTP 400) and "Object not found".
  // A bare HTTP 404 is not enough: a wrong project URL or bucket answers that too.
  const { statusCode, message } = (error ?? {}) as { statusCode?: string | number; message?: string };
  return String(statusCode) === "404" || /object not found/i.test(message ?? "");
};

/**
 * Fetches an uploaded recording. `mimeType` is what Storage recorded at upload, or null if that
 * is not one of the supported types (the caller then uses the type the client declared).
 */
export async function downloadAudioAsBase64(
  audioPath: string,
): Promise<{ audioBase64: string; mimeType: AudioMimeType | null }> {
  const { data, error } = await requireStorage().storage.from(STORAGE_BUCKET).download(audioPath);
  if (error || !data) {
    throw isNotFound(error)
      ? new StorageError("UPLOAD_NOT_FOUND", `No uploaded recording at ${audioPath}`, true, { cause: error })
      : new StorageError("STORAGE_FAILED", `Could not download ${audioPath}: ${error?.message ?? "no data"}`, false, {
          cause: error,
        });
  }
  if (data.size > MAX_AUDIO_BYTES) {
    throw new StorageError("AUDIO_TOO_LARGE", `${audioPath} is ${data.size} bytes (max ${MAX_AUDIO_BYTES})`, true);
  }

  const mimeType = data.type.split(";")[0]!.trim().toLowerCase();
  return {
    audioBase64: Buffer.from(await data.arrayBuffer()).toString("base64"),
    mimeType: isSupportedMimeType(mimeType) ? mimeType : null,
  };
}

/** Deletes an uploaded recording. Never throws: a file left behind is picked up by the daily sweep. */
export async function deleteAudioFile(audioPath: string): Promise<void> {
  if (!supabaseAdmin) return;
  try {
    const { error } = await supabaseAdmin.storage.from(STORAGE_BUCKET).remove([audioPath]);
    if (error) console.warn(`Could not delete ${audioPath} from Storage: ${error.message}`);
  } catch (err) {
    console.warn(`Could not delete ${audioPath} from Storage:`, err instanceof Error ? err.message : err);
  }
}

const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const LIST_PAGE = 1000;

/**
 * Safety net: deletes recordings older than 24 hours. The worker deletes each file when its job
 * ends, so anything this old was uploaded and never submitted, or belonged to a job that died.
 * Returns how many files were removed. Throws on a Storage failure so the scheduled job retries.
 */
export async function deleteOrphanedAudio(): Promise<number> {
  const bucket = requireStorage().storage.from(STORAGE_BUCKET);
  const cutoff = Date.now() - ORPHAN_AGE_MS;
  let removed = 0;

  // The bucket's top level holds one folder per client ID.
  for (let offset = 0; ; offset += LIST_PAGE) {
    const folders = await bucket.list("", { limit: LIST_PAGE, offset });
    if (folders.error) throw new StorageError("STORAGE_FAILED", `Could not list the bucket: ${folders.error.message}`, false);

    for (const folder of folders.data) {
      // Deleting shifts later files forward, so each pass starts again from the first page.
      for (;;) {
        const files = await bucket.list(folder.name, { limit: LIST_PAGE, sortBy: { column: "created_at", order: "asc" } });
        if (files.error) throw new StorageError("STORAGE_FAILED", `Could not list ${folder.name}: ${files.error.message}`, false);

        const stale = files.data
          .filter((file) => file.created_at && Date.parse(file.created_at) < cutoff)
          .map((file) => `${folder.name}/${file.name}`);
        if (stale.length === 0) break;

        const deleted = await bucket.remove(stale);
        if (deleted.error) throw new StorageError("STORAGE_FAILED", `Could not delete old recordings: ${deleted.error.message}`, false);
        removed += stale.length;
        if (stale.length < files.data.length) break; // the rest of the folder is newer
      }
    }
    if (folders.data.length < LIST_PAGE) break;
  }
  return removed;
}
