import { API_BASE_URL } from '@/config/api';
import { getOrCreateClientId } from '@/services/client';

// ---- Types mirroring the backend (backend/src/schemas and backend/src/engine/types.ts) ----

export type PlotUnit = 'ft' | 'm';

export type Plot = {
  length: number;
  breadth: number;
  unit: PlotUnit;
};

export type AudioMimeType = 'audio/m4a' | 'audio/mp4' | 'audio/wav' | 'audio/mpeg' | 'audio/webm';

export type AudioInput = {
  audioBase64: string;
  mimeType: AudioMimeType;
};

export type ExtractedRoom = {
  type: string;
  count: number;
  minAreaSqFt?: number;
  attachedTo?: string;
  preferences?: string[];
};

export type ExtractedRequirements = {
  transcript: string;
  rooms: ExtractedRoom[];
  floors: number;
  facingDirection?: string;
  generalPreferences: string[];
  ambiguities: string[];
};

export type Zone = 'public' | 'service' | 'private';

/** A room with its position, in feet. Origin is the plot's front-left corner; y runs front -> back. */
export type PlacedRoom = {
  id: string;
  type: string;
  label: string;
  zone: Zone;
  x: number;
  y: number;
  width: number;
  height: number;
  area: number;
};

/**
 * A door opening, in the same feet coordinates as the rooms (y runs front -> back, so "up" is
 * toward the back of the plot).
 */
export type Door = {
  id: string;
  kind: 'main_entrance' | 'interior';
  /** Source room id, or "exterior" for the main entrance. */
  roomA: string;
  /** Target room id; the door swings into this room. */
  roomB: string;
  /** Direction the wall runs: horizontal = along x, vertical = along y. */
  orientation: 'horizontal' | 'vertical';
  /** Start of the opening (its lower-x or lower-y end). */
  x: number;
  y: number;
  /** Opening width along the wall. */
  width: number;
  hinge: { x: number; y: number };
  swingInward: 'up' | 'down' | 'left' | 'right';
};

export type SpatialConstraint =
  | { type: 'relative'; subject: string; relation: 'left_of' | 'right_of' | 'above' | 'below'; target: string }
  | { type: 'adjacent'; subject: string; target: string }
  | { type: 'compass'; subject: string; direction: string }
  | { type: 'edge'; subject: string; edge: 'front' | 'back' | 'left' | 'right' };

export type ConstraintReport = {
  index: number;
  constraint: SpatialConstraint;
  description: string;
  reason?: string;
};

export type PlanValidation = {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  utilizationPercent: number;
  satisfiedConstraints: ConstraintReport[];
  unsatisfiedConstraints: ConstraintReport[];
};

/** The plot in feet (width = frontage, height = depth) plus what the user originally entered. */
export type PlanPlot = {
  width: number;
  height: number;
  areaSqFt: number;
  unit: 'ft';
  input: Plot;
};

export type PlanVersion = {
  sessionId: string;
  versionNumber: number;
  plot: PlanPlot;
  rooms: PlacedRoom[];
  /** Absent on plans saved before doors were added. */
  doors?: Door[];
  constraints: SpatialConstraint[];
  validation: PlanValidation;
};

export type ImprovedPlan = PlanVersion & {
  changeSummary: string;
  /** False when the instruction changed nothing (no new version was stored). */
  changed: boolean;
  /** True when an audio instruction contained no speech. */
  noSpeech: boolean;
};

export type RequirementsTurn = {
  sessionId: string;
  requirements: ExtractedRequirements;
};

export type SessionSummary = {
  sessionId: string;
  status: string;
  plot: Plot | null;
  roomCount: number;
  openQuestions: number;
  latestVersionNumber: number | null;
  createdAt: string;
  updatedAt: string;
};

export type ChatMessage = {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
};

export type SessionDetail = {
  sessionId: string;
  status: string;
  plot: Plot | null;
  requirements: ExtractedRequirements;
  ambiguities: string[];
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
};

// ---- Transport ----

type Envelope<T> = {
  success: boolean;
  message: string;
  source?: 'gemini' | 'app' | 'request';
  sessionId?: string;
  data?: T;
  code?: string;
  errors?: { field: string; message: string }[];
};

/**
 * Where a failure lies:
 * - "gemini": the AI service (Google Gemini) failed; `code` says how;
 * - "app": the ArchitectAI server itself failed;
 * - "network": the phone could not reach the server, or it did not answer in time;
 * - "request": something about what was sent (no speech heard, a change that cannot be made).
 */
export type ErrorSource = 'gemini' | 'app' | 'network' | 'request';

/** Any failed request. `message` is safe to show on screen. */
export class ApiError extends Error {
  /** HTTP status, or 0 when the server could not be reached. */
  readonly status: number;
  /** Backend error code, e.g. "NO_SPEECH" or "GEMINI_TIMEOUT". */
  readonly code?: string;
  readonly source: ErrorSource;

  constructor(message: string, status: number, source: ErrorSource, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.source = source;
    this.code = code;
  }

  /** The recording had no usable speech in it. */
  get isNoSpeech(): boolean {
    return this.code === 'NO_SPEECH';
  }
}

/** An error ready to show: a heading saying whose problem it is (if worth saying), then what happened. */
export type ErrorDescription = { title?: string; text: string };

const ERROR_TITLES: Record<ErrorSource, string | undefined> = {
  gemini: 'AI service (Gemini) problem',
  app: 'ArchitectAI server problem',
  network: 'Connection problem',
  request: undefined,
};

/**
 * What went wrong with Gemini, by the server's error code. Kept here as well as on the server so
 * the app can always name the cause, even if the server sends a code without a usable message.
 */
const GEMINI_CAUSES: Record<string, string> = {
  GEMINI_BUSY: 'Gemini is overloaded right now. This is on Google’s side, not the app. Wait a few seconds and try again.',
  GEMINI_RATE_LIMITED:
    'Gemini’s usage limit was reached: too many requests in a short time, or the API key’s quota is used up. Wait a minute and try again.',
  GEMINI_AUTH: 'Gemini rejected the server’s API key. The key in the server’s settings needs to be fixed.',
  GEMINI_MODEL_NOT_FOUND: 'The server is set to use a Gemini model that does not exist. The model name in the server’s settings needs to be fixed.',
  GEMINI_UNREACHABLE: 'The server could not connect to Gemini. Check the server’s internet connection and try again.',
  GEMINI_TIMEOUT: 'Gemini took too long to answer. Try again; a shorter recording or instruction helps.',
  GEMINI_EMPTY_RESPONSE: 'Gemini returned an empty answer. Please try again.',
  GEMINI_MALFORMED_JSON: 'Gemini’s answer was garbled and could not be read. Please try again.',
  GEMINI_SCHEMA_MISMATCH: 'Gemini’s answer was not in the form the app needs. Please try again, saying it a little more simply.',
  GEMINI_REQUEST_FAILED: 'Gemini refused the request. Please try again.',
};

/**
 * Turns any thrown value into what to show the user: whether the AI service, the ArchitectAI
 * server, the connection or the app itself is at fault, and what happened.
 */
export function describeError(err: unknown): ErrorDescription {
  if (!(err instanceof ApiError)) {
    return { title: 'App problem', text: 'Something went wrong inside the app. Please try again.' };
  }
  // A Gemini code alone marks the error as Gemini's, whatever else the server said.
  const source: ErrorSource = err.code?.startsWith('GEMINI_') ? 'gemini' : err.source;
  const text = (source === 'gemini' && err.code ? GEMINI_CAUSES[err.code] : undefined) ?? err.message;
  return { title: ERROR_TITLES[source], text };
}

const REQUEST_TIMEOUT_MS = 60_000;

async function request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Envelope<T> & { data: T }> {
  const clientId = await getOrCreateClientId();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/api/plans${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-client-id': clientId },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    throw new ApiError(
      controller.signal.aborted
        ? 'The ArchitectAI server did not answer within a minute. It may be busy or stuck; please try again.'
        : `Could not reach the server at ${API_BASE_URL}. Check that the backend is running and your phone is on the same Wi-Fi.`,
      0,
      'network'
    );
  } finally {
    clearTimeout(timeout);
  }

  let envelope: Envelope<T> | null = null;
  try {
    envelope = (await response.json()) as Envelope<T>;
  } catch {
    // Non-JSON response; reported below.
  }

  if (!response.ok || !envelope?.success || envelope.data === undefined) {
    const fieldErrors = envelope?.errors?.map((e) => e.message).join(' ');
    // The server answered, but with nothing readable: say so, and whether it failed or just misbehaved.
    const unreadable =
      response.status >= 500
        ? `The ArchitectAI server failed while handling this (HTTP ${response.status}). This is a server problem, not the AI service. Please try again.`
        : `The ArchitectAI server sent an answer the app could not read (HTTP ${response.status}). Please try again.`;
    throw new ApiError(
      fieldErrors || envelope?.message || unreadable,
      response.status,
      // Older servers do not say where the problem lies: a 5xx is theirs, anything else is the request.
      envelope?.source ?? (response.status >= 500 || !envelope ? 'app' : 'request'),
      envelope?.code
    );
  }

  return envelope as Envelope<T> & { data: T };
}

// ---- Endpoints ----

/** First turn: a spoken description of the home. Starts a session. */
export async function extractFromAudio(input: AudioInput & { plot: Plot }): Promise<RequirementsTurn> {
  const res = await request<ExtractedRequirements>('POST', '/extract-from-audio', input);
  if (!res.sessionId) {
    // Without a session id nothing after this step can work, so stop here and say why.
    throw new ApiError(
      'The ArchitectAI server understood the recording but did not start a plan session. It is probably running an old build: stop it, then start it again with "npm run dev" in the backend folder.',
      200,
      'app',
      'NO_SESSION'
    );
  }
  return { sessionId: res.sessionId, requirements: res.data };
}

/** Answers the open questions, by text and/or voice. */
export async function clarifySession(
  input: { sessionId: string; answerText?: string } & Partial<AudioInput>
): Promise<RequirementsTurn> {
  const res = await request<ExtractedRequirements>('POST', '/clarify', input);
  return { sessionId: res.sessionId ?? input.sessionId, requirements: res.data };
}

/** Builds a floor plan from the session's requirements. */
export async function generatePlan(input: { sessionId: string }): Promise<PlanVersion> {
  return (await request<PlanVersion>('POST', '/generate', input)).data;
}

/** Changes the latest plan by a typed and/or spoken instruction. */
export async function improvePlan(
  input: { sessionId: string; instructionText?: string } & Partial<AudioInput>
): Promise<ImprovedPlan> {
  return (await request<ImprovedPlan>('POST', '/improve', input)).data;
}

/** This device's sessions, most recently updated first. */
export async function listSessions(): Promise<SessionSummary[]> {
  return (await request<SessionSummary[]>('GET', '')).data;
}

/** One session with its requirements and chat history. */
export async function getSession(sessionId: string): Promise<SessionDetail> {
  return (await request<SessionDetail>('GET', `/sessions/${encodeURIComponent(sessionId)}`)).data;
}
