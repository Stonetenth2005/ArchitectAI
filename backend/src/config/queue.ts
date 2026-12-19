import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { ExtractedRequirements, ExtractFromAudioInput } from "../schemas/plan.schema.js";

export const VOICE_QUEUE_NAME = "voice-extraction";

/** What a voice-extraction job carries: the validated request body and the device that sent it. */
export interface VoiceJobData {
  clientId: string;
  input: ExtractFromAudioInput;
}

/** What a finished job hands back: the same `sessionId` and `data` the synchronous route returns. */
export interface VoiceJobResult {
  sessionId: string;
  data: ExtractedRequirements;
}

const redisUrl = process.env.REDIS_URL?.trim();

if (!redisUrl) {
  console.warn("REDIS_URL not set: the voice-extraction job queue is switched off (async extraction answers 503).");
}

/** True when REDIS_URL is set, i.e. the queue and its worker can run. */
export const queueEnabled = Boolean(redisUrl);

/**
 * A new TCP connection for BullMQ. The queue and the worker each need their own, because a
 * worker's connection spends its time blocked waiting for jobs.
 */
export function createQueueConnection(label: string): Redis {
  if (!redisUrl) throw new Error("REDIS_URL is not set");

  const connection = new Redis(redisUrl, {
    // BullMQ requires this: its blocking commands must wait for a reconnect, not give up.
    maxRetriesPerRequest: null,
    ...(redisUrl.startsWith("rediss://") ? { tls: {} } : {}),
  });

  // Without a listener ioredis prints every reconnect failure; one line per distinct problem is enough.
  let lastMessage = "";
  connection.on("error", (err: Error) => {
    if (err.message === lastMessage) return;
    lastMessage = err.message;
    console.error(`Redis (${label}) connection error: ${err.message}`);
  });
  connection.on("ready", () => {
    lastMessage = "";
  });
  return connection;
}

const queueConnection = redisUrl ? createQueueConnection("voice queue") : null;

/** Null when REDIS_URL is not set. */
export const voiceQueue: Queue<VoiceJobData, VoiceJobResult> | null = queueConnection
  ? new Queue<VoiceJobData, VoiceJobResult>(VOICE_QUEUE_NAME, {
      connection: queueConnection,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: { age: 3600, count: 100 },
        removeOnFail: { age: 86400, count: 100 },
      },
    })
  : null;

voiceQueue?.on("error", (err) => {
  console.error("Voice queue error:", err.message);
});

/** Closes the queue and its connection. Safe to call when the queue is off. */
export async function closeVoiceQueue(): Promise<void> {
  if (!voiceQueue || !queueConnection) return;
  await voiceQueue.close().catch(() => {});
  // quit() would wait for a reconnect if Redis is down; disconnect() never hangs.
  queueConnection.disconnect();
}
