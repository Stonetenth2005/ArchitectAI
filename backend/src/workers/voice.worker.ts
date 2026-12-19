import { UnrecoverableError, Worker, type Job } from "bullmq";
import {
  createQueueConnection,
  queueEnabled,
  VOICE_QUEUE_NAME,
  type VoiceJobData,
  type VoiceJobResult,
} from "../config/queue.js";
import { GEMINI_ERROR_RESPONSES, GeminiExtractionError, NoSpeechError } from "../services/gemini.service.js";
import { startSessionFromAudio } from "../services/plan.service.js";

/**
 * Why a job failed, in the same terms as the API's error responses (`source`, `code`, `message`).
 * Stored as JSON in the job's failure reason, which is the only thing BullMQ keeps of an error.
 */
export interface VoiceJobFailure {
  source: "gemini" | "request" | "app";
  code?: string;
  message: string;
}

const GENERIC_FAILURE: VoiceJobFailure = {
  source: "app",
  code: "INTERNAL_ERROR",
  message: "The ArchitectAI server hit an unexpected error. This is an app problem, not the AI service. Please try again.",
};

/** Reads back what describeFailure stored; anything else (a stalled job, say) is a generic app failure. */
export function parseJobFailure(failedReason: string | undefined): VoiceJobFailure {
  try {
    const parsed: unknown = JSON.parse(failedReason ?? "");
    if (typeof parsed === "object" && parsed !== null && "source" in parsed && "message" in parsed) {
      return parsed as VoiceJobFailure;
    }
  } catch {
    // Not one of ours.
  }
  return GENERIC_FAILURE;
}

/** Gemini failures that will be the same on every attempt: a setup problem, not a passing one. */
const PERMANENT_GEMINI_CODES = new Set(["GEMINI_AUTH", "GEMINI_MODEL_NOT_FOUND"]);

function describeFailure(err: unknown): { failure: VoiceJobFailure; retry: boolean } {
  if (err instanceof NoSpeechError) {
    return { failure: { source: "request", code: "NO_SPEECH", message: err.message }, retry: false };
  }
  if (err instanceof GeminiExtractionError) {
    return {
      failure: { source: "gemini", code: err.code, message: GEMINI_ERROR_RESPONSES[err.code].message },
      retry: !PERMANENT_GEMINI_CODES.has(err.code),
    };
  }
  return { failure: GENERIC_FAILURE, retry: true };
}

/** Runs the same code as the synchronous route, so both store sessions identically. */
async function processVoiceJob(job: Job<VoiceJobData, VoiceJobResult>): Promise<VoiceJobResult> {
  try {
    return await startSessionFromAudio(job.data.input, job.data.clientId);
  } catch (err) {
    const { failure, retry } = describeFailure(err);
    // A recognised failure needs one line; only an unexpected one needs its stack.
    console.error(
      `[voice job ${job.id}] attempt ${job.attemptsMade + 1} failed:`,
      failure === GENERIC_FAILURE || !(err instanceof Error) ? err : `${err.name}: ${err.message}`,
    );
    const reason = JSON.stringify(failure);
    // An UnrecoverableError fails the job at once instead of using up its remaining attempts.
    throw retry ? new Error(reason) : new UnrecoverableError(reason);
  }
}

/** If jobs are still running this long after shutdown began, they are abandoned to be retried later. */
const SHUTDOWN_GRACE_MS = 20_000;

export interface VoiceWorkerHandle {
  /** Stops taking jobs, waits for the running ones (up to the grace period), then disconnects. */
  close(): Promise<void>;
}

/** Starts the worker that processes voice-extraction jobs. Returns null when REDIS_URL is not set. */
export function startVoiceWorker(): VoiceWorkerHandle | null {
  if (!queueEnabled) return null;

  const connection = createQueueConnection("voice worker");
  const worker = new Worker<VoiceJobData, VoiceJobResult>(VOICE_QUEUE_NAME, processVoiceJob, {
    connection,
    concurrency: 2,
  });

  worker.on("completed", (job) => {
    console.log(`[voice job ${job.id}] completed -> session ${job.returnvalue.sessionId}`);
  });
  worker.on("failed", (job, err) => {
    if (job && job.attemptsMade < (job.opts.attempts ?? 1) && !(err instanceof UnrecoverableError)) return;
    console.error(`[voice job ${job?.id ?? "?"}] failed for good: ${err.message}`);
  });
  worker.on("error", (err) => {
    console.error("Voice worker error:", err.message);
  });
  console.log("Voice-extraction worker started (concurrency 2)");

  return {
    async close() {
      let timer: NodeJS.Timeout | undefined;
      const graceExpired = new Promise<"expired">((resolve) => {
        timer = setTimeout(() => resolve("expired"), SHUTDOWN_GRACE_MS);
      });
      const closed = worker.close().then(
        () => "closed" as const,
        () => "closed" as const,
      );
      if ((await Promise.race([closed, graceExpired])) === "expired") {
        console.warn("Voice worker still busy at shutdown; abandoning running jobs (BullMQ will retry them as stalled).");
        await worker.close(true).catch(() => {});
      }
      clearTimeout(timer);
      connection.disconnect();
    },
  };
}
