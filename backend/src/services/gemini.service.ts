import { ai, GEMINI_MODEL } from "../config/gemini.js";
import {
  extractedRequirementsSchema,
  FACING_DIRECTIONS,
  type ExtractedRequirements,
  type ExtractFromAudioInput,
} from "../schemas/plan.schema.js";

export type GeminiExtractionErrorCode =
  | "GEMINI_REQUEST_FAILED"
  | "GEMINI_EMPTY_RESPONSE"
  | "GEMINI_MALFORMED_JSON"
  | "GEMINI_SCHEMA_MISMATCH";

/** Thrown whenever Gemini cannot give us output that passes validation. */
export class GeminiExtractionError extends Error {
  readonly code: GeminiExtractionErrorCode;
  readonly details?: unknown;

  constructor(code: GeminiExtractionErrorCode, message: string, options?: { cause?: unknown; details?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "GeminiExtractionError";
    this.code = code;
    this.details = options?.details;
  }
}

const SYSTEM_INSTRUCTION = `You are the requirement-extraction engine for ArchitectAI, an app that designs house floor plans for Indian homeowners.

You receive an audio recording of a user describing the home they want. Do two things:
1. Transcribe exactly what the user said.
2. Extract their requirements into structured JSON.

LANGUAGE
- Users speak Indian English, Hindi, or Hinglish (mixed). Understand terms like "3BHK" (3 bedrooms + hall + kitchen), "pooja room"/"mandir", "attached bathroom"/"attached washroom", "verandah", "balcony", "hall" (living room), "store room", "utility"/"wash area", "car parking"/"porch", "duplex" (2 floors), "G+1" (ground + 1 = 2 floors), "vaastu".
- Write the transcript in the language spoken, using Latin script for Hindi words (Hinglish style). Do not translate, summarise, or clean it up.

EXTRACTION RULES
- Extract ONLY what the user stated or what a term directly implies (e.g. "3BHK" => 3 bedroom, 1 living room, 1 kitchen).
- NEVER invent coordinates, positions, dimensions, or areas. Set "minAreaSqFt" only when the user explicitly gives a size for that room (convert to square feet if they give another unit).
- Room "type" is a lowercase English singular noun: "bedroom", "master bedroom", "bathroom", "kitchen", "living room", "dining room", "pooja room", "balcony", "verandah", "store room", "study", "parking", "staircase", etc.
- Group identical rooms into one entry with "count". Use separate entries when rooms differ (e.g. an attached bathroom vs a common bathroom).
- "attachedTo" is the room type this room is attached to (e.g. a bathroom with attachedTo "master bedroom").
- Per-room wishes go in that room's "preferences" (e.g. "east facing window"). Whole-house wishes go in "generalPreferences" (e.g. "open kitchen", "natural lighting", "vaastu compliant", "pooja room near entrance").
- "floors" is the total number of floors; use 1 if not mentioned.
- "facingDirection" is the direction the house/main entrance faces, only if stated.
- "ambiguities" lists missing or unclear details the user should clarify later (e.g. "Number of bathrooms not specified"). Keep each one short.
- If the audio is silent, unintelligible, or not about a house, return an empty transcript (or what was heard), empty "rooms", and explain in "ambiguities".

OUTPUT
Return a single JSON object, no markdown, with exactly this shape. Omit optional fields rather than using null.
{
  "transcript": string,
  "rooms": [{ "type": string, "count": integer >= 1, "minAreaSqFt"?: number, "attachedTo"?: string, "preferences"?: string[] }],
  "floors": integer >= 1,
  "facingDirection"?: ${FACING_DIRECTIONS.map((d) => `"${d}"`).join(" | ")},
  "generalPreferences": string[],
  "ambiguities": string[]
}`;

/** Gemini sometimes emits null for absent optional fields; treat null as "omitted". */
function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((v) => v !== null).map(stripNulls);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== null)
        .map(([k, v]) => [k, stripNulls(v)]),
    );
  }
  return value;
}

export async function extractRequirementsFromAudio(
  input: ExtractFromAudioInput,
): Promise<ExtractedRequirements> {
  let text: string | undefined;
  try {
    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: input.mimeType, data: input.audioBase64 } },
            { text: "Transcribe this recording and extract the house requirements as JSON." },
          ],
        },
      ],
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        responseMimeType: "application/json",
        temperature: 0,
      },
    });
    text = response.text;
  } catch (err) {
    throw new GeminiExtractionError("GEMINI_REQUEST_FAILED", "Request to Gemini failed", { cause: err });
  }

  if (!text?.trim()) {
    throw new GeminiExtractionError("GEMINI_EMPTY_RESPONSE", "Gemini returned an empty response");
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new GeminiExtractionError("GEMINI_MALFORMED_JSON", "Gemini returned malformed JSON", {
      cause: err,
      details: text.slice(0, 500),
    });
  }

  const parsed = extractedRequirementsSchema.safeParse(stripNulls(json));
  if (!parsed.success) {
    throw new GeminiExtractionError(
      "GEMINI_SCHEMA_MISMATCH",
      "Gemini output did not match the expected requirements schema",
      { details: parsed.error.issues },
    );
  }

  return parsed.data;
}
