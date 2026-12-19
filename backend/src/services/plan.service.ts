import type { PoolClient } from "pg";
import { pool } from "../config/db.js";
import { cacheDel, cacheGet, cacheSet } from "../config/redis.js";
import type {
  ClarifyPlanInput,
  ExtractedRequirements,
  ExtractFromAudioInput,
  Plot,
} from "../schemas/plan.schema.js";
import { clarifyRequirements, extractRequirementsFromAudio } from "./gemini.service.js";

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Session ${sessionId} not found`);
    this.name = "SessionNotFoundError";
  }
}

/** A value that may have come from the Redis cache instead of the database. */
export interface Cached<T> {
  data: T;
  cacheHit: boolean;
}

const PLANS_LIST_TTL_SECONDS = 120;

const plansListKey = (clientId: string) => `plans:${clientId}`;

/**
 * Drops this client's cached saved-plans list. Call after anything that changes what the list
 * shows: a new session, a clarified session, a new plan version, a deleted plan.
 */
export async function invalidatePlansList(clientId: string): Promise<void> {
  await cacheDel(plansListKey(clientId));
}

export interface PlanTurnResult {
  sessionId: string;
  data: ExtractedRequirements;
}

export interface ChatMessage {
  id: number;
  role: "user" | "assistant";
  content: string;
  /** Requirements as they stood after this assistant turn; absent on user messages. */
  requirements?: ExtractedRequirements;
  createdAt: string;
}

export interface PlanSession {
  sessionId: string;
  status: string;
  plot: Plot | null;
  requirements: ExtractedRequirements;
  ambiguities: string[];
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
}

export interface SessionSummary {
  sessionId: string;
  status: string;
  plot: Plot | null;
  roomCount: number;
  openQuestions: number;
  latestVersionNumber: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRow {
  id: string;
  status: string;
  plot: Plot | null;
  requirements: ExtractedRequirements;
  ambiguities: string[];
  created_at: Date;
  updated_at: Date;
}

interface MessageRow {
  id: string; // BIGINT comes back as a string
  role: "user" | "assistant";
  content: string;
  requirements: ExtractedRequirements | null;
  created_at: Date;
}

/** The assistant's side of the chat: the questions it still needs answered. */
function assistantReply(data: ExtractedRequirements): string {
  return data.ambiguities.length > 0
    ? data.ambiguities.join("\n")
    : "Got it — I have everything I need for now.";
}

async function insertTurn(client: PoolClient, sessionId: string, data: ExtractedRequirements): Promise<void> {
  await client.query(
    `INSERT INTO plan_messages (session_id, role, content, requirements)
     VALUES ($1, 'user', $2, NULL), ($1, 'assistant', $3, $4)`,
    [sessionId, data.transcript, assistantReply(data), JSON.stringify(data)],
  );
}

export async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {
      /* connection may already be broken; the original error is what matters */
    });
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Loads a session only if it belongs to this client. A session owned by someone else is
 * reported exactly like one that does not exist, so IDs cannot be probed.
 */
export async function findOwnedSession(sessionId: string, clientId: string): Promise<SessionRow> {
  const found = await pool.query<SessionRow>(
    `SELECT id, status, plot, requirements, ambiguities, created_at, updated_at
     FROM plan_sessions WHERE id = $1 AND client_id = $2`,
    [sessionId, clientId],
  );
  const session = found.rows[0];
  if (!session) throw new SessionNotFoundError(sessionId);
  return session;
}

/** This client's sessions, most recently updated first. Cached briefly per client. */
export async function listSessions(clientId: string): Promise<Cached<SessionSummary[]>> {
  const key = plansListKey(clientId);
  const cached = await cacheGet<SessionSummary[]>(key);
  if (cached) return { data: cached, cacheHit: true };

  const result = await pool.query<SessionRow & { latest_version: number | null }>(
    `SELECT s.id, s.status, s.plot, s.requirements, s.ambiguities, s.created_at, s.updated_at,
            (SELECT MAX(v.version_number) FROM plan_versions v WHERE v.session_id = s.id) AS latest_version
     FROM plan_sessions s
     WHERE s.client_id = $1
     ORDER BY s.updated_at DESC
     LIMIT 100`,
    [clientId],
  );
  const data = result.rows.map((row) => ({
    sessionId: row.id,
    status: row.status,
    plot: row.plot,
    roomCount: row.requirements.rooms.reduce((sum, room) => sum + room.count, 0),
    openQuestions: row.ambiguities.length,
    latestVersionNumber: row.latest_version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }));
  await cacheSet(key, data, PLANS_LIST_TTL_SECONDS);
  return { data, cacheHit: false };
}

/** First turn: extract requirements from the recording and start a stored conversation. */
export async function startSessionFromAudio(input: ExtractFromAudioInput, clientId: string): Promise<PlanTurnResult> {
  const data = await extractRequirementsFromAudio(input);

  const sessionId = await inTransaction(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO plan_sessions (client_id, plot, requirements, ambiguities)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [
        clientId,
        input.plot ? JSON.stringify(input.plot) : null,
        JSON.stringify(data),
        JSON.stringify(data.ambiguities),
      ],
    );
    const id = inserted.rows[0]!.id;
    await insertTurn(client, id, data);
    return id;
  });
  await invalidatePlansList(clientId);

  return { sessionId, data };
}

/** Later turns: merge the user's answer into the stored requirements and save the new turn. */
export async function clarifySession(input: ClarifyPlanInput, clientId: string): Promise<PlanTurnResult> {
  const session = await findOwnedSession(input.sessionId, clientId);

  const data = await clarifyRequirements({
    plot: session.plot ?? undefined,
    currentRequirements: session.requirements,
    ambiguities: session.ambiguities,
    answerText: input.answerText,
    audioBase64: input.audioBase64,
    mimeType: input.mimeType,
  });

  await inTransaction(async (client) => {
    await client.query(
      `UPDATE plan_sessions SET requirements = $3, ambiguities = $4, updated_at = NOW()
       WHERE id = $1 AND client_id = $2`,
      [session.id, clientId, JSON.stringify(data), JSON.stringify(data.ambiguities)],
    );
    await insertTurn(client, session.id, data);
  });
  // The list shows this session's room count, open questions and last-updated time.
  await invalidatePlansList(clientId);

  return { sessionId: session.id, data };
}

/** The whole stored conversation, oldest message first. */
export async function getSession(sessionId: string, clientId: string): Promise<PlanSession> {
  const session = await findOwnedSession(sessionId, clientId);
  const messages = await pool.query<MessageRow>(
    "SELECT id, role, content, requirements, created_at FROM plan_messages WHERE session_id = $1 ORDER BY id",
    [session.id],
  );

  return {
    sessionId: session.id,
    status: session.status,
    plot: session.plot,
    requirements: session.requirements,
    ambiguities: session.ambiguities,
    createdAt: session.created_at.toISOString(),
    updatedAt: session.updated_at.toISOString(),
    messages: messages.rows.map((row) => ({
      id: Number(row.id),
      role: row.role,
      content: row.content,
      ...(row.requirements ? { requirements: row.requirements } : {}),
      createdAt: row.created_at.toISOString(),
    })),
  };
}
