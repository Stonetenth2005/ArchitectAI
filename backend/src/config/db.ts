import pg from "pg";

const connectionString = process.env.DATABASE_URL?.trim();

if (!connectionString) {
  throw new Error("DATABASE_URL is not set. Add it to backend/.env (see .env.example).");
}

// Hosted Postgres (Supabase, Neon, ...) requires TLS; a local server usually has it switched off.
const isLocal = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(connectionString);

/**
 * Connections this process may hold. Every API or worker instance has its own pool, so the total
 * is this times the number of instances; keep it small. Through Supabase's Transaction Pooler
 * (port 6543) a connection is only borrowed for the length of one transaction, which this code
 * is compatible with: it uses no named prepared statements, LISTEN/NOTIFY, or session settings,
 * and every multi-statement unit runs inside BEGIN ... COMMIT on a single client.
 */
const poolMax = Number(process.env.DB_POOL_MAX);

export const pool = new pg.Pool({
  connectionString,
  ssl: isLocal ? undefined : { rejectUnauthorized: false },
  max: Number.isInteger(poolMax) && poolMax > 0 ? poolMax : 10,
  // Idle connections are handed back, so a quiet instance does not sit on pooler slots.
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on("error", (err) => {
  // Errors on idle clients (e.g. the DB restarted) must not crash the process.
  console.error("Unexpected PostgreSQL pool error:", err);
});

const SCHEMA_SQL = `
  -- One row per conversation: the plot plus the latest merged requirements and open questions.
  CREATE TABLE IF NOT EXISTS plan_sessions (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    plot          JSONB,
    requirements  JSONB NOT NULL,
    ambiguities   JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  -- The chat itself, in order: what the user said and what the assistant asked back.
  CREATE TABLE IF NOT EXISTS plan_messages (
    id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id    UUID NOT NULL REFERENCES plan_sessions(id) ON DELETE CASCADE,
    role          TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content       TEXT NOT NULL,
    requirements  JSONB,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE INDEX IF NOT EXISTS idx_plan_messages_session ON plan_messages(session_id, id);

  -- Anonymous device ownership. Rows created before this column existed belong to 'legacy',
  -- which no client can present (the middleware rejects IDs shorter than 8 characters).
  ALTER TABLE plan_sessions
    ADD COLUMN IF NOT EXISTS client_id TEXT NOT NULL DEFAULT 'legacy';
  CREATE INDEX IF NOT EXISTS idx_plan_sessions_client_id ON plan_sessions(client_id);

  -- 'draft' while requirements are being gathered, 'generated' once a plan version exists.
  ALTER TABLE plan_sessions
    ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'draft';

  -- Every generated or improved plan. Nothing is overwritten, so any version can be shown again.
  CREATE TABLE IF NOT EXISTS plan_versions (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id             UUID NOT NULL REFERENCES plan_sessions(id) ON DELETE CASCADE,
    version_number         INT NOT NULL,
    instruction            TEXT,
    requirements_snapshot  JSONB NOT NULL,
    constraints_snapshot   JSONB NOT NULL DEFAULT '[]'::jsonb,
    layout_json            JSONB NOT NULL,
    validation_json        JSONB NOT NULL,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (session_id, version_number)
  );
`;

/** Creates the tables if they don't exist. Safe to run on every boot. */
export async function initDatabase(): Promise<void> {
  await pool.query(SCHEMA_SQL);
}
