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
  sessionId?: string;
  data?: T;
  code?: string;
  errors?: { field: string; message: string }[];
};

/** Any failed request. `message` is safe to show on screen. */
export class ApiError extends Error {
  /** HTTP status, or 0 when the server could not be reached. */
  readonly status: number;
  /** Backend error code, e.g. "NO_SPEECH" or "GEMINI_TIMEOUT". */
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }

  /** The recording had no usable speech in it. */
  get isNoSpeech(): boolean {
    return this.code === 'NO_SPEECH';
  }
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
        ? 'The server took too long to respond. Please try again.'
        : `Could not reach the server at ${API_BASE_URL}. Check that the backend is running and your phone is on the same Wi-Fi.`,
      0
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
    throw new ApiError(
      fieldErrors || envelope?.message || `Unexpected response from the server (HTTP ${response.status}).`,
      response.status,
      envelope?.code
    );
  }

  return envelope as Envelope<T> & { data: T };
}

// ---- Endpoints ----

/** First turn: a spoken description of the home. Starts a session. */
export async function extractFromAudio(input: AudioInput & { plot: Plot }): Promise<RequirementsTurn> {
  const res = await request<ExtractedRequirements>('POST', '/extract-from-audio', input);
  return { sessionId: res.sessionId ?? '', requirements: res.data };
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
