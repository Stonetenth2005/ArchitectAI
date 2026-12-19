import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { ZodError } from "zod";
import { VOICE_JOB_NAME, voiceQueue, type VoiceJobData } from "../config/queue.js";
import { AUDIO_EXTENSIONS, createSignedUploadUrl, supabaseAdmin } from "../config/storage.js";
import { generatePlanSchema, improvePlanSchema } from "../schemas/improvement.schema.js";
import {
  clarifyPlanSchema,
  extractFromAudioAsyncSchema,
  extractFromAudioSchema,
  jobIdParamSchema,
  planVersionParamSchema,
  sessionIdParamSchema,
  voiceUploadUrlSchema,
} from "../schemas/plan.schema.js";
import { GEMINI_ERROR_RESPONSES, GeminiExtractionError, NoSpeechError } from "../services/gemini.service.js";
import {
  clarifySession,
  getSession,
  listSessions,
  SessionNotFoundError,
  startSessionFromAudio,
} from "../services/plan.service.js";
import { generatePlan, getPlanVersion, improvePlan, PlanStateError } from "../services/planner.service.js";
import { parseJobFailure } from "../workers/voice.worker.js";

function sendValidationError(res: Response, error: ZodError): void {
  res.status(400).json({
    success: false,
    source: "request",
    message: "Validation failed",
    errors: error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    })),
  });
}

/**
 * Maps known failures to 400 / 404 / 409 / 422 / 429 / 502 / 503 / 504; anything else goes to the
 * central error handler.
 *
 * Every error response says where the problem lies, in `source`:
 * - "gemini": the AI service failed (with `code` naming how);
 * - "request": something about what was sent (no speech, unknown session, a change that cannot be made);
 * - "app": this server itself failed (set by the central error handler).
 */
function handleServiceError(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof NoSpeechError) {
    res.status(400).json({ success: false, source: "request", message: err.message, code: "NO_SPEECH" });
    return;
  }
  if (err instanceof SessionNotFoundError) {
    res.status(404).json({ success: false, source: "request", message: "This plan could not be found on the server." });
    return;
  }
  if (err instanceof PlanStateError) {
    res.status(err.status).json({ success: false, source: "request", message: err.message });
    return;
  }
  if (err instanceof GeminiExtractionError) {
    console.error(`[${err.code}] ${err.message}`, err.details ?? err.cause ?? "");
    const { status, message } = GEMINI_ERROR_RESPONSES[err.code];
    res.status(status).json({ success: false, source: "gemini", message, code: err.code });
    return;
  }
  next(err);
}

export async function extractFromAudio(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = extractFromAudioSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const { sessionId, data } = await startSessionFromAudio(parsed.data, req.clientId);
    res.status(200).json({
      success: true,
      message: "Requirements extracted successfully",
      sessionId,
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}

/** The queue's connection waits for Redis indefinitely; a request must not. */
const QUEUE_TIMEOUT_MS = 5_000;

class QueueUnavailableError extends Error {}

function withQueueTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new QueueUnavailableError("Redis did not answer in time")), QUEUE_TIMEOUT_MS);
  });
  return Promise.race([work, timedOut]).finally(() => clearTimeout(timer));
}

function sendQueueUnavailable(res: Response): void {
  res.status(503).json({
    success: false,
    source: "app",
    code: "QUEUE_UNAVAILABLE",
    message: "Background processing is not available on this server right now. Please try again.",
  });
}

function sendStorageUnavailable(res: Response): void {
  res.status(503).json({
    success: false,
    source: "app",
    code: "STORAGE_UNAVAILABLE",
    message: "Recording uploads are not available on this server right now. Please try again.",
  });
}

/**
 * Hands out a one-time URL for uploading a recording straight to Storage, inside the caller's own
 * folder. The returned audioPath is then sent to /extract-from-audio-async instead of the audio.
 */
export async function voiceUploadUrl(req: Request, res: Response, _next: NextFunction): Promise<void> {
  if (!supabaseAdmin) {
    sendStorageUnavailable(res);
    return;
  }
  const parsed = voiceUploadUrlSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const upload = await createSignedUploadUrl(req.clientId, AUDIO_EXTENSIONS[parsed.data.mimeType]);
    res.status(200).json({ success: true, message: "Upload URL created", ...upload });
  } catch (err) {
    console.error(err);
    sendStorageUnavailable(res);
  }
}

/** Same request as extractFromAudio, but answers at once with a job to poll instead of waiting for Gemini. */
export async function extractFromAudioAsync(req: Request, res: Response, next: NextFunction): Promise<void> {
  // Checked first, so a client can tell this server has no queue without sending a valid recording.
  if (!voiceQueue) {
    sendQueueUnavailable(res);
    return;
  }
  const parsed = extractFromAudioAsyncSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  const { audioBase64, audioPath, mimeType, plot } = parsed.data;
  let input: VoiceJobData["input"];
  if (audioPath !== undefined) {
    // Uploads live in a folder named after the client that asked for the URL; nobody else's may be used.
    if (!audioPath.startsWith(`${req.clientId}/`)) {
      res.status(403).json({ success: false, source: "request", message: "This recording belongs to another device." });
      return;
    }
    if (!supabaseAdmin) {
      sendStorageUnavailable(res);
      return;
    }
    input = { audioPath, mimeType, plot };
  } else {
    // The schema guarantees exactly one of the two is present.
    input = { audioBase64: audioBase64!, mimeType, plot };
  }

  try {
    // A random ID rather than BullMQ's counter, so job IDs cannot be guessed.
    const jobId = randomUUID();
    await withQueueTimeout(voiceQueue.add(VOICE_JOB_NAME, { clientId: req.clientId, input }, { jobId }));
    res.status(202).json({ success: true, message: "Recording queued for processing", jobId, status: "queued" });
  } catch (err) {
    if (err instanceof QueueUnavailableError) {
      sendQueueUnavailable(res);
      return;
    }
    next(err);
  }
}

/** Where a voice-extraction job has got to, and its result or error once it is over. */
export async function getJobById(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = jobIdParamSchema.safeParse(req.params);
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }
  if (!voiceQueue) {
    sendQueueUnavailable(res);
    return;
  }

  try {
    const { jobId } = parsed.data;
    // The state is read before the job, never after: a job that finishes between the two reads is
    // then reported as still running (and picked up by the next poll), instead of as finished
    // with a result or failure reason that the copy read earlier does not have yet.
    const state = await withQueueTimeout(voiceQueue.getJobState(jobId));
    const job = await withQueueTimeout(voiceQueue.getJob(jobId));
    // Another client's job is reported exactly like one that does not exist (or has expired).
    if (!job || !("clientId" in job.data) || job.data.clientId !== req.clientId) {
      res.status(404).json({ success: false, source: "request", message: "This job could not be found. It may have expired." });
      return;
    }

    if (state === "completed") {
      res.status(200).json({ success: true, jobId, status: "completed", result: job.returnvalue });
    } else if (state === "failed") {
      res.status(200).json({ success: true, jobId, status: "failed", error: parseJobFailure(job.failedReason) });
    } else {
      // Waiting, or delayed between retries: still queued as far as the caller is concerned.
      res.status(200).json({ success: true, jobId, status: state === "active" ? "processing" : "queued" });
    }
  } catch (err) {
    if (err instanceof QueueUnavailableError) {
      sendQueueUnavailable(res);
      return;
    }
    next(err);
  }
}

export async function clarify(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = clarifyPlanSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const { sessionId, data } = await clarifySession(parsed.data, req.clientId);
    res.status(200).json({
      success: true,
      message: "Requirements updated successfully",
      sessionId,
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}

export async function getSessionById(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = sessionIdParamSchema.safeParse(req.params);
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const data = await getSession(parsed.data.sessionId, req.clientId);
    res.status(200).json({
      success: true,
      message: "Session fetched successfully",
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}

export async function listPlans(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { data, cacheHit } = await listSessions(req.clientId);
    res.setHeader("X-Cache", cacheHit ? "HIT" : "MISS");
    res.status(200).json({
      success: true,
      message: "Sessions fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}

export async function getPlanVersionByNumber(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = planVersionParamSchema.safeParse(req.params);
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const { data, cacheHit } = await getPlanVersion(parsed.data.sessionId, parsed.data.version, req.clientId);
    res.setHeader("X-Cache", cacheHit ? "HIT" : "MISS");
    res.status(200).json({
      success: true,
      message: "Plan version fetched successfully",
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}

export async function generate(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = generatePlanSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const data = await generatePlan(parsed.data.sessionId, req.clientId);
    res.status(200).json({
      success: true,
      message: "Plan generated successfully",
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}

export async function improve(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = improvePlanSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const data = await improvePlan(parsed.data, req.clientId);
    res.status(200).json({
      success: true,
      message: data.changed
        ? "Plan improved successfully"
        : data.noSpeech
          ? "No clear instruction detected in the audio."
          : "No changes were applied",
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}
