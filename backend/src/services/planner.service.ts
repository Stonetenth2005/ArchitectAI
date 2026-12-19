import type { PoolClient } from "pg";
import { pool } from "../config/db.js";
import { cacheGet, cacheSet } from "../config/redis.js";
import {
  applyImprovementPatch,
  buildPlan,
  doorOptionsFor,
  generateDoors,
  initialPlanState,
  PLOT_LOCKED_MESSAGE,
  plotToFeet,
  type BuiltPlan,
  type Door,
  type PlacedRoom,
  type PlanPlot,
  type PlanState,
  type ValidationResult,
} from "../engine/index.js";
import type { ImprovePlanInput, PersistentConstraint } from "../schemas/improvement.schema.js";
import { interpretImprovement, NoSpeechError, type InterpretImprovementInput } from "./gemini.service.js";
import {
  findOwnedSession,
  inTransaction,
  invalidatePlansList,
  SessionNotFoundError,
  type Cached,
} from "./plan.service.js";

const PLAN_VERSION_TTL_SECONDS = 86_400;

const planVersionKey = (sessionId: string, versionNumber: number) => `plan:${sessionId}:v${versionNumber}`;

/** A cached plan version, stored with its owner so a hit needs no database query to check access. */
interface CachedPlanVersion {
  clientId: string;
  data: PlanVersionResult;
}

/** The session exists, but it is not in a state where the request makes sense. */
export class PlanStateError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PlanStateError";
    this.status = status;
  }
}

export interface PlanVersionResult {
  sessionId: string;
  versionNumber: number;
  plot: PlanPlot;
  rooms: PlacedRoom[];
  doors: Door[];
  constraints: PersistentConstraint[];
  validation: ValidationResult;
}

export interface ImprovePlanResult extends PlanVersionResult {
  changeSummary: string;
  /** False when the instruction changed nothing; no new version is stored in that case. */
  changed: boolean;
  /** True when an audio instruction contained no speech (always with changed: false). */
  noSpeech: boolean;
}

interface VersionRow {
  version_number: number;
  requirements_snapshot: Omit<PlanState, "constraints">;
  constraints_snapshot: PersistentConstraint[];
  /** `doors` is absent on versions stored before doors existed. */
  layout_json: { plot: PlanPlot; rooms: PlacedRoom[]; doors?: Door[] };
  validation_json: ValidationResult;
}

/** Stores a built plan as the session's next version and returns its number. */
async function insertVersion(
  client: PoolClient,
  sessionId: string,
  clientId: string,
  instruction: string | null,
  built: BuiltPlan,
): Promise<number> {
  // Lock the session row so two requests cannot both claim the same version number.
  await client.query("SELECT id FROM plan_sessions WHERE id = $1 AND client_id = $2 FOR UPDATE", [
    sessionId,
    clientId,
  ]);
  const next = await client.query<{ next: number }>(
    "SELECT COALESCE(MAX(version_number), 0) + 1 AS next FROM plan_versions WHERE session_id = $1",
    [sessionId],
  );
  const versionNumber = next.rows[0]!.next;

  const { constraints, ...requirementsSnapshot } = built.state;
  await client.query(
    `INSERT INTO plan_versions
       (session_id, version_number, instruction, requirements_snapshot, constraints_snapshot, layout_json, validation_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      sessionId,
      versionNumber,
      instruction,
      JSON.stringify(requirementsSnapshot),
      JSON.stringify(constraints),
      JSON.stringify({ plot: built.plot, rooms: built.rooms, doors: built.doors }),
      JSON.stringify(built.validation),
    ],
  );
  await client.query(
    "UPDATE plan_sessions SET status = 'generated', updated_at = NOW() WHERE id = $1 AND client_id = $2",
    [sessionId, clientId],
  );
  return versionNumber;
}

/**
 * Builds a plan from the session's gathered requirements and stores it as the next version.
 * Fully deterministic: no LLM call.
 */
export async function generatePlan(sessionId: string, clientId: string): Promise<PlanVersionResult> {
  const session = await findOwnedSession(sessionId, clientId);

  if (!session.plot) {
    throw new PlanStateError(422, "This session has no plot dimensions, so a plan cannot be generated.");
  }
  if (session.requirements.rooms.length === 0) {
    throw new PlanStateError(422, "This session has no rooms yet. Describe the home first.");
  }

  const initial = initialPlanState(session.requirements);
  const built = buildPlan(session.plot, initial.state, {
    warnings: initial.warnings,
    lockedPlot: plotToFeet(session.plot),
  });
  // A plan that breaks the hard rules (a room outside the fixed plot, an overlap) is never stored.
  if (!built.validation.isValid) {
    throw new PlanStateError(422, `These rooms cannot be laid out on this plot: ${built.validation.errors.join(" ")}`);
  }

  const versionNumber = await inTransaction((client) => insertVersion(client, sessionId, clientId, null, built));
  await invalidatePlansList(clientId);

  return {
    sessionId,
    versionNumber,
    plot: built.plot,
    rooms: built.rooms,
    doors: built.doors,
    constraints: built.state.constraints,
    validation: built.validation,
  };
}

/**
 * One stored version of a session's plan. Versions are never changed once stored, so each is
 * cached for a day and never invalidated.
 */
export async function getPlanVersion(
  sessionId: string,
  versionNumber: number,
  clientId: string,
): Promise<Cached<PlanVersionResult>> {
  const key = planVersionKey(sessionId, versionNumber);
  const cached = await cacheGet<CachedPlanVersion>(key);
  if (cached) {
    // Someone else's plan is reported exactly like one that does not exist.
    if (cached.clientId !== clientId) throw new SessionNotFoundError(sessionId);
    return { data: cached.data, cacheHit: true };
  }

  const session = await findOwnedSession(sessionId, clientId);
  const found = await pool.query<VersionRow>(
    `SELECT version_number, requirements_snapshot, constraints_snapshot, layout_json, validation_json
     FROM plan_versions WHERE session_id = $1 AND version_number = $2`,
    [session.id, versionNumber],
  );
  const version = found.rows[0];
  if (!version) {
    throw new PlanStateError(404, `This plan has no version ${versionNumber}.`);
  }

  const state: PlanState = { ...version.requirements_snapshot, constraints: version.constraints_snapshot };
  const { plot, rooms } = version.layout_json;
  const data: PlanVersionResult = {
    sessionId: session.id,
    versionNumber: version.version_number,
    plot,
    rooms,
    // A version stored before doors existed gets them worked out now, from its own rooms.
    doors: version.layout_json.doors ?? generateDoors(rooms, plot.width, plot.height, doorOptionsFor(state)),
    constraints: state.constraints,
    validation: version.validation_json,
  };
  await cacheSet(key, { clientId, data } satisfies CachedPlanVersion, PLAN_VERSION_TTL_SECONDS);
  return { data, cacheHit: false };
}

/**
 * Changes the latest plan version according to a spoken/typed instruction.
 * The LLM only translates the instruction into a patch; the patch is applied and the plan is
 * re-solved and re-validated in plain TypeScript.
 */
export async function improvePlan(input: ImprovePlanInput, clientId: string): Promise<ImprovePlanResult> {
  const session = await findOwnedSession(input.sessionId, clientId);
  if (!session.plot) {
    throw new PlanStateError(422, "This session has no plot dimensions, so its plan cannot be changed.");
  }

  const latest = await pool.query<VersionRow>(
    `SELECT version_number, requirements_snapshot, constraints_snapshot, layout_json, validation_json
     FROM plan_versions WHERE session_id = $1
     ORDER BY version_number DESC LIMIT 1`,
    [session.id],
  );
  const version = latest.rows[0];
  if (!version) {
    throw new PlanStateError(409, "No plan has been generated for this session yet. Call /api/plans/generate first.");
  }

  const currentState: PlanState = { ...version.requirements_snapshot, constraints: version.constraints_snapshot };

  // A version stored before doors existed gets them worked out now, from its own rooms.
  const currentDoors =
    version.layout_json.doors ??
    generateDoors(version.layout_json.rooms, version.layout_json.plot.width, version.layout_json.plot.height, doorOptionsFor(currentState));

  /** The current version, untouched: used whenever the instruction changes nothing. */
  const unchanged = (changeSummary: string, noSpeech: boolean, notes: string[] = []): ImprovePlanResult => ({
    sessionId: session.id,
    versionNumber: version.version_number,
    changeSummary,
    changed: false,
    noSpeech,
    plot: version.layout_json.plot,
    rooms: version.layout_json.rooms,
    doors: currentDoors,
    constraints: currentState.constraints,
    validation: {
      ...version.validation_json,
      warnings: [...version.validation_json.warnings, ...notes],
    },
  });

  const request: InterpretImprovementInput = {
    plot: session.plot,
    rooms: version.layout_json.rooms.map((room) => ({
      id: room.id,
      label: room.label,
      areaSqFt: room.area,
      widthFt: room.width,
      depthFt: room.height,
    })),
    doors: currentDoors.map((door) => ({ roomA: door.roomA, roomB: door.roomB })),
    constraints: currentState.constraints,
    instructionText: input.instructionText,
    audioBase64: input.audioBase64,
    mimeType: input.mimeType,
  };

  let patch;
  try {
    patch = await interpretImprovement(request);
  } catch (err) {
    // Silent or empty recording: not an error for the caller, just nothing to do. No version is stored.
    if (err instanceof NoSpeechError) return unchanged(err.message, true);
    throw err;
  }

  const applied = applyImprovementPatch(currentState, patch, version.layout_json.rooms);

  if (applied.plotLocked) {
    // The plot can never be changed by an instruction. Nothing is applied and no version is stored.
    return unchanged(PLOT_LOCKED_MESSAGE, false);
  }
  if (!applied.changed) {
    // Nothing to rebuild; hand back the current version with the reasons.
    return unchanged(patch.changeSummary, false, applied.notes);
  }
  if (applied.state.rooms.length === 0) {
    throw new PlanStateError(422, "That change would remove every room from the plan.");
  }

  // The current drawing goes in as the anchor, so only what the instruction requires moves.
  const built = buildPlan(session.plot, applied.state, {
    warnings: applied.notes,
    previousRooms: version.layout_json.rooms,
    swaps: applied.swaps,
    // The plot stays exactly what the current drawing was made for.
    lockedPlot: version.layout_json.plot,
  });
  if (!built.validation.isValid) {
    // E.g. too many rooms for the plot even at minimum sizes. The plot is not grown to make
    // room; the change is refused and the current version stands.
    return unchanged(
      `That change does not fit on the fixed ${built.plot.width} x ${built.plot.height} ft plot, so nothing was changed.`,
      false,
      built.validation.errors,
    );
  }
  const instruction = patch.transcript.trim() || input.instructionText || "(voice instruction)";

  const versionNumber = await inTransaction(async (client) => {
    const number = await insertVersion(client, session.id, clientId, instruction, built);
    await client.query(
      `INSERT INTO plan_messages (session_id, role, content, requirements)
       VALUES ($1, 'user', $2, NULL), ($1, 'assistant', $3, NULL)`,
      [session.id, instruction, `${patch.changeSummary} (plan version ${number})`],
    );
    return number;
  });
  await invalidatePlansList(clientId);

  return {
    sessionId: session.id,
    versionNumber,
    changeSummary: patch.changeSummary,
    changed: true,
    noSpeech: false,
    plot: built.plot,
    rooms: built.rooms,
    doors: built.doors,
    constraints: built.state.constraints,
    validation: built.validation,
  };
}
