import { API_BASE_URL } from '@/config/api';

// Mirrors backend/src/schemas/plan.schema.ts (extractedRequirementsSchema).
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

type ApiResponse = {
  success: boolean;
  message: string;
  data?: ExtractedRequirements;
  code?: string;
  errors?: { field: string; message: string }[];
};

const REQUEST_TIMEOUT_MS = 60_000;

/** POST /api/plans/extract-from-audio. Throws an Error whose message is safe to show on screen. */
export async function extractRequirementsFromAudio(
  audioBase64: string,
  mimeType: string
): Promise<ExtractedRequirements> {
  const url = `${API_BASE_URL}/api/plans/extract-from-audio`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64, mimeType }),
      signal: controller.signal,
    });
  } catch {
    throw new Error(
      controller.signal.aborted
        ? 'The server took too long to respond. Please try again.'
        : `Network error: could not reach ${API_BASE_URL}. Is the backend running, and is your phone on the same Wi-Fi as your laptop? (See src/config/api.ts)`
    );
  } finally {
    clearTimeout(timeout);
  }

  let body: ApiResponse | null = null;
  try {
    body = (await response.json()) as ApiResponse;
  } catch {
    // Non-JSON response; reported below.
  }

  if (!response.ok || !body?.success || !body.data) {
    const message = body?.message ?? 'Unexpected response from the server';
    const fieldErrors = body?.errors?.map((e) => `${e.field}: ${e.message}`).join('; ');
    const code = body?.code ? ` [${body.code}]` : '';
    throw new Error(`${message}${code}${fieldErrors ? ` — ${fieldErrors}` : ''} (HTTP ${response.status})`);
  }

  return body.data;
}
