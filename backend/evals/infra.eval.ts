/**
 * Evals for the parts of the backend around the engine: the Redis cache, the per-client rate
 * limit, the voice-extraction queue, signed audio uploads and the database pool.
 *
 *   npm run eval:infra
 *
 * Unlike the engine evals these are live: the server is started in this process on a free port
 * and driven over HTTP, against whatever DATABASE_URL, Redis and Storage backend/.env points at.
 * A suite whose service is not configured is skipped, not failed.
 *
 * Nothing here calls Gemini. Sessions are inserted directly, recordings are a few bytes long (so
 * they are refused as "no speech" before any AI call), and /generate is deterministic.
 * Everything created is removed at the end: the eval's sessions, cache keys and uploads.
 */
import "dotenv/config";
import "./infra.env.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import app from "../src/app.js";
import { initDatabase, pool } from "../src/config/db.js";
import { closeVoiceQueue, voiceQueue } from "../src/config/queue.js";
import { cacheDel, cacheGet, redis } from "../src/config/redis.js";
import { deleteAudioFile, STORAGE_BUCKET, supabaseAdmin } from "../src/config/storage.js";
import { inTransaction, invalidatePlansList } from "../src/services/plan.service.js";
import { startVoiceWorker } from "../src/workers/voice.worker.js";
import { check, expect, report, skip } from "./harness.js";

const exec = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A new anonymous device. Each suite uses its own, so one suite's rate-limit budget never affects another's. */
const newClient = () => `eval-${randomUUID()}`;
const clients: string[] = [];
const client = () => {
  const id = newClient();
  clients.push(id);
  return id;
};

// Local constants, so that a null check still holds inside the case callbacks below.
const kv = redis;
const queue = voiceQueue;

// ---- Server under test --------------------------------------------------------------------

await initDatabase();
const worker = startVoiceWorker();
const server = app.listen(0);
await new Promise((resolve) => server.once("listening", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/plans`;

interface Reply {
  status: number;
  headers: Headers;
  // The API's envelope; fields differ per route, so cases read what they need.
  body: Record<string, any>;
  ms: number;
}

async function call(method: "GET" | "POST", path: string, clientId: string, body?: unknown): Promise<Reply> {
  const startedAt = performance.now();
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", "x-client-id": clientId },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, any>;
  return { status: response.status, headers: response.headers, body: json, ms: performance.now() - startedAt };
}

const PLOT = { length: 40, breadth: 30, unit: "ft" };
const REQUIREMENTS = {
  transcript: "infra eval",
  rooms: [
    { type: "bedroom", count: 2 },
    { type: "kitchen", count: 1 },
    { type: "living room", count: 1 },
    { type: "bathroom", count: 1 },
  ],
  floors: 1,
  generalPreferences: [],
  ambiguities: [],
};

/** A session with requirements already gathered, as /extract-from-audio would leave it, minus the AI call. */
async function seedSession(clientId: string): Promise<string> {
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO plan_sessions (client_id, plot, requirements, ambiguities) VALUES ($1, $2, $3, '[]') RETURNING id`,
    [clientId, JSON.stringify(PLOT), JSON.stringify(REQUIREMENTS)],
  );
  return inserted.rows[0]!.id;
}

/** Polls a job until it is over (or 30 s pass) and returns the last answer. */
async function waitForJob(jobId: string, clientId: string): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await call("GET", `/jobs/${jobId}`, clientId);
    if (reply.body.status === "completed" || reply.body.status === "failed" || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const ms = (value: number) => `${Math.round(value)} ms`;

// ---- 1. Cache -----------------------------------------------------------------------------

const CACHE = "1. Redis cache (cache-aside)";
if (!kv) {
  skip(CACHE, "all cases", "UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not set");
} else {
  const owner = client();
  const stranger = client();
  let sessionId = "";

  await check(CACHE, "saved-plans list: first read MISS, second HIT, same body", async () => {
    const first = await call("GET", "", owner);
    const second = await call("GET", "", owner);
    expect(first.status === 200 && second.status === 200, `statuses ${first.status}, ${second.status}`);
    expect(first.headers.get("x-cache") === "MISS", `first X-Cache was ${first.headers.get("x-cache")}`);
    expect(second.headers.get("x-cache") === "HIT", `second X-Cache was ${second.headers.get("x-cache")}`);
    expect(JSON.stringify(first.body) === JSON.stringify(second.body), "HIT body differs from MISS body");
  });

  await check(CACHE, "list is cached per client: another client's first read is a MISS", async () => {
    const reply = await call("GET", "", stranger);
    expect(reply.headers.get("x-cache") === "MISS", `X-Cache was ${reply.headers.get("x-cache")}`);
  });

  await check(CACHE, "list key carries a TTL of at most 120 s", async () => {
    const ttl = await kv.ttl(`plans:${owner}`);
    expect(ttl > 0 && ttl <= 120, `TTL was ${ttl}`);
    return `ttl ${ttl} s`;
  });

  await check(CACHE, "invalidatePlansList drops the key: next read is a MISS", async () => {
    await invalidatePlansList(owner);
    const reply = await call("GET", "", owner);
    expect(reply.headers.get("x-cache") === "MISS", `X-Cache was ${reply.headers.get("x-cache")}`);
  });

  await check(CACHE, "/generate invalidates the list: the new version shows on the very next read", async () => {
    sessionId = await seedSession(owner);
    await invalidatePlansList(owner); // the session was inserted behind the API's back
    const before = await call("GET", "", owner);
    const warm = await call("GET", "", owner);
    expect(warm.headers.get("x-cache") === "HIT", "list was not cached before /generate");
    expect(before.body.data[0]?.latestVersionNumber === null, "seeded session already had a version");

    const generated = await call("POST", "/generate", owner, { sessionId });
    expect(generated.status === 200, `/generate answered ${generated.status}: ${generated.body.message}`);

    const after = await call("GET", "", owner);
    expect(after.headers.get("x-cache") === "MISS", `X-Cache after /generate was ${after.headers.get("x-cache")}`);
    expect(after.body.data[0]?.latestVersionNumber === 1, "list still shows no version (stale)");
    expect(after.body.data[0]?.status === "generated", "list still shows the old status (stale)");
  });

  await check(CACHE, "plan version: first read MISS, second HIT, same body", async () => {
    const first = await call("GET", `/sessions/${sessionId}/versions/1`, owner);
    const second = await call("GET", `/sessions/${sessionId}/versions/1`, owner);
    expect(first.status === 200, `answered ${first.status}: ${first.body.message}`);
    expect(first.headers.get("x-cache") === "MISS", `first X-Cache was ${first.headers.get("x-cache")}`);
    expect(second.headers.get("x-cache") === "HIT", `second X-Cache was ${second.headers.get("x-cache")}`);
    expect(JSON.stringify(first.body) === JSON.stringify(second.body), "HIT body differs from MISS body");
    expect(first.body.data.rooms.length >= 5, `expected at least 5 rooms, got ${first.body.data.rooms.length}`);
  });

  await check(CACHE, "plan version key carries a TTL of at most 24 h", async () => {
    const ttl = await kv.ttl(`plan:${sessionId}:v1`);
    expect(ttl > 86_000 && ttl <= 86_400, `TTL was ${ttl}`);
    return `ttl ${ttl} s`;
  });

  await check(CACHE, "a cached version is still private: another client gets 404, not the cached plan", async () => {
    const reply = await call("GET", `/sessions/${sessionId}/versions/1`, stranger);
    expect(reply.status === 404, `another client got ${reply.status}`);
    expect(reply.body.data === undefined, "the plan leaked in the body");
  });

  await check(CACHE, "a version that does not exist is 404 and is not cached", async () => {
    const reply = await call("GET", `/sessions/${sessionId}/versions/99`, owner);
    expect(reply.status === 404, `answered ${reply.status}`);
    expect((await cacheGet(`plan:${sessionId}:v99`)) === null, "a missing version was cached");
  });

  await check(CACHE, "latency: HIT against MISS over 8 reads each", async () => {
    const hits: number[] = [];
    const misses: number[] = [];
    for (let i = 0; i < 8; i++) {
      await invalidatePlansList(owner);
      misses.push((await call("GET", "", owner)).ms);
      hits.push((await call("GET", "", owner)).ms);
    }
    return `median MISS ${ms(median(misses))} (Redis read + Postgres + Redis write), median HIT ${ms(median(hits))} (Redis read)`;
  });
}

// ---- 2. Rate limit ------------------------------------------------------------------------

const LIMIT = "2. Per-client rate limit (Redis sliding window)";
if (!kv) {
  skip(LIMIT, "all cases", "UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not set");
} else {
  const noisy = client();
  const quiet = client();
  // An empty body is refused by validation (400) after the limiter has counted it: no AI call, no cost.
  const hit = (clientId: string) => call("POST", "/generate", clientId, {});

  await check(LIMIT, "10 requests in a minute pass, then the client is refused with 429", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 14; i++) statuses.push((await hit(noisy)).status);
    const firstRefusal = statuses.indexOf(429);
    expect(statuses.slice(0, 10).every((status) => status === 400), `first ten were ${statuses.slice(0, 10).join(",")}`);
    // A sliding window weighs the previous minute by how much of it is still in view, so a burst
    // that straddles a minute boundary can be allowed one or two more than ten. Never many more.
    expect(firstRefusal >= 10 && firstRefusal <= 12, `first 429 was request ${firstRefusal + 1}: ${statuses.join(",")}`);
    expect(statuses.slice(firstRefusal).every((status) => status === 429), `a request got through after a 429: ${statuses.join(",")}`);
    return `first 429 on request ${firstRefusal + 1}`;
  });

  await check(LIMIT, "429 carries the error envelope and a Retry-After", async () => {
    const reply = await hit(noisy);
    expect(reply.status === 429, `answered ${reply.status}`);
    const { error, success, source, code, message } = reply.body;
    expect(error === "Too many requests, please wait a moment." && message === error, "error/message text is wrong");
    expect(success === false && source === "app" && code === "RATE_LIMITED", "envelope fields are wrong");
    const retryAfter = Number(reply.headers.get("retry-after"));
    expect(retryAfter >= 1 && retryAfter <= 60, `Retry-After was ${reply.headers.get("retry-after")}`);
    return `Retry-After ${retryAfter} s`;
  });

  await check(LIMIT, "the limit is per client: a different client is not throttled", async () => {
    const reply = await hit(quiet);
    expect(reply.status === 400, `a fresh client got ${reply.status}`);
  });

  await check(LIMIT, "upload-URL requests are counted apart from the AI routes", async () => {
    // `noisy` has used up its AI allowance; asking for an upload slot must still be allowed.
    const reply = await call("POST", "/voice-upload-url", noisy, {});
    expect(reply.status !== 429, "the upload route shares the AI counter");
  });

  await check(LIMIT, "cheap reads are not limited per client", async () => {
    const reply = await call("GET", "", noisy);
    expect(reply.status === 200, `list answered ${reply.status} for a throttled client`);
  });
}

// ---- 3. Queue -----------------------------------------------------------------------------

const QUEUE = "3. Voice-extraction queue (BullMQ)";
/** Four bytes of nothing: refused as "no speech" before any call to Gemini. */
const SILENT_CLIP = { audioBase64: "AAAA", mimeType: "audio/wav" };

if (!queue) {
  skip(QUEUE, "all cases", "REDIS_URL not set");
} else {
  const owner = client();
  const stranger = client();
  let jobId = "";

  await check(QUEUE, "job options: 3 attempts, exponential backoff from 2 s, bounded retention", () => {
    const options = queue.defaultJobOptions;
    expect(options.attempts === 3, `attempts ${options.attempts}`);
    expect(JSON.stringify(options.backoff) === JSON.stringify({ type: "exponential", delay: 2000 }), "backoff differs");
    expect(JSON.stringify(options.removeOnComplete) === JSON.stringify({ age: 3600, count: 100 }), "removeOnComplete differs");
    expect(JSON.stringify(options.removeOnFail) === JSON.stringify({ age: 86400, count: 100 }), "removeOnFail differs");
  });

  await check(QUEUE, "enqueue answers 202 at once with a UUID job ID", async () => {
    const reply = await call("POST", "/extract-from-audio-async", owner, SILENT_CLIP);
    expect(reply.status === 202, `answered ${reply.status}: ${reply.body.message}`);
    expect(reply.body.success === true && reply.body.status === "queued", "body is not { success, status: queued }");
    expect(UUID.test(reply.body.jobId), `jobId ${reply.body.jobId} is not a UUID`);
    jobId = reply.body.jobId;
    return `answered in ${ms(reply.ms)}`;
  });

  await check(QUEUE, "the worker runs the job; a silent clip ends as failed / NO_SPEECH", async () => {
    const startedAt = Date.now();
    const reply = await waitForJob(jobId, owner);
    expect(reply.body.status === "failed", `job ended as ${reply.body.status}`);
    expect(reply.body.error?.code === "NO_SPEECH" && reply.body.error?.source === "request", `error was ${JSON.stringify(reply.body.error)}`);
    expect(reply.body.result === undefined, "a failed job carried a result");
    return `over in ${ms(Date.now() - startedAt)}`;
  });

  await check(QUEUE, "a permanent failure is not retried", async () => {
    const job = await queue.getJob(jobId);
    expect(job, "job is gone");
    expect(job.attemptsMade === 1, `attempts made: ${job.attemptsMade}`);
  });

  await check(QUEUE, "a job is private: another client gets 404", async () => {
    const reply = await call("GET", `/jobs/${jobId}`, stranger);
    expect(reply.status === 404, `another client got ${reply.status}`);
    expect(reply.body.status === undefined && reply.body.error === undefined, "job details leaked");
  });

  await check(QUEUE, "an unknown job is 404, a malformed job ID is 400", async () => {
    const unknown = await call("GET", `/jobs/${randomUUID()}`, owner);
    const malformed = await call("GET", "/jobs/42", owner);
    expect(unknown.status === 404, `unknown job answered ${unknown.status}`);
    expect(malformed.status === 400, `malformed ID answered ${malformed.status}`);
  });

  await check(QUEUE, "the body must carry exactly one of audioBase64 and audioPath", async () => {
    const neither = await call("POST", "/extract-from-audio-async", owner, { mimeType: "audio/wav" });
    const both = await call("POST", "/extract-from-audio-async", owner, {
      ...SILENT_CLIP,
      audioPath: `${owner}/${randomUUID()}.wav`,
    });
    expect(neither.status === 400 && both.status === 400, `answered ${neither.status}, ${both.status}`);
  });

  await check(QUEUE, "the synchronous route is unchanged: same clip, same error, in the response itself", async () => {
    const reply = await call("POST", "/extract-from-audio", owner, SILENT_CLIP);
    expect(reply.status === 400 && reply.body.code === "NO_SPEECH", `answered ${reply.status} ${reply.body.code}`);
  });

  await check(QUEUE, "status is never reported ahead of its result: 30 polls racing a job's end", async () => {
    // Regression: the endpoint used to read the job and then its state, so a job that failed in
    // between was reported as failed with no reason (shown to the user as an internal error).
    const racer = client();
    let finishedPolls = 0;
    for (let round = 0; round < 3; round++) {
      const enqueued = await call("POST", "/extract-from-audio-async", racer, SILENT_CLIP);
      expect(enqueued.status === 202, `enqueue answered ${enqueued.status}`);
      const polls = await Promise.all(
        Array.from({ length: 10 }, async (_unused, index) => {
          await new Promise((resolve) => setTimeout(resolve, index * 60));
          return call("GET", `/jobs/${enqueued.body.jobId}`, racer);
        }),
      );
      for (const poll of polls) {
        if (poll.body.status !== "failed") continue;
        finishedPolls++;
        expect(poll.body.error?.code === "NO_SPEECH", `a poll saw failed with ${JSON.stringify(poll.body.error)}`);
      }
      await waitForJob(enqueued.body.jobId, racer);
    }
    return `${finishedPolls} of 30 polls saw the finished job, each with its real error`;
  });

  await check(QUEUE, "5 jobs enqueued together are all processed (concurrency 2)", async () => {
    const many = client();
    const startedAt = Date.now();
    const enqueued = await Promise.all(
      Array.from({ length: 5 }, () => call("POST", "/extract-from-audio-async", many, SILENT_CLIP)),
    );
    expect(enqueued.every((reply) => reply.status === 202), `statuses ${enqueued.map((reply) => reply.status).join(",")}`);
    const finished = await Promise.all(enqueued.map((reply) => waitForJob(reply.body.jobId, many)));
    expect(
      finished.every((reply) => reply.body.status === "failed" && reply.body.error?.code === "NO_SPEECH"),
      `jobs ended as ${finished.map((reply) => `${reply.status} ${reply.body.status ?? reply.body.message}`).join("; ")}`,
    );
    expect(new Set(enqueued.map((reply) => reply.body.jobId)).size === 5, "job IDs are not distinct");
    return `all over in ${ms(Date.now() - startedAt)}`;
  });
}

// ---- 4. Signed uploads --------------------------------------------------------------------

const STORAGE = "4. Signed audio uploads (Supabase Storage)";
if (!supabaseAdmin) {
  skip(STORAGE, "all cases", "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set");
} else {
  const owner = client();
  const stranger = client();
  const bucket = supabaseAdmin.storage.from(STORAGE_BUCKET);
  let audioPath = "";
  let uploadUrl = "";

  await check(STORAGE, "upload URL: 200 with a path inside the caller's own folder", async () => {
    const reply = await call("POST", "/voice-upload-url", owner, { mimeType: "audio/m4a" });
    expect(reply.status === 200, `answered ${reply.status}: ${reply.body.message}`);
    ({ audioPath, uploadUrl } = reply.body);
    expect(typeof reply.body.token === "string" && reply.body.token.length > 0, "no token");
    expect(audioPath.startsWith(`${owner}/`) && audioPath.endsWith(".m4a"), `audioPath was ${audioPath}`);
    expect(UUID.test(audioPath.slice(owner.length + 1, -4)), "file name is not a UUID");
    expect(uploadUrl.includes(`/${STORAGE_BUCKET}/${audioPath}`), "uploadUrl does not point at that path");
  });

  await check(STORAGE, "an unsupported mime type is refused", async () => {
    const reply = await call("POST", "/voice-upload-url", owner, { mimeType: "video/mp4" });
    expect(reply.status === 400, `answered ${reply.status}`);
  });

  await check(STORAGE, "the signed URL accepts a raw PUT with no other credentials", async () => {
    const response = await fetch(uploadUrl, { method: "PUT", headers: { "Content-Type": "audio/m4a" }, body: new Uint8Array(16) });
    expect(response.ok, `PUT answered ${response.status}`);
    const stored = await bucket.download(audioPath);
    expect(!stored.error && stored.data.size === 16, "the file is not in the bucket");
  });

  await check(STORAGE, "another client cannot submit this client's recording (403)", async () => {
    const reply = await call("POST", "/extract-from-audio-async", stranger, { audioPath, mimeType: "audio/m4a" });
    expect(reply.status === 403, `answered ${reply.status}`);
  });

  await check(STORAGE, "a path that climbs out of the folder is refused (400)", async () => {
    const reply = await call("POST", "/extract-from-audio-async", stranger, {
      audioPath: `${stranger}/../${audioPath}`,
      mimeType: "audio/m4a",
    });
    expect(reply.status === 400, `answered ${reply.status}`);
  });

  if (!queue) {
    skip(STORAGE, "worker downloads, processes and deletes the upload", "REDIS_URL not set");
  } else {
    await check(STORAGE, "by audioPath: the job carries the path, not the audio, and the worker fetches the file", async () => {
      const enqueued = await call("POST", "/extract-from-audio-async", owner, { audioPath, mimeType: "audio/m4a" });
      expect(enqueued.status === 202, `enqueue answered ${enqueued.status}: ${enqueued.body.message}`);
      const job = await queue.getJob(enqueued.body.jobId);
      expect(job && !("audioBase64" in (job.data as { input: object }).input), "the job payload carries the audio");
      const reply = await waitForJob(enqueued.body.jobId, owner);
      // 16 bytes of nothing: reaching NO_SPEECH proves the file was fetched and handed to extraction.
      expect(reply.body.error?.code === "NO_SPEECH", `job ended as ${reply.body.status} ${JSON.stringify(reply.body.error)}`);
    });

    await check(STORAGE, "the upload is deleted once its job is over", async () => {
      const stored = await bucket.download(audioPath);
      expect(stored.error, "the file is still in the bucket");
    });

    await check(STORAGE, "a path with nothing uploaded fails as UPLOAD_NOT_FOUND, without retries", async () => {
      const enqueued = await call("POST", "/extract-from-audio-async", owner, { audioPath, mimeType: "audio/m4a" });
      const reply = await waitForJob(enqueued.body.jobId, owner);
      expect(reply.body.error?.code === "UPLOAD_NOT_FOUND", `error was ${JSON.stringify(reply.body.error)}`);
      const job = await queue.getJob(enqueued.body.jobId);
      expect(job?.attemptsMade === 1, `attempts made: ${job?.attemptsMade}`);
    });

    await check(STORAGE, "the daily sweep of orphaned uploads is scheduled", async () => {
      const schedulers = await queue.getJobSchedulers();
      const sweep = schedulers.find((scheduler) => scheduler.key === "orphaned-audio-cleanup");
      expect(sweep, "no scheduler named orphaned-audio-cleanup");
      expect(sweep.pattern === "30 3 * * *", `pattern was ${sweep.pattern}`);
    });
  }
  await deleteAudioFile(audioPath);
}

// ---- 5. Database pool ---------------------------------------------------------------------

const POOL = "5. Database pool (Transaction Pooler readiness)";
{
  const max = pool.options.max!;
  const port = new URL(process.env.DATABASE_URL!).port || "5432";

  await check(POOL, "pool is bounded: max from DB_POOL_MAX (default 10), 30 s idle, 10 s connect timeout", () => {
    const wanted = Number(process.env.DB_POOL_MAX) > 0 ? Number(process.env.DB_POOL_MAX) : 10;
    expect(max === wanted, `max is ${max}, expected ${wanted}`);
    expect(pool.options.idleTimeoutMillis === 30_000, `idleTimeoutMillis ${pool.options.idleTimeoutMillis}`);
    expect(pool.options.connectionTimeoutMillis === 10_000, `connectionTimeoutMillis ${pool.options.connectionTimeoutMillis}`);
    return `max ${max}, database port ${port}${port === "6543" ? " (transaction pooler)" : ""}`;
  });

  await check(POOL, `${max * 4} queries at once all complete on at most ${max} connections`, async () => {
    const startedAt = Date.now();
    let peak = 0;
    const watch = setInterval(() => (peak = Math.max(peak, pool.totalCount)), 5);
    const results = await Promise.all(
      Array.from({ length: max * 4 }, (_unused, index) => pool.query<{ n: number }>("SELECT $1::int AS n", [index])),
    );
    clearInterval(watch);
    peak = Math.max(peak, pool.totalCount);
    expect(results.every((result, index) => result.rows[0]!.n === index), "a query got another query's answer");
    expect(peak <= max, `pool grew to ${peak} connections`);
    return `peak ${peak} connections, ${ms(Date.now() - startedAt)}`;
  });

  await check(POOL, "a failed transaction leaves nothing behind (BEGIN ... ROLLBACK on one connection)", async () => {
    const ghost = newClient();
    const outcome = await inTransaction(async (connection) => {
      await connection.query(`INSERT INTO plan_sessions (client_id, requirements) VALUES ($1, '{}')`, [ghost]);
      throw new Error("eval rollback");
    }).catch((err: Error) => err.message);
    expect(outcome === "eval rollback", `transaction ended with ${outcome}`);
    const left = await pool.query("SELECT 1 FROM plan_sessions WHERE client_id = $1", [ghost]);
    expect(left.rowCount === 0, "the rolled-back row is in the table");
  });

  await check(POOL, "interleaved transactions do not see each other's uncommitted rows", async () => {
    const mine = client();
    await Promise.all(
      Array.from({ length: 6 }, (_unused, index) =>
        inTransaction(async (connection) => {
          const tag = `${mine}-${index}`;
          await connection.query(`INSERT INTO plan_sessions (client_id, requirements) VALUES ($1, '{}')`, [tag]);
          await new Promise((resolve) => setTimeout(resolve, 50));
          const seen = await connection.query<{ client_id: string }>(
            "SELECT client_id FROM plan_sessions WHERE client_id LIKE $1",
            [`${mine}-%`],
          );
          expect(seen.rowCount === 1 && seen.rows[0]!.client_id === tag, `transaction ${index} saw ${seen.rowCount} rows`);
          throw new Error("rollback");
        }).catch((err: Error) => {
          if (err.message !== "rollback") throw err;
        }),
      ),
    );
  });

  await check(POOL, "6 simultaneous /generate calls on one session get versions 1 to 6 (row lock holds)", async () => {
    const owner = client();
    const sessionId = await seedSession(owner);
    const replies = await Promise.all(Array.from({ length: 6 }, () => call("POST", "/generate", owner, { sessionId })));
    expect(replies.every((reply) => reply.status === 200), `statuses ${replies.map((reply) => reply.status).join(",")}`);
    const versions = replies.map((reply) => reply.body.data.versionNumber as number).sort((a, b) => a - b);
    expect(versions.join(",") === "1,2,3,4,5,6", `versions were ${versions.join(",")}`);
    const stored = await pool.query("SELECT 1 FROM plan_versions WHERE session_id = $1", [sessionId]);
    expect(stored.rowCount === 6, `${stored.rowCount} versions stored`);
  });

  await check(POOL, "idle connections are handed back after the 30 s timeout", async () => {
    const before = pool.totalCount;
    expect(pool.waitingCount === 0, `${pool.waitingCount} callers still waiting`);
    await new Promise((resolve) => setTimeout(resolve, 31_500));
    expect(pool.totalCount === 0, `${pool.totalCount} connections still open after 31.5 s idle`);
    return `${before} open before, 0 after`;
  });
}

// ---- 6. Fail-open -------------------------------------------------------------------------

const FAIL_OPEN = "6. Degraded modes (separate process)";
{
  type Outcome = {
    redisConfigured: boolean;
    cacheThrew: boolean;
    cached: unknown;
    cacheMs: number;
    nextCalled: boolean;
    statusSent: number | null;
    limiterMs: number;
    queueEnabled: boolean;
    queueIsNull: boolean;
    storageIsNull: boolean;
  };

  const runChild = async (restUrl: string): Promise<Outcome> => {
    const { stdout } = await exec(process.execPath, ["--import", "tsx", "evals/fail-open.child.ts"], {
      env: {
        ...process.env,
        UPSTASH_REDIS_REST_URL: restUrl,
        UPSTASH_REDIS_REST_TOKEN: restUrl ? "eval" : "",
        REDIS_URL: "",
        SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
      },
      timeout: 60_000,
    });
    return JSON.parse(stdout.trim().split("\n").at(-1)!) as Outcome;
  };

  await check(FAIL_OPEN, "nothing configured: cache is a no-op, limiter lets the request through", async () => {
    const outcome = await runChild("");
    expect(!outcome.redisConfigured, "redis was not null");
    expect(!outcome.cacheThrew && outcome.cached === null, "a cache helper threw or returned a value");
    expect(outcome.nextCalled && outcome.statusSent === null, "the limiter did not call next()");
  });

  await check(FAIL_OPEN, "nothing configured: queue and storage are null, so their routes answer 503", async () => {
    const outcome = await runChild("");
    expect(!outcome.queueEnabled && outcome.queueIsNull, "the queue was created without REDIS_URL");
    expect(outcome.storageIsNull, "the storage client was created without its variables");
  });

  await check(FAIL_OPEN, "Redis unreachable: cache helpers swallow the failure quickly", async () => {
    const outcome = await runChild("https://127.0.0.1:9");
    expect(outcome.redisConfigured, "redis was null");
    expect(!outcome.cacheThrew && outcome.cached === null, "a cache helper threw or returned a value");
    expect(outcome.cacheMs < 6_000, `three cache calls took ${outcome.cacheMs} ms`);
    return `set + get + del gave up in ${ms(outcome.cacheMs)}`;
  });

  await check(FAIL_OPEN, "Redis unreachable: the limiter fails open", async () => {
    const outcome = await runChild("https://127.0.0.1:9");
    expect(outcome.nextCalled && outcome.statusSent === null, "the limiter did not call next()");
    expect(outcome.limiterMs < 4_000, `the limiter took ${outcome.limiterMs} ms`);
    return `let through after ${ms(outcome.limiterMs)}`;
  });
}

// ---- Clean up and report ------------------------------------------------------------------

async function cleanUp(): Promise<void> {
  // Sessions the eval created (and, by cascade, their versions and messages).
  const sessions = await pool.query<{ id: string; client_id: string }>(
    "DELETE FROM plan_sessions WHERE client_id LIKE 'eval-%' RETURNING id, client_id",
  );
  const keys = [
    ...clients.map((id) => `plans:${id}`),
    ...sessions.rows.flatMap((row) => Array.from({ length: 6 }, (_unused, index) => `plan:${row.id}:v${index + 1}`)),
  ];
  for (let i = 0; i < keys.length; i += 50) await cacheDel(...keys.slice(i, i + 50));
}

await cleanUp().catch((err: unknown) => console.error("Clean-up failed:", err));
await new Promise((resolve) => server.close(resolve));
await worker?.close();
await closeVoiceQueue();
await pool.end();

report("ArchitectAI infrastructure evals");
process.exit(process.exitCode ?? 0);
