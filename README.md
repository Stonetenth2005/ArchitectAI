# ArchitectAI

Voice to floor plan. Describe a home out loud (English, Hindi or Hinglish), answer a few questions, and get a dimensioned 2D floor plan that you can keep changing by voice or text.

The LLM never draws. It only turns speech into structured intent; a deterministic TypeScript engine computes every coordinate, and an independent validator checks the result before it is stored.

| | |
|---|---|
| Mobile app | Expo SDK 58, React Native 0.88, React 19, Expo Router, `react-native-svg`, Reanimated 4 |
| Backend | Node 22, Express 5, TypeScript, Zod 4, PostgreSQL (`pg`) |
| Scaling | Upstash Redis (cache, per-client rate limit), BullMQ on Redis (voice-extraction queue), Supabase Storage (signed audio uploads), Supabase Transaction Pooler |
| AI | Google Gemini via `@google/genai` (default `gemini-3.5-flash-lite`), JSON mode, temperature 0 |
| Hosting | Backend on Render: `https://architectai-tlda.onrender.com` (the app uses this URL by default) |
| Android build | EAS Build, `preview` profile produces an installable APK (package `com.architectai.app`) |

## Contents

1. [System architecture](#1-system-architecture)
2. [Request flows](#2-request-flows)
3. [Layout engine](#3-layout-engine)
4. [Data model](#4-data-model)
5. [App screens](#5-app-screens)
6. [API](#6-api)
7. [Caching, queue and pool](#7-caching-queue-and-pool)
8. [Evals](#8-evals)
9. [Security](#9-security)
10. [Run it](#10-run-it)
11. [Repository layout](#11-repository-layout)
12. [Known limits](#12-known-limits)

## 1. System architecture

```mermaid
flowchart LR
  subgraph Device["Phone (Expo app)"]
    UI["Screens<br/>src/app/index.tsx"]
    REC["useVoiceRecorder<br/>expo-audio, m4a file"]
    SVG["FloorPlanSvg<br/>react-native-svg"]
    CID["Client ID<br/>expo-secure-store"]
    CACHE["Plan cache<br/>AsyncStorage"]
    API["API client<br/>src/services/api.ts"]
  end

  subgraph Server["Backend (Express 5)"]
    MW["Rate limits (per IP, per client),<br/>JSON body 5 MB, x-client-id check"]
    CTRL["Controllers<br/>Zod request validation"]
    PLAN["plan.service<br/>sessions and chat"]
    PLANNER["planner.service<br/>generate and improve"]
    GEM["gemini.service<br/>prompts, retries, Zod output check"]
    ENG["Layout engine<br/>pure TypeScript"]
    WORKER["voice.worker<br/>BullMQ, concurrency 2"]
  end

  DB[("PostgreSQL via Transaction Pooler<br/>sessions, messages, versions")]
  REDIS[("Redis (Upstash)<br/>cache, rate-limit counters, job queue")]
  STORE[("Supabase Storage<br/>uploaded recordings")]
  LLM["Google Gemini"]

  UI --> REC --> API
  UI --> SVG
  API --> CID
  API <--> CACHE
  API -- "HTTPS JSON" --> MW --> CTRL
  API -- "PUT recording (signed URL)" --> STORE
  MW <--> REDIS
  CTRL --> PLAN --> GEM
  CTRL --> PLANNER --> GEM
  CTRL -- "enqueue, poll" --> REDIS
  REDIS -- "jobs" --> WORKER
  WORKER --> STORE
  WORKER --> PLAN
  PLANNER --> ENG
  PLAN <--> REDIS
  PLANNER <--> REDIS
  PLAN --> DB
  PLANNER --> DB
  GEM -- "audio + prompt, JSON back" --> LLM
```

Redis, the queue and Storage are optional. Without their environment variables the server still boots and the original synchronous routes work; see [section 7](#7-caching-queue-and-pool).

Division of responsibility:

| Component | Does | Never does |
|---|---|---|
| Gemini | Transcribes audio; extracts rooms, counts, preferences; writes clarifying questions; translates a change request into a patch | Outputs coordinates, sizes or geometry. No patch field can carry plot dimensions |
| Layout engine | Sizes rooms, packs and solves the layout, places doors, validates | Calls the network or the database. Same input, same output |
| Backend services | Own sessions, versions, ownership checks, error mapping | Store a plan that failed validation |
| App | Records audio, renders the plan as SVG, caches the latest drawing per session | Computes layout |

## 2. Request flows

### 2.1 First plan

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant A as App
  participant B as Backend
  participant S as Storage
  participant Q as Queue + worker
  participant G as Gemini
  participant E as Engine
  participant D as PostgreSQL

  U->>A: Plot size, then speaks the brief
  A->>B: POST /voice-upload-url (mimeType)
  B-->>A: uploadUrl, audioPath
  A->>S: PUT recording (streamed from disk)
  A->>B: POST /extract-from-audio-async (audioPath, plot)
  B->>Q: enqueue job
  B-->>A: 202 jobId
  Q->>S: download recording
  Q->>G: audio + extraction prompt
  G-->>Q: transcript, rooms, questions (JSON)
  Q->>Q: Zod check, drop room-size questions
  Q->>D: insert session + first chat turn
  Q->>S: delete recording
  loop every 1.5 s, up to 90 s
    A->>B: GET /jobs/:jobId
    B-->>A: queued, processing, completed or failed
  end
  Note over A,B: completed carries sessionId, requirements, questions

  loop until the user taps Generate
    U->>A: Answer (typed or spoken)
    A->>B: POST /clarify
    B->>D: load session
    B->>G: current requirements + open questions + answer
    G-->>B: merged requirements, remaining questions
    B->>D: update session, append turn
    B-->>A: updated requirements
  end

  U->>A: Generate
  A->>B: POST /generate
  B->>D: load session
  B->>E: buildPlan(plot, requirements)
  E-->>B: rooms, doors, validation
  alt validation.isValid
    B->>D: insert plan version 1
    B-->>A: plan
    A->>A: render SVG, cache plan
  else does not fit the plot
    B-->>A: 422 with the reasons
  end
```

`/generate` makes no LLM call. The full-screen loading screen is shown only for this first drawing.

While the first recording is processed the app shows where it has got to: "Uploading audio…", "Queued…", "Analyzing floor plan brief…". If the server has no Storage or no queue (503 `STORAGE_UNAVAILABLE` / `QUEUE_UNAVAILABLE`, or 404 from a server that predates these routes), or Storage itself refuses the upload, the app sends the same recording inline to the synchronous `POST /extract-from-audio`, which does the worker's steps inside the request. Voice answers (`/clarify`) and voice changes (`/improve`) are always sent inline.

### 2.2 Changing a plan

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant A as App
  participant B as Backend
  participant G as Gemini
  participant E as Engine
  participant D as PostgreSQL

  U->>A: "Move the pooja room left of bedroom 1"
  A->>B: POST /improve (text or audio)
  B->>D: load session + latest version
  B->>G: room ids, current rules, current doors, instruction
  G-->>B: patch (JSON, no geometry)
  B->>E: applyImprovementPatch(state, patch)
  alt plot change requested
    B-->>A: changed false, "plot is locked"
  else nothing to change, or no speech
    B-->>A: changed false, reason
  else patch applies
    B->>E: buildPlan(state, previousRooms, swaps, lockedPlot)
    E-->>B: rooms, doors, validation
    alt valid
      B->>D: insert next version + chat turn
      B-->>A: changed true, new plan
    else does not fit
      B-->>A: changed false, current plan + reasons
    end
  end
```

A refused change never creates a version. The plan the user is looking at stays on screen while a change is processed.

What a change request can do (fields of the patch, `backend/src/schemas/improvement.schema.ts`):

| Request | Patch field | Example |
|---|---|---|
| Add rooms | `addRooms` | "add a study" |
| Remove rooms | `removeRoomIds` | "remove the store room" |
| Resize a room | `resizeRooms` (preset, exact area, exact width or depth, a delta in feet, fill to the plot edge) | "make the kitchen 2 ft wider" |
| Place a room | `addConstraints`: `relative`, `adjacent`, `compass`, `edge` | "kitchen in the south-east corner" |
| Swap two rooms | `addConstraints`: `swap` | "swap bedroom 1 and the kitchen" |
| Drop an earlier rule | `removeConstraintIndexes` | "the pooja room can go anywhere" |
| Add a door | `addDoors` (optional width, 2 to 6 ft) | "add a door between the kitchen and the dining room" |
| Remove a door | `removeDoors` | "remove the kitchen door", "darwaza hata do" |
| Change the plot | `plotChangeRequested` | always refused; the plot is locked after the first plan |

## 3. Layout engine

`backend/src/engine/`. Units are feet. Origin is the front-left corner of the plot; `x` runs along the frontage, `y` runs front to back.

```mermaid
flowchart TD
  IN["Requirements or patched PlanState"] --> SIZE
  SIZE["sizing.ts<br/>target area per room type, size preference,<br/>stated minimums, scale down to 90% area budget"] --> SWAPQ{"swap requested?"}
  SWAPQ -- yes --> SWAP["swap.ts<br/>exchange the two rooms' slots on the previous drawing,<br/>reverse or drop rules the swap breaks"]
  SWAPQ -- no --> SOLVE
  SWAP --> SOLVE

  subgraph SOLVE["solver.ts: deterministic hill climb over room order"]
    direction TB
    ORDER["candidate order<br/>(move one room, or swap a pair)"] --> PACK["layout.ts<br/>shelf packing into rows, front to back,<br/>shrink steps 100% to 60%"]
    PACK --> FILL["fill.ts<br/>stretch rows to the plot width and depth,<br/>then deepen each room into free space,<br/>within aspect and area caps"]
    FILL --> SCORE["penalty = hard violations + unmet rules<br/>+ shrink + zone order + movement from previous plan"]
    SCORE --> ORDER
  end

  SOLVE --> DOORS["doors.ts<br/>main entrance, attached baths, circulation,<br/>user door changes, reachability repair"]
  DOORS --> VAL["validator.ts<br/>bounds, pairwise overlap, locked plot,<br/>every rule re-evaluated on final coordinates"]
  VAL --> OUT{"isValid?"}
  OUT -- yes --> STORE["stored as a new version"]
  OUT -- no --> REFUSE["refused, current version stands"]
```

| Module | Responsibility |
|---|---|
| `sizing.ts` | Room-type table (standard area, aspect, minimum side, zone), aliases (`hall`, `mandir`, `washroom`...), unit conversion, requirement expansion (`bedroom x2` becomes `bedroom_1`, `bedroom_2`) |
| `layout.ts` | Shelf packing. Rooms in a row start where the previous one ended, and a row starts behind every earlier room it overlaps side to side, so overlap is impossible by construction. Rooms in a row share a front edge but each keeps its own depth |
| `fill.ts` | Plot-fill pass: rows are stretched to the plot, then each room is deepened on its own into the free space behind or in front of it, stopped only by the plot boundary or a room whose x span overlaps its own. Skipped if it would cost a rule or validity |
| `solver.ts` | Searches room orders. When changing an existing plan the search is minimum-perturbation: rooms pay for leaving their previous row |
| `constraints.ts` | One evaluator for `relative`, `adjacent`, `compass`, `edge` rules, shared by solver and validator |
| `patch.ts` | Applies an LLM patch to the plan state: resolves spoken room names, replaces contradicting rules, enforces the plot lock |
| `swap.ts` | Carries out "swap A and B" directly on the previous drawing |
| `doors.ts` | Door placement from final room positions. Every room is reachable from the entrance unless the user removed its only possible door; a removed door is never put back automatically |
| `validator.ts` | Independent re-check of the finished layout |

### Doors

Doors are derived from the final room positions on every build, in this order:

1. Attached rooms (for example an attached bathroom) open into the room they belong to.
2. Rooms open onto the circulation space next to them (living, dining, passage), circulation spaces open into each other, and the kitchen opens onto an adjoining utility or balcony.
3. Doors the user asked for are added. Two rooms need at least 2.5 ft of shared wall to take a door.
4. Any room still without a door, or not reachable from the entrance, gets one on its longest usable wall, avoiding a route through a bathroom, pooja room or store where possible.
5. One main entrance, up to 3.5 ft wide, is placed on the front wall of the entrance room.

Doors the user removed are stored with the plan. Steps 1, 2 and 4 never use a wall whose door was removed, so the removal holds through every later change.

Removing a door:

| Case | Result |
|---|---|
| The room has another door | The door is removed |
| It was the room's only door and another wall can hold one | The door is removed, a door is placed on the other wall, and the reply says which room it is now entered from |
| It was the room's only door and no other wall can hold one | The door is removed and the room has no way in. The reply says so and names the door to ask for to undo it |
| The main entrance | Refused |
| "Remove the kitchen door" when the kitchen has several | The model sees the door list and removes the first one listed, naming it in the reply |

A removed door comes back only when the user asks for a door between the same two rooms.

Solver penalty weights (`solver.ts`): out of bounds or overlap 1,000,000; swap undone 5,000; unmet rule 1,000 each; shrink 2,000 x fraction (500 when improving); movement 600; zone order 5; displacement 0.01.

## 4. Data model

```mermaid
erDiagram
  plan_sessions ||--o{ plan_messages : has
  plan_sessions ||--o{ plan_versions : has

  plan_sessions {
    uuid id PK
    text client_id "anonymous device id, indexed"
    text status "draft or generated"
    jsonb plot "length, breadth, unit"
    jsonb requirements "latest merged requirements"
    jsonb ambiguities "open questions"
    timestamptz created_at
    timestamptz updated_at
  }
  plan_messages {
    bigint id PK
    uuid session_id FK
    text role "user or assistant"
    text content
    jsonb requirements "snapshot after an assistant turn"
    timestamptz created_at
  }
  plan_versions {
    uuid id PK
    uuid session_id FK
    int version_number "unique per session"
    text instruction "null for version 1"
    jsonb requirements_snapshot "PlanState without rules"
    jsonb constraints_snapshot "placement rules"
    jsonb layout_json "plot, rooms, doors"
    jsonb validation_json
    timestamptz created_at
  }
```

Tables are created on boot (`CREATE TABLE IF NOT EXISTS`, `backend/src/config/db.ts`). Versions are append-only. The session row is locked (`SELECT ... FOR UPDATE`) while a version number is assigned.

## 5. App screens

One route, `src/app/index.tsx`, moves through three stages.

```mermaid
stateDiagram-v2
  [*] --> Setup
  Setup: Plot size and voice brief
  Review: Requirements and questions
  Plan: Floor plan and improve bar

  Setup --> Review: extract-from-audio succeeded
  Review --> Review: answer a question (clarify)
  Review --> Plan: Generate (full-screen loading)
  Plan --> Plan: change by voice or text (inline progress)
  Plan --> Setup: Start Over
  Review --> Setup: Start Over
  [*] --> Plan: cached plan found on launch
  Setup --> Plan: open from Saved Plans
```

Client-side state that survives a restart: the anonymous client ID (`expo-secure-store`, AsyncStorage on web) and the latest drawing of each session (`AsyncStorage`).

## 6. API

Base path `/api/plans`. Every route requires an `x-client-id` header (8-128 characters of `A-Z a-z 0-9 _ -`). A session is only visible to the client ID that created it; any other ID gets 404.

| Method | Path | Body | Calls Gemini | Result |
|---|---|---|---|---|
| GET | `/health` (no prefix, no header) | | no | liveness |
| GET | `/` | | no | this client's sessions, newest first (max 100) |
| POST | `/extract-from-audio` | `audioBase64`, `mimeType`, `plot?` | yes | new session, requirements, questions |
| POST | `/voice-upload-url` | `mimeType` | no | `uploadUrl`, `token`, `audioPath` (`<clientId>/<uuid>.<ext>`); 503 `STORAGE_UNAVAILABLE` without Storage |
| POST | `/extract-from-audio-async` | `mimeType`, `plot?`, and exactly one of `audioBase64` or `audioPath` | in the worker | 202 with `jobId`, `status: "queued"`; 403 for another client's `audioPath`; 503 `QUEUE_UNAVAILABLE` without the queue |
| GET | `/jobs/:jobId` | | no | `status` (`queued`, `processing`, `completed`, `failed`), then `result` (`sessionId`, `data`) or `error` (`source`, `code`, `message`) |
| POST | `/clarify` | `sessionId`, `answerText?` and/or `audioBase64` + `mimeType` | yes | merged requirements |
| POST | `/generate` | `sessionId` | no | plan version |
| POST | `/improve` | `sessionId`, `instructionText?` and/or `audioBase64` + `mimeType` | yes | plan version, `changed`, `changeSummary` |
| GET | `/sessions/:sessionId` | | no | session with its full chat |
| GET | `/sessions/:sessionId/versions/:version` | | no | one stored plan version |

`GET /` and `GET /sessions/:sessionId/versions/:version` answer with an `X-Cache: HIT` or `MISS` header.

Audio: `audio/m4a`, `audio/mp4`, `audio/aac`, `audio/wav`, `audio/mpeg`, `audio/webm`. Inline audio is Base64 without a `data:` prefix, in a request body of up to 5 MB. An uploaded recording may be up to 15 MB (`MAX_AUDIO_UPLOAD_BYTES`).

Errors share one envelope: `{ success: false, source, code?, message, errors? }`.

| `source` | Meaning | Statuses |
|---|---|---|
| `request` | Bad input, no speech (`NO_SPEECH`), unknown session or job, another client's recording, a change that cannot be made, an upload that is missing or too large (`UPLOAD_NOT_FOUND`, `AUDIO_TOO_LARGE`) | 400, 403, 404, 409, 413, 422 |
| `gemini` | The AI service failed; `code` says how (`GEMINI_BUSY`, `GEMINI_RATE_LIMITED`, `GEMINI_TIMEOUT`, `GEMINI_AUTH`, `GEMINI_SCHEMA_MISMATCH`...) | 429, 502, 503, 504 |
| `app` | This server failed (`DATABASE_ERROR`, `INTERNAL_ERROR`), throttled the caller (`RATE_LIMITED`), or has no Storage or queue (`STORAGE_UNAVAILABLE`, `QUEUE_UNAVAILABLE`) | 429, 500, 503 |

A failed job reports its error in the same terms, inside a 200 response from `/jobs/:jobId`. The per-client 429 also carries an `error` field with the same text as `message`.

Gemini calls have one 45 s deadline including retries (1 s, 2.5 s, 5 s on 429/500/503). The app times out a single request at 60 s and a queued recording at 90 s.

## 7. Caching, queue and pool

Four additions around the engine, each optional and each failing towards the behaviour the server had before it.

| Part | Backed by | Switched on by | Without it |
|---|---|---|---|
| Read cache | Upstash Redis (REST) | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Every read goes to Postgres; `X-Cache` is always `MISS` |
| Per-client rate limit | Upstash Redis (REST) | same two variables | Only the per-IP limits apply |
| Voice-extraction queue | BullMQ on Redis (TCP) | `REDIS_URL` | `/extract-from-audio-async` and `/jobs/:jobId` answer 503; the app uses the synchronous route |
| Signed audio uploads | Supabase Storage | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | `/voice-upload-url` answers 503; the app uses the synchronous route |
| Bounded DB pool | `pg.Pool` | always on | |

### 7.1 Read cache

Cache-aside, in `plan.service.ts` and `planner.service.ts`, through three helpers in `config/redis.ts` (`cacheGet`, `cacheSet`, `cacheDel`) that never throw.

```mermaid
flowchart LR
  R["GET /api/plans"] --> G{"cacheGet<br/>plans:clientId"}
  G -- hit --> H["respond, X-Cache: HIT"]
  G -- "miss, or Redis down" --> P["SELECT from Postgres"]
  P --> S["cacheSet, TTL 120 s"] --> M["respond, X-Cache: MISS"]
  W["new session, /clarify,<br/>/generate, /improve that stored a version"] --> D["cacheDel plans:clientId"]
```

| Endpoint | Key | TTL | Invalidated |
|---|---|---|---|
| `GET /` (saved plans) | `plans:{clientId}` | 120 s | After the commit of: a new session (`startSessionFromAudio`, from either extraction route), `/clarify`, `/generate`, and an `/improve` that stored a version |
| `GET /sessions/:id/versions/:n` | `plan:{sessionId}:v{n}` | 24 h | Never. Versions are append-only |

- A cached version is stored together with its owner's client ID, so a hit is checked for ownership without a database query, and another client gets the same 404 as on a miss.
- Missing versions are not cached.
- Invalidation runs after the transaction commits. A read that overlaps a write can still re-cache the list it read just before the commit; the 120 s TTL bounds how long that can last.
- The Redis client makes one quick retry and gives up after 2 s, so an unreachable Redis costs a request a fraction of a second, not the client library's default of five backed-off retries.

### 7.2 Rate limits

| Limit | Scope | Counted in | Routes |
|---|---|---|---|
| 120 / min | per IP | server memory | all |
| 20 / min | per IP | server memory | `/extract-from-audio`, `/extract-from-audio-async`, `/clarify`, `/improve` |
| 10 / min, sliding window | per `x-client-id` | Redis (`ratelimit:ai`) | the four above and `/generate` |
| 20 / min per IP, 10 / min per client | | memory, Redis (`ratelimit:upload`) | `/voice-upload-url` |

The per-client limit holds across instances and restarts. The per-IP limits stay in front of it because the client ID is self-issued: a caller who rotates IDs gets a fresh per-client allowance but not a fresh IP. Upload-URL requests have their own counters, so that one recording (an upload URL plus an extraction) costs one unit of the AI allowance, not two. If Redis is missing or does not answer within 2 s, the per-client check lets the request through.

### 7.3 Voice-extraction queue

`config/queue.ts`, `workers/voice.worker.ts`. One queue, `voice-extraction`; the worker runs in the same process as the API (started in `server.ts`), so a single Render service is enough, and a second instance adds workers without any change.

| Setting | Value |
|---|---|
| Job payload | `{ clientId, input }`; `input` is `{ audioPath, mimeType, plot? }` or `{ audioBase64, mimeType, plot? }` |
| Job ID | random UUID (not BullMQ's counter), checked against `clientId` on every poll |
| Attempts | 3, exponential backoff from 2 s |
| Not retried | no speech, missing or oversized upload, rejected Gemini key, unknown Gemini model (`UnrecoverableError`) |
| Concurrency | 2 per worker |
| Retention | completed: 1 h or 100 jobs; failed: 24 h or 100 jobs |
| Redis connection | `maxRetriesPerRequest: null` (required by BullMQ), TLS for `rediss://`; the queue and the worker each have their own |

- The worker calls the same `startSessionFromAudio` as the synchronous route, so both paths validate, store and invalidate identically.
- A failure is stored as `{ source, code, message }` and returned by `/jobs/:jobId` as it would have been returned by the synchronous route.
- Enqueueing and polling give up after 5 s and answer 503 if Redis does not respond, since the BullMQ connection itself waits indefinitely.
- `/jobs/:jobId` reads the job's state before the job itself, so a job that finishes between the two reads is reported as still running rather than as finished without its result.
- Shutdown (`SIGINT`, `SIGTERM`): stop accepting requests, close the worker (running jobs get 20 s to finish, then are abandoned for BullMQ to retry as stalled), close the queue, end the database pool, exit.

### 7.4 Signed audio uploads

`config/storage.ts`. The recording goes from the phone straight to a private bucket, and the job carries only its path, so neither the API request nor Redis holds the audio.

- `POST /voice-upload-url` creates a one-time signed URL for `<clientId>/<uuid>.<ext>`. The service-role key never leaves the server.
- `audioPath` must match that exact shape (400 otherwise, which also rules out `..`) and start with the caller's client ID (403 otherwise).
- The worker downloads the file, refuses anything over 15 MB, and deletes it in a `finally` once the job is over for good: completed, failed permanently, or out of attempts. It is kept between retries.
- A repeatable job on the same queue (`30 3 * * *`, UTC) deletes recordings older than 24 hours: uploads that were never submitted, and files of jobs that died mid-run.
- `SUPABASE_URL` may be given with or without the `/rest/v1/` suffix; only its origin is used.

### 7.5 Database pool

`config/db.ts`. `max` is `DB_POOL_MAX` (default 10), `idleTimeoutMillis` 30 s, `connectionTimeoutMillis` 10 s. Each API or worker instance has its own pool, so the total is `max` times the number of instances; with `DATABASE_URL` pointing at Supabase's Transaction Pooler (port 6543) those share a small set of real connections.

Transaction pooling hands a connection back after every transaction, so nothing may depend on session state. The code qualifies: no named prepared statements, no `LISTEN`/`NOTIFY`, no session `SET`, and every multi-statement unit (`inTransaction`) runs `BEGIN ... COMMIT` on one client. The version counter is protected by `SELECT ... FOR UPDATE` on the session row inside that transaction.

## 8. Evals

Two suites: a deterministic one for the layout engine, and a live one for the parts in section 7.

### 8.1 Layout engine

No network, API key or database.

```bash
cd backend
npm run eval
```

Soundness is checked by code in `backend/evals/engine.eval.ts` that shares nothing with the engine's own validator: bounds, pairwise overlap, unique ids, exactly one main entrance, and a walk through the door graph proving every room is reachable from the entrance.

Results (2026-12-19, Node 22.13): **53 / 53 passed**.

| Suite | Cases | Passed | What it proves |
|---|---|---|---|
| 1. Generation | 14 | 14 | 1BHK to 4BHK on 20x30 to 50x80 ft, metric plots, extreme aspect ratios, spoken aliases, attached bathroom door, stated minimum area, determinism, impossible programme refused |
| 2. Improvement | 17 | 17 | Each patch kind has its intended geometric effect: move (left/behind), adjacency, edge, compass, swap, resize (preset, exact area, one axis, exact depth, fill to edge), add, remove, spoken room names, add and remove a door, adding a door keeps every existing door |
| 3. Guardrails | 11 | 11 | Plot change refused whole; wrong plot invalid; unknown room is a no-op with a reason; contradicting rule replaced; overload refused; door-only change moves no room; every interior door can be removed and stays removed; a room can be closed off and reopened; the main entrance cannot be removed; 10 chained edits stay sound |
| 4. Randomised sweep | 5 | 5 | 300 seeded plot/programme combinations |
| 5. Per-room depths | 6 | 6 | On a 40x30 ft plot with a 13.9 x 5.2 ft bathroom alone in the back row, the bedroom and kitchen beside it grow to 17.2 ft deep (100% of the plot used); doors on staggered walls sit on the stretch both rooms share; a room made deeper than its row leaves the row behind in place; a room grown forward keeps its row in later versions; no room exceeds 2.5 : 1 from filling and pinned depths never change |

Measurements from the sweep and guardrail cases:

| Metric | Value |
|---|---|
| Programmes that produced a plan | 298 / 300 (99.3%); the other 2 were refused as not fitting |
| Accepted plans that were unsound | 0 |
| Engine exceptions | 0 |
| Plot utilisation | mean 90.5%, lowest 42.5% |
| Generation time | p95 under 25 ms, worst case under 100 ms on a laptop |
| Rooms that kept their row after a single move | 6 of 8 |

### 8.2 Caching, queue and pool

```bash
cd backend
npm run eval:infra
```

`backend/evals/infra.eval.ts` starts the server in its own process on a free port, with the worker, and drives it over HTTP against whatever Postgres, Redis and Storage `backend/.env` points at. A suite whose service is not configured is reported as skipped. It makes no Gemini call: sessions are inserted directly, `/generate` is deterministic, and recordings are a few bytes long, so they are refused as "no speech" before any AI call. Sessions, cache keys and uploads it creates are removed at the end. A run takes about 90 seconds, 30 of them waiting for the pool's idle timeout.

Results (2026-12-19, Node 22.13, from a laptop against Upstash Redis and Supabase Postgres on port 6543 and Storage): **44 / 44 passed, 0 skipped**.

| Suite | Cases | Passed | What it proves |
|---|---|---|---|
| 1. Redis cache | 10 | 10 | `MISS` then `HIT` with an identical body, for the list and for a plan version; keys are per client; TTLs are 120 s and 24 h; `/generate` invalidates the list so the next read shows the new version; a cached version still returns 404 to another client; a missing version is not cached |
| 2. Per-client rate limit | 5 | 5 | Ten requests pass and the client is then refused with 429, the full error envelope and a `Retry-After`; another client is unaffected; upload-URL requests are counted apart; plain reads are not limited per client |
| 3. Queue | 10 | 10 | Job options as configured; enqueue answers 202 with a UUID; the worker processes the job and the poll returns the real error; a permanent failure is attempted once; another client's poll gets 404; body validation; the synchronous route is unchanged; 30 polls racing a job's end never see a finished job without its error; 5 simultaneous jobs all finish |
| 4. Signed uploads | 9 | 9 | The URL is for a path in the caller's folder; the signed URL accepts a bare `PUT`; another client's path is 403 and a `..` path is 400; the job carries the path and not the audio; the worker fetches the file; the file is deleted afterwards; a path with no upload fails as `UPLOAD_NOT_FOUND` in one attempt; the daily sweep is scheduled |
| 5. Database pool | 6 | 6 | Pool settings; 40 simultaneous queries finish on at most 10 connections, each with its own answer; a failed transaction leaves no row; six interleaved transactions each see only their own uncommitted row; six simultaneous `/generate` calls on one session get versions 1 to 6; all connections are released after 30 s idle |
| 6. Degraded modes | 4 | 4 | In a separate process: with nothing configured the cache is a no-op, the limiter lets requests through, and the queue and Storage are off; with Redis unreachable the cache helpers and the limiter give up quickly and let the request proceed |

Measurements from that run:

| Metric | Value |
|---|---|
| `GET /api/plans`, cache `MISS` (Redis read, Postgres, Redis write) | median 469 ms |
| `GET /api/plans`, cache `HIT` (Redis read) | median 152 ms |
| Enqueue (`202` returned) | 302 ms |
| Silent clip, enqueue to `failed` visible to a poll | about 1 s |
| 5 simultaneous jobs, all finished | 1.6 s |
| 40 simultaneous queries on a 10-connection pool | 1.8 s, peak 10 connections |
| Unreachable Redis: set + get + del give up | 503 ms |
| Unreachable Redis: limiter lets the request through | 156 ms |

The latencies include the round trip from a laptop to both hosted services, so they are larger than the server on Render would see; the ratio between `HIT` and `MISS` is the useful part.

What the first runs of this suite found:

- `/jobs/:jobId` could report a job as failed with a generic `INTERNAL_ERROR` when the job finished between the endpoint's two reads. Fixed by reading the state first; the "30 polls" case is its regression check. It has not been re-run against the old code to confirm it fails there.
- The limiter can let an eleventh request through when a burst straddles a minute boundary, because a sliding window weighs the previous minute. The case allows the first 429 on request 11 to 13.

Live checks against the Render service (2026-12-19): the saved-plans list returned `MISS`, `HIT`, `HIT`; the 11th `/generate` in a minute returned 429 with the envelope; a silent clip enqueued through `/extract-from-audio-async` ended as `failed` / `NO_SPEECH`, and another client's poll returned 404; `/voice-upload-url` returned a signed URL.

### 8.3 Not covered

- Gemini output quality (transcription, extraction, instruction-to-patch). In particular, picking the right door from a spoken request ("remove the kitchen door") has not been tested against the model; only the engine side of door removal is. Those steps are constrained at runtime instead: JSON mode at temperature 0, a Zod schema on every response, the no-speech rule, the room-size question filter and the plot lock.
- A queued job that completes with real speech, and the retry path (a transient Gemini or Storage failure followed by a success). Both need a real AI call or fault injection.
- A real `SIGTERM` during a running job. The worker and queue close cleanly when their close functions are called directly.
- The orphan sweep deleting a file: it has only been run against an empty bucket.
- The app side of the upload-and-poll flow on a device. It typechecks and lints; the HTTP sequence it performs is what suite 4 exercises.

## 9. Security

Reviewed on 2026-12-18; sections on Redis, the queue and Storage added 2026-12-19.

| Area | State |
|---|---|
| Secrets | `GEMINI_API_KEY`, `DATABASE_URL`, the Redis URL and token, and `SUPABASE_SERVICE_ROLE_KEY` live only in `backend/.env`, which is git-ignored. No secret is present in tracked files or in git history. The app bundle contains no keys; it reaches Storage only through one-time signed URLs |
| SQL | Every query is parameterised (`$1`, `$2`...). No string-built SQL |
| Input validation | Zod on every body and path parameter; UUID session ids; MIME allow-list; Base64 pattern; 5 MB body cap |
| LLM output | Parsed as JSON and validated with Zod before use. The schema has no geometry or plot fields, so a prompt injection cannot move rooms to arbitrary coordinates or resize the plot. Room references are resolved against the real room list; unknown ones are dropped with a note |
| Ownership | Sessions are filtered by `client_id` in SQL. Another client's session returns the same 404 as a missing one. The same holds for cached plan versions (the owner is stored with the cache entry) and for jobs (the job's `clientId` is compared on every poll; job IDs are random UUIDs) |
| Uploads | The bucket is private. A signed URL is valid for one path inside the caller's own folder. `audioPath` is matched against one strict pattern and must start with the caller's client ID. Recordings are deleted after processing, and after 24 hours at the latest |
| Abuse and cost | Per-IP rate limits: 120 requests/min overall, 20/min on the routes that call Gemini. Per-client limit in Redis: 10/min on those routes and `/generate`. `trust proxy` is set to one hop so `X-Forwarded-For` cannot be spoofed past the limit |
| Headers | `X-Powered-By` removed; `X-Content-Type-Options: nosniff`; `Cache-Control: no-store` |
| Transport | App talks to the API over HTTPS. Non-local database connections use TLS |
| Error responses | No stack traces or driver messages are returned; details go to the server log only |

Dependency audit (`npm audit`): no high or critical advisories.

| Package tree | Result | Detail |
|---|---|---|
| Backend, production dependencies | 0 advisories | |
| Backend, dev dependencies | 2 moderate | `minimatch` via `nodemon`. Development only, not deployed |
| App | 7 moderate | `minimatch` via `@expo/fingerprint` (build tooling) and `css-what` via `react-native-svg`'s CSS parser. The app renders SVG from primitives only and never parses SVG or CSS text, so the vulnerable code is not reached. No compatible fix is published for SDK 58 |

Accepted risks:

- The client ID is a device-generated identifier, not authentication. Anyone holding a device's ID can read that device's sessions. There are no user accounts.
- The database TLS connection does not verify the server certificate (`rejectUnauthorized: false`), as required by the hosted Postgres setup. Supplying the provider's CA would close this.
- The per-IP rate-limit counters are in memory, per server instance. The per-client counters are in Redis, but if Redis is down that check lets requests through.
- A signed upload URL does not cap the file size. The worker refuses anything over 15 MB; the bucket's own file size limit should be set to match.
- An inline recording sent to `/extract-from-audio-async` is held in Redis with its job, for up to 24 hours if the job fails. The app sends a Storage path instead, so this applies only to other callers.
- CORS allows any origin. The API uses no cookies, so this grants nothing a direct request does not.

## 10. Run it

Requirements: Node 22+, a PostgreSQL database, a Gemini API key. Optional: an Upstash Redis database and a Supabase project with a private Storage bucket.

### Backend (local)

```bash
cd backend
npm install
cp .env.example .env    # set GEMINI_API_KEY and DATABASE_URL
npm run dev             # http://localhost:5000, tables are created on boot
```

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `GEMINI_API_KEY` | yes | | Google AI Studio key |
| `DATABASE_URL` | yes | | PostgreSQL connection string |
| `PORT` | no | 5000 | Listen port |
| `GEMINI_MODEL` | no | `gemini-3.5-flash-lite` | Model for all three LLM steps |
| `TRUST_PROXY` | no | 1 | Proxy hops in front of the server |
| `RATE_LIMIT_PER_MINUTE` | no | 120 | Per-IP limit, all routes |
| `AI_RATE_LIMIT_PER_MINUTE` | no | 20 | Per-IP limit, Gemini routes |
| `DB_POOL_MAX` | no | 10 | Database connections per instance |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | no | | Upstash REST credentials: read cache and per-client rate limit |
| `REDIS_URL` | no | | Redis over TCP (`rediss://...`): the voice-extraction queue. In Upstash this is the TCP connection string, not the REST URL |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | no | | Signed audio uploads. The key is server-only |
| `SUPABASE_STORAGE_BUCKET` | no | `voice-uploads` | A private bucket, created by hand in Supabase |
| `MAX_AUDIO_UPLOAD_BYTES` | no | 15728640 | Largest uploaded recording the worker will process |

On Supabase, use the Transaction Pooler connection string (port 6543) for `DATABASE_URL` when more than one instance runs.


### App

```bash
npm install
npx expo start
```

The app points at the deployed API. To use a local backend, change `API_BASE_URL` in `src/config/api.ts`. Microphone recording needs a real device or a simulator with audio input.

### Android APK

`eas.json` has two profiles: `preview` (internal distribution, APK) and `production`. `.easignore` keeps `backend/` and local secrets out of the upload.

```bash
npx eas-cli@latest login
npx eas-cli@latest build -p android --profile preview
```

The build runs on Expo's servers and ends with a download link for the APK. The first run asks to create an EAS project and an Android keystore. Pre-flight on 2026-12-18: `npx expo-doctor` 20/20, typecheck and lint clean. The APK itself has not been built or installed on a device from this repo state.

### Deployment

The backend runs as a Render web service. Settings it needs (root directory `backend`):

| Setting | Value |
|---|---|
| Build command | `npm install && npm run build` |
| Start command | `npm start` |
| Health check path | `/health` |
| Environment | `GEMINI_API_KEY`, `DATABASE_URL`, and the optional Redis and Supabase variables from the table above (set in the Render dashboard, never in the repo); `PORT` is provided by Render |

Verified against the live service on 2026-12-18:

```bash
curl https://architectai-tlda.onrender.com/health
# {"success":true,"message":"OK"}
```

- `/health` returns 200 with `X-Content-Type-Options: nosniff` and no `X-Powered-By`.
- `/api/plans` returns `RateLimit-Limit: 120` and reads from the database.

Rate limits are counted per caller IP, which the server reads through Render's proxy. A request line in the Render log (`--> GET /api/plans from <ip>`) should show the caller's public address. If it shows an internal `10.x` address instead, set `TRUST_PROXY=2`.

### Checks

```bash
npx tsc --noEmit && npx expo lint          # app
cd backend && npm run typecheck && npm run eval
cd backend && npm run eval:infra           # live: needs backend/.env, uses its database, Redis and Storage
```

## 11. Repository layout

```
src/                         Expo app
  app/index.tsx              the three-stage screen
  components/FloorPlanSvg.tsx  plan renderer (walls, doors, dimensions)
  components/plan/           cards, overlay, saved plans sheet, UI kit
  hooks/useVoiceRecorder.ts  microphone to a recording file
  services/api.ts            typed API client, upload-and-poll flow, error mapping
  services/audioFile.ts      read a recording as Base64, or PUT it to a signed URL
  services/client.ts         anonymous client ID
  services/planCache.ts      on-device plan cache
  config/api.ts              backend URL
app.json                     Expo config (name, icons, Android package)
eas.json, .easignore         EAS Build profiles and upload ignore list
backend/
  src/app.ts                 Express app, error handler
  src/server.ts              boot, worker start, graceful shutdown
  src/routes, controllers    HTTP layer
  src/middleware             client ID, rate limits (per IP, per client)
  src/schemas                Zod schemas (requests, LLM outputs)
  src/services               gemini, sessions, planner
  src/engine                 deterministic layout engine
  src/workers                voice-extraction worker, daily upload sweep
  src/config                 database pool, Gemini client, Redis cache, queue, Storage
  evals/engine.eval.ts       layout engine evals
  evals/infra.eval.ts        cache, rate limit, queue, upload and pool evals
```

## 12. Known limits

- One floor only. A multi-floor request is drawn on one floor with a warning.
- Rooms are axis-aligned rectangles packed in rows. No corridors are generated, no L-shaped rooms, no wall thickness, no windows.
- A single move can displace bystander rooms when a row overflows (2 of 8 in the eval case).
- The backend can return any stored version (`GET /sessions/:id/versions/:n`), but the app does not call it yet; reopening a saved plan still relies on the device cache.
- The app waits 90 seconds for a queued recording. If the job finishes later, the session still appears in Saved Plans, but the app has already shown a timeout.
- There is no endpoint to delete a plan. When one is added it must call `invalidatePlansList`.
- BullMQ expects a Redis with eviction switched off (`noeviction`). The Upstash database in use reports `optimistic-volatile`, so queued jobs could be evicted under memory pressure.
- A BullMQ worker polls Redis continuously, which counts against a per-command Redis plan even when no jobs are queued.
- The installed APK predates the upload-and-poll flow; it keeps using the synchronous route until a new build is installed.
- Removing a room's only door can leave it with no way in when no other wall is long enough for one. The plan is still stored, with a warning.
- Vaastu and other free-text preferences are recorded but not enforced by the solver.
