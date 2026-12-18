# ArchitectAI

Voice to floor plan. Describe a home out loud (English, Hindi or Hinglish), answer a few questions, and get a dimensioned 2D floor plan that you can keep changing by voice or text.

The LLM never draws. It only turns speech into structured intent; a deterministic TypeScript engine computes every coordinate, and an independent validator checks the result before it is stored.

| | |
|---|---|
| Mobile app | Expo SDK 58, React Native 0.88, React 19, Expo Router, `react-native-svg`, Reanimated 4 |
| Backend | Node 22, Express 5, TypeScript, Zod 4, PostgreSQL (`pg`) |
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
7. [Evals](#7-evals)
8. [Security](#8-security)
9. [Run it](#9-run-it)
10. [Repository layout](#10-repository-layout)
11. [Known limits](#11-known-limits)

## 1. System architecture

```mermaid
flowchart LR
  subgraph Device["Phone (Expo app)"]
    UI["Screens<br/>src/app/index.tsx"]
    REC["useVoiceRecorder<br/>expo-audio, m4a to Base64"]
    SVG["FloorPlanSvg<br/>react-native-svg"]
    CID["Client ID<br/>expo-secure-store"]
    CACHE["Plan cache<br/>AsyncStorage"]
    API["API client<br/>src/services/api.ts"]
  end

  subgraph Server["Backend (Express 5)"]
    MW["Rate limit, JSON body 5 MB,<br/>x-client-id check"]
    CTRL["Controllers<br/>Zod request validation"]
    PLAN["plan.service<br/>sessions and chat"]
    PLANNER["planner.service<br/>generate and improve"]
    GEM["gemini.service<br/>prompts, retries, Zod output check"]
    ENG["Layout engine<br/>pure TypeScript"]
  end

  DB[("PostgreSQL<br/>sessions, messages, versions")]
  LLM["Google Gemini"]

  UI --> REC --> API
  UI --> SVG
  API --> CID
  API <--> CACHE
  API -- "HTTPS JSON" --> MW --> CTRL
  CTRL --> PLAN --> GEM
  CTRL --> PLANNER --> GEM
  PLANNER --> ENG
  PLAN --> DB
  PLANNER --> DB
  GEM -- "audio + prompt, JSON back" --> LLM
```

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
  participant G as Gemini
  participant E as Engine
  participant D as PostgreSQL

  U->>A: Plot size, then speaks the brief
  A->>B: POST /extract-from-audio (audio, plot)
  B->>G: audio + extraction prompt
  G-->>B: transcript, rooms, questions (JSON)
  B->>B: Zod check, drop room-size questions
  B->>D: insert session + first chat turn
  B-->>A: sessionId, requirements, questions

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
    PACK --> FILL["fill.ts<br/>stretch rows to the plot width and depth<br/>within aspect and area caps"]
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
| `layout.ts` | Shelf packing. Rooms in a row start where the previous one ended, so overlap is impossible by construction |
| `fill.ts` | Plot-fill pass. Skipped if it would cost a rule or validity |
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
| POST | `/clarify` | `sessionId`, `answerText?` and/or `audioBase64` + `mimeType` | yes | merged requirements |
| POST | `/generate` | `sessionId` | no | plan version |
| POST | `/improve` | `sessionId`, `instructionText?` and/or `audioBase64` + `mimeType` | yes | plan version, `changed`, `changeSummary` |
| GET | `/sessions/:sessionId` | | no | session with its full chat |

Audio: Base64 without a `data:` prefix; `audio/m4a`, `audio/mp4`, `audio/wav`, `audio/mpeg`, `audio/webm`; request body up to 5 MB.

Errors share one envelope: `{ success: false, source, code?, message, errors? }`.

| `source` | Meaning | Statuses |
|---|---|---|
| `request` | Bad input, no speech (`NO_SPEECH`), unknown session, a change that cannot be made | 400, 404, 409, 413, 422 |
| `gemini` | The AI service failed; `code` says how (`GEMINI_BUSY`, `GEMINI_RATE_LIMITED`, `GEMINI_TIMEOUT`, `GEMINI_AUTH`, `GEMINI_SCHEMA_MISMATCH`...) | 429, 502, 503, 504 |
| `app` | This server failed (`DATABASE_ERROR`, `INTERNAL_ERROR`) or throttled the caller (`RATE_LIMITED`) | 429, 500 |

Gemini calls have one 45 s deadline including retries (1 s, 2.5 s, 5 s on 429/500/503). The app times out at 60 s.

## 7. Evals

Deterministic suite for the layout engine. No network, API key or database.

```bash
cd backend
npm run eval
```

Soundness is checked by code in `backend/evals/engine.eval.ts` that shares nothing with the engine's own validator: bounds, pairwise overlap, unique ids, exactly one main entrance, and a walk through the door graph proving every room is reachable from the entrance.

Results on commit date (2026-12-18, Node 22.13): **46 / 46 passed**.

| Suite | Cases | Passed | What it proves |
|---|---|---|---|
| 1. Generation | 14 | 14 | 1BHK to 4BHK on 20x30 to 50x80 ft, metric plots, extreme aspect ratios, spoken aliases, attached bathroom door, stated minimum area, determinism, impossible programme refused |
| 2. Improvement | 16 | 16 | Each patch kind has its intended geometric effect: move (left/behind), adjacency, edge, compass, swap, resize (preset, exact area, one axis, exact depth, fill to edge), add, remove, spoken room names, add and remove a door |
| 3. Guardrails | 11 | 11 | Plot change refused whole; wrong plot invalid; unknown room is a no-op with a reason; contradicting rule replaced; overload refused; door-only change moves no room; every interior door can be removed and stays removed; a room can be closed off and reopened; the main entrance cannot be removed; 10 chained edits stay sound |
| 4. Randomised sweep | 5 | 5 | 300 seeded plot/programme combinations |

Measurements from the sweep and guardrail cases:

| Metric | Value |
|---|---|
| Programmes that produced a plan | 298 / 300 (99.3%); the other 2 were refused as not fitting |
| Accepted plans that were unsound | 0 |
| Engine exceptions | 0 |
| Plot utilisation | mean 90.5%, lowest 42.5% |
| Generation time | p95 under 25 ms, worst case under 100 ms on a laptop |
| Rooms that kept their row after a single move | 6 of 8 |

Not covered by automated evals: Gemini output quality (transcription, extraction, instruction-to-patch). In particular, picking the right door from a spoken request ("remove the kitchen door") has not been tested against the model; only the engine side of door removal is. Those steps are constrained at runtime instead: JSON mode at temperature 0, a Zod schema on every response, the no-speech rule, the room-size question filter and the plot lock.

## 8. Security

Reviewed on 2026-12-18.

| Area | State |
|---|---|
| Secrets | `GEMINI_API_KEY` and `DATABASE_URL` live only in `backend/.env`, which is git-ignored. No secret is present in tracked files or in git history. The app bundle contains no keys |
| SQL | Every query is parameterised (`$1`, `$2`...). No string-built SQL |
| Input validation | Zod on every body and path parameter; UUID session ids; MIME allow-list; Base64 pattern; 5 MB body cap |
| LLM output | Parsed as JSON and validated with Zod before use. The schema has no geometry or plot fields, so a prompt injection cannot move rooms to arbitrary coordinates or resize the plot. Room references are resolved against the real room list; unknown ones are dropped with a note |
| Ownership | Sessions are filtered by `client_id` in SQL. Another client's session returns the same 404 as a missing one |
| Abuse and cost | Per-IP rate limits: 120 requests/min overall, 20/min on the three routes that call Gemini. `trust proxy` is set to one hop so `X-Forwarded-For` cannot be spoofed past the limit |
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
- Rate-limit counters are in memory, per server instance.
- CORS allows any origin. The API uses no cookies, so this grants nothing a direct request does not.

## 9. Run it

Requirements: Node 22+, a PostgreSQL database, a Gemini API key.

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
| Environment | `GEMINI_API_KEY`, `DATABASE_URL` (set in the Render dashboard, never in the repo); `PORT` is provided by Render |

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
```

## 10. Repository layout

```
src/                         Expo app
  app/index.tsx              the three-stage screen
  components/FloorPlanSvg.tsx  plan renderer (walls, doors, dimensions)
  components/plan/           cards, overlay, saved plans sheet, UI kit
  hooks/useVoiceRecorder.ts  microphone to Base64
  services/api.ts            typed API client and error mapping
  services/client.ts         anonymous client ID
  services/planCache.ts      on-device plan cache
  config/api.ts              backend URL
app.json                     Expo config (name, icons, Android package)
eas.json, .easignore         EAS Build profiles and upload ignore list
backend/
  src/app.ts                 Express app, error handler
  src/routes, controllers    HTTP layer
  src/middleware             client ID, rate limits
  src/schemas                Zod schemas (requests, LLM outputs)
  src/services               gemini, sessions, planner
  src/engine                 deterministic layout engine
  src/config                 database, Gemini client
  evals/                     engine evals
```

## 11. Known limits

- One floor only. A multi-floor request is drawn on one floor with a warning.
- Rooms are axis-aligned rectangles packed in rows. No corridors are generated, no L-shaped rooms, no wall thickness, no windows.
- A single move can displace bystander rooms when a row overflows (2 of 8 in the eval case).
- The backend stores every version but only returns the one it just built; reopening a saved plan relies on the device cache.
- Removing a room's only door can leave it with no way in when no other wall is long enough for one. The plan is still stored, with a warning.
- Vaastu and other free-text preferences are recorded but not enforced by the solver.
