import { ai, GEMINI_MODEL } from "../config/gemini.js";
import {
  extractedRequirementsSchema,
  FACING_DIRECTIONS,
  type ClarifyPlanInput,
  type ExtractedRequirements,
  type ExtractFromAudioInput,
  type Plot,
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

const DOMAIN_RULES = `LANGUAGE
- Users speak Indian English, Hindi, or Hinglish (mixed). Understand terms like "3BHK" (3 bedrooms + hall + kitchen), "pooja room"/"mandir", "attached bathroom"/"attached washroom", "verandah", "balcony", "hall" (living room), "store room", "utility"/"wash area", "car parking"/"porch", "duplex" (2 floors), "G+1" (ground + 1 = 2 floors), "vaastu".
- Write transcripts in the language spoken, using Latin script for Hindi words (Hinglish style). Do not translate, summarise, or clean them up.

REQUIREMENT RULES
- Record ONLY what the user stated or what a term directly implies (e.g. "3BHK" => 3 bedroom, 1 living room, 1 kitchen).
- NEVER invent coordinates, positions, dimensions, or areas. Set "minAreaSqFt" only when the user explicitly gives a size for that room (convert to square feet if they give another unit).
- Room "type" is a lowercase English singular noun: "bedroom", "master bedroom", "bathroom", "kitchen", "living room", "dining room", "pooja room", "balcony", "verandah", "store room", "study", "parking", "staircase", etc.
- Group identical rooms into one entry with "count". Use separate entries when rooms differ (e.g. an attached bathroom vs a common bathroom).
- "attachedTo" is the room type this room is attached to (e.g. a bathroom with attachedTo "master bedroom").
- Per-room wishes go in that room's "preferences" (e.g. "east facing window"). Whole-house wishes go in "generalPreferences" (e.g. "open kitchen", "natural lighting", "vaastu compliant", "pooja room near entrance").
- "floors" is the total number of floors; use 1 if not mentioned.
- "facingDirection" is the direction the house/main entrance faces, only if stated.

AMBIGUITIES
"ambiguities" is a list of clarifying QUESTIONS to ask the user next. Each one must be:
- a single, concise, directly answerable question (e.g. "How many bathrooms do you need?"), in English;
- about something that genuinely blocks drawing a sensible floor plan. Ask about:
  - missing essential rooms (no bathroom, no kitchen, no bedroom, or no living room mentioned);
  - unclear counts or attachment (e.g. "Should the bathroom be attached to the master bedroom or common?");
  - unclear placement the user hinted at but did not finish;
  - plot-size constraints (see PLOT).
- Never ask about cosmetic details (colours, furniture, materials), and never ask something the user already answered.
- At most 4 questions, most important first. Use an empty array when nothing critical is open.

PLOT
- When plot dimensions are given, judge whether the request realistically fits. As a rough guide, about 60-70% of the plot area is buildable per floor after setbacks, and typical minimums are: bedroom 100 sq ft, master bedroom 120, living room 150, kitchen 60, bathroom 35, pooja room 20, plus roughly 15% for walls and circulation. A staircase (about 60 sq ft per floor) is needed when floors > 1.
- If the requested rooms look too tight for the plot and number of floors, ask ONE question that states the constraint and offers a way out (e.g. "Your 20x30 ft plot is tight for 4 bedrooms on one floor - add a second floor or reduce to 3 bedrooms?").
- These guide numbers are ONLY for deciding what to ask. Never write them into "minAreaSqFt" or anywhere else in the output.
- If no plot is given, skip plot-size checks.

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

const EXTRACT_SYSTEM_INSTRUCTION = `You are the requirement-extraction engine for ArchitectAI, an app that designs house floor plans for Indian homeowners.

You receive an audio recording of a user describing the home they want, and usually their plot dimensions. Do three things:
1. Transcribe exactly what the user said into "transcript".
2. Extract their requirements into structured JSON.
3. List the clarifying questions that still need answers in "ambiguities".

If the audio is silent, unintelligible, or not about a house, return an empty transcript (or what was heard), empty "rooms", and one question asking the user to describe the home they want.

${DOMAIN_RULES}`;

const CLARIFY_SYSTEM_INSTRUCTION = `You are the requirement-clarification engine for ArchitectAI, an app that designs house floor plans for Indian homeowners.

You receive: the plot dimensions, the CURRENT REQUIREMENTS already gathered (JSON), the OPEN QUESTIONS the user was asked, and the user's ANSWER (typed text, an audio recording, or both). Do this:
1. Put the user's answer for this turn into "transcript": the typed text verbatim, or an exact transcription of the audio (both, typed text first, if both are given).
2. MERGE the answer into the current requirements:
   - Keep every existing room, preference, floor count and facing direction unchanged unless the answer changes it.
   - Apply additions, removals and changes the user asks for, even if they go beyond the open questions.
   - Do not create duplicate room entries; update "count" or details on the existing entry instead.
3. Rebuild "ambiguities":
   - Remove every question the answer resolved. An answer like "no", "not needed", "you decide" or "no preference" also resolves the question - do not ask it again.
   - Keep open questions the answer did not address, only if they are still critical.
   - Add a new question only if the merged requirements create a new critical problem (e.g. they no longer fit the plot).
   - If the answer is silent, unintelligible or unrelated, return the current requirements unchanged with the same open questions.

${DOMAIN_RULES}`;

const SQ_FT_PER_SQ_M = 10.7639;
const round = (n: number): number => Math.round(n * 10) / 10;

/** Plain-text plot description for the prompt, always including the area in sq ft. */
function describePlot(plot: Plot | undefined): string {
  if (!plot) return "PLOT: not provided.";
  const area = plot.length * plot.breadth;
  if (plot.unit === "ft") {
    return `PLOT: ${plot.length} ft x ${plot.breadth} ft = ${round(area)} sq ft total plot area.`;
  }
  return `PLOT: ${plot.length} m x ${plot.breadth} m = ${round(area)} sq m = ${round(area * SQ_FT_PER_SQ_M)} sq ft total plot area.`;
}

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

type PromptPart = { text: string } | { inlineData: { mimeType: string; data: string } };

/** Calls Gemini in JSON mode and returns output that has passed extractedRequirementsSchema. */
async function generateRequirements(systemInstruction: string, parts: PromptPart[]): Promise<ExtractedRequirements> {
  let text: string | undefined;
  try {
    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts }],
      config: {
        systemInstruction,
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

export async function extractRequirementsFromAudio(input: ExtractFromAudioInput): Promise<ExtractedRequirements> {
  return generateRequirements(EXTRACT_SYSTEM_INSTRUCTION, [
    { inlineData: { mimeType: input.mimeType, data: input.audioBase64 } },
    {
      text: `${describePlot(input.plot)}\n\nTranscribe this recording, extract the house requirements, and list the clarifying questions as JSON.`,
    },
  ]);
}

/** Merges the user's answer (text and/or audio) into the requirements the client is holding. */
export async function clarifyRequirements(input: ClarifyPlanInput): Promise<ExtractedRequirements> {
  // Only the requirement fields go in; the previous transcript and stale ambiguities would just be noise.
  const { transcript: _transcript, ambiguities: _stale, ...current } = input.currentRequirements;

  const context = [
    describePlot(input.plot),
    `CURRENT REQUIREMENTS:\n${JSON.stringify(current, null, 2)}`,
    `OPEN QUESTIONS:\n${input.ambiguities.length ? input.ambiguities.map((q, i) => `${i + 1}. ${q}`).join("\n") : "(none)"}`,
    input.answerText ? `ANSWER (typed):\n${input.answerText}` : null,
    input.audioBase64 ? "ANSWER (audio): see the attached recording." : null,
    "Merge the answer into the current requirements and return the updated JSON with only the remaining critical questions.",
  ]
    .filter((line) => line !== null)
    .join("\n\n");

  const parts: PromptPart[] = [];
  if (input.audioBase64 && input.mimeType) {
    parts.push({ inlineData: { mimeType: input.mimeType, data: input.audioBase64 } });
  }
  parts.push({ text: context });

  return generateRequirements(CLARIFY_SYSTEM_INSTRUCTION, parts);
}
