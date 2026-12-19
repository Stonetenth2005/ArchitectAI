import { z } from "zod";
import { ai, GEMINI_MODEL } from "../config/gemini.js";
import {
  COMPASS_DIRECTIONS,
  FILL_TO_EDGE_AXES,
  HOUSE_EDGES,
  planImprovementPatchSchema,
  RELATIONS,
  SIZE_PREFERENCES,
  type PersistentConstraint,
  type PlanImprovementPatch,
} from "../schemas/improvement.schema.js";
import {
  extractedRequirementsSchema,
  FACING_DIRECTIONS,
  type AudioMimeType,
  type ExtractedRequirements,
  type ExtractFromAudioInput,
  type Plot,
} from "../schemas/plan.schema.js";

export type GeminiExtractionErrorCode =
  | "GEMINI_REQUEST_FAILED"
  | "GEMINI_TIMEOUT"
  | "GEMINI_EMPTY_RESPONSE"
  | "GEMINI_BUSY"
  | "GEMINI_RATE_LIMITED"
  | "GEMINI_AUTH"
  | "GEMINI_MODEL_NOT_FOUND"
  | "GEMINI_UNREACHABLE"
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

/**
 * What to tell the user for each Gemini failure, and the HTTP status to answer with. Every one
 * of these is a problem on the AI service's side (or with how this server is set up to use it),
 * not with what the user said or typed.
 */
export const GEMINI_ERROR_RESPONSES: Record<GeminiExtractionErrorCode, { status: number; message: string }> = {
  GEMINI_BUSY: {
    status: 503,
    message: "Gemini is overloaded right now. This is on Google's side, not the app. Wait a few seconds and try again.",
  },
  GEMINI_RATE_LIMITED: {
    status: 429,
    message:
      "Gemini's usage limit was reached: too many requests in a short time, or the API key's quota is used up. Wait a minute and try again; if it keeps happening, check the key's quota in Google AI Studio.",
  },
  GEMINI_AUTH: {
    status: 502,
    message: "Gemini rejected the server's API key. Check GEMINI_API_KEY in backend/.env and restart the server.",
  },
  GEMINI_MODEL_NOT_FOUND: {
    status: 502,
    message: `Gemini does not have the model "${GEMINI_MODEL}". Check GEMINI_MODEL in backend/.env and restart the server.`,
  },
  GEMINI_UNREACHABLE: {
    status: 502,
    message: "The server could not connect to Gemini. Check the server's internet connection and try again.",
  },
  GEMINI_TIMEOUT: {
    status: 504,
    message: "Gemini took too long to answer. Try again; a shorter recording or instruction helps.",
  },
  GEMINI_EMPTY_RESPONSE: {
    status: 502,
    message: "Gemini returned an empty answer. Please try again.",
  },
  GEMINI_MALFORMED_JSON: {
    status: 502,
    message: "Gemini's answer was garbled and could not be read. Please try again.",
  },
  GEMINI_SCHEMA_MISMATCH: {
    status: 502,
    message: "Gemini's answer was not in the form the app needs. Please try again, saying it a little more simply.",
  },
  GEMINI_REQUEST_FAILED: {
    status: 502,
    message: "Gemini refused the request. Please try again.",
  },
};

/** The recording had nothing usable in it: too small to be speech, or the model heard no speech. */
export class NoSpeechError extends Error {
  constructor(message = "No clear speech detected in the audio. Please try recording again.") {
    super(message);
    this.name = "NoSpeechError";
  }
}

/** Anything smaller cannot hold even a second of speech, so it is rejected without calling Gemini. */
const MIN_AUDIO_BYTES = 2 * 1024;

/** Size of the decoded audio, worked out from the Base64 length without decoding it. */
function audioByteLength(audioBase64: string): number {
  const padding = audioBase64.endsWith("==") ? 2 : audioBase64.endsWith("=") ? 1 : 0;
  return Math.floor((audioBase64.length * 3) / 4) - padding;
}

const isTooSmallToBeSpeech = (audioBase64: string): boolean => audioByteLength(audioBase64) < MIN_AUDIO_BYTES;

const NO_SPEECH_RULE = `NO-SPEECH RULE (check this FIRST, it overrides everything else)
Listen to the audio before doing anything. If it contains only silence, background noise, static, music, or no discernible human speech about house / room planning, then DO NOT invent, guess or assume anything. The plot dimensions, room lists and examples in this prompt are NOT things the user said - never turn them into a transcript. In that case:
- set "hasSpeech": false
- set "transcript": ""
- change nothing and add nothing (no rooms, no preferences, no questions, no edits).
Set "hasSpeech": true only when you can actually hear a person speaking words that you can transcribe.`;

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
- NEVER ask about, or remark on, room sizes, dimensions or areas ("What size should the bedrooms be?", "Room sizes are not specified"). Missing room sizes are not a gap: the layout engine sizes every room automatically to suit the plot. A room without a stated size simply has no "minAreaSqFt". The only size-related question allowed is the plot-fit question described under PLOT.
- At most 4 questions, most important first. Use an empty array when nothing critical is open.

PLOT
- When plot dimensions are given, judge whether the request realistically fits. As a rough guide, about 60-70% of the plot area is buildable per floor after setbacks, and typical minimums are: bedroom 100 sq ft, master bedroom 120, living room 150, kitchen 60, bathroom 35, pooja room 20, plus roughly 15% for walls and circulation. A staircase (about 60 sq ft per floor) is needed when floors > 1.
- If the requested rooms look too tight for the plot and number of floors, ask ONE question that states the constraint and offers a way out (e.g. "Your 20x30 ft plot is tight for 4 bedrooms on one floor - add a second floor or reduce to 3 bedrooms?").
- These guide numbers are ONLY for deciding what to ask. Never write them into "minAreaSqFt" or anywhere else in the output.
- If no plot is given, skip plot-size checks.

OUTPUT
Return a single JSON object, no markdown, with exactly this shape. Omit optional fields rather than using null.
{
  "hasSpeech": boolean,
  "transcript": string,
  "rooms": [{ "type": string, "count": integer >= 1, "minAreaSqFt"?: number, "attachedTo"?: string, "preferences"?: string[] }],
  "floors": integer >= 1,
  "facingDirection"?: ${FACING_DIRECTIONS.map((d) => `"${d}"`).join(" | ")},
  "generalPreferences": string[],
  "ambiguities": string[]
}`;

const EXTRACT_SYSTEM_INSTRUCTION = `You are the requirement-extraction engine for ArchitectAI, an app that designs house floor plans for Indian homeowners.

You receive an audio recording of a user describing the home they want, and usually their plot dimensions.

${NO_SPEECH_RULE}

If there is speech, do three things:
1. Transcribe exactly what the user said into "transcript".
2. Extract their requirements into structured JSON.
3. List the clarifying questions that still need answers in "ambiguities".

${DOMAIN_RULES}`;

const CLARIFY_SYSTEM_INSTRUCTION = `You are the requirement-clarification engine for ArchitectAI, an app that designs house floor plans for Indian homeowners.

You receive: the plot dimensions, the CURRENT REQUIREMENTS already gathered (JSON), the OPEN QUESTIONS the user was asked, and the user's ANSWER (typed text, an audio recording, or both).

${NO_SPEECH_RULE}
When the answer is audio with no speech, return the CURRENT REQUIREMENTS unchanged with "hasSpeech": false. A typed answer always counts as speech ("hasSpeech": true).

Otherwise do this:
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

// TEMP (debugging aid): kept below the mobile app's 60 s timeout so the app sees this error, not its own.
const GEMINI_TIMEOUT_MS = 45_000;

/** Waits before the 2nd, 3rd and 4th attempt when Gemini is overloaded or rate-limited. */
const RETRY_DELAYS_MS = [1_000, 2_500, 5_000] as const;

const statusOf = (err: unknown): number | undefined =>
  typeof err === "object" && err !== null && typeof (err as { status?: unknown }).status === "number"
    ? (err as { status: number }).status
    : undefined;

/** Overloaded (503), rate-limited (429) or a passing server fault (500): worth trying again. */
const isTransient = (err: unknown): boolean => [429, 500, 503].includes(statusOf(err) ?? 0);

type PromptPart = { text: string } | { inlineData: { mimeType: string; data: string } };

/** Calls Gemini in JSON mode and returns output that has passed the given Zod schema. */
async function generateJson<S extends z.ZodType>(
  systemInstruction: string,
  parts: PromptPart[],
  schema: S,
): Promise<z.output<S>> {
  let text: string | undefined;
  // One deadline for the whole call, retries included.
  const timeoutSignal = AbortSignal.timeout(GEMINI_TIMEOUT_MS);
  const startedAt = Date.now();
  for (let attempt = 0; text === undefined; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: [{ role: "user", parts }],
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          temperature: 0,
          abortSignal: timeoutSignal,
        },
      });
      text = response.text ?? "";
      console.log(`[gemini] ${GEMINI_MODEL} responded in ${Date.now() - startedAt} ms${attempt > 0 ? ` (after ${attempt} retr${attempt === 1 ? "y" : "ies"})` : ""}`);
    } catch (err) {
      if (timeoutSignal.aborted) {
        throw new GeminiExtractionError(
          "GEMINI_TIMEOUT",
          `Gemini did not respond within ${GEMINI_TIMEOUT_MS / 1000} s`,
          { cause: err },
        );
      }
      const status = statusOf(err);
      if (!isTransient(err)) {
        // Failures that retrying cannot fix, named so the user can be told what is actually wrong.
        const invalidKey = status === 400 && /api[ _-]?key/i.test(err instanceof Error ? err.message : "");
        if (status === 401 || status === 403 || invalidKey) {
          throw new GeminiExtractionError("GEMINI_AUTH", `Gemini rejected the API key (HTTP ${status})`, { cause: err });
        }
        if (status === 404) {
          throw new GeminiExtractionError("GEMINI_MODEL_NOT_FOUND", `Gemini has no model called "${GEMINI_MODEL}"`, { cause: err });
        }
        if (status === undefined) {
          throw new GeminiExtractionError("GEMINI_UNREACHABLE", "Could not connect to Gemini", { cause: err });
        }
        throw new GeminiExtractionError("GEMINI_REQUEST_FAILED", `Gemini refused the request (HTTP ${status})`, { cause: err });
      }
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        throw status === 429
          ? new GeminiExtractionError("GEMINI_RATE_LIMITED", `Gemini rate limit or quota hit on all ${attempt + 1} attempts`, { cause: err })
          : new GeminiExtractionError("GEMINI_BUSY", `Gemini was overloaded on all ${attempt + 1} attempts (HTTP ${status})`, { cause: err });
      }
      console.warn(`[gemini] ${GEMINI_MODEL} is busy (HTTP ${statusOf(err)}); retrying in ${delay} ms`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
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

  const parsed = schema.safeParse(stripNulls(json));
  if (!parsed.success) {
    throw new GeminiExtractionError("GEMINI_SCHEMA_MISMATCH", "Gemini output did not match the expected schema", {
      details: parsed.error.issues,
    });
  }

  return parsed.data;
}

/** What Gemini returns for requirements: the public shape plus its own "did I hear anyone?" flag. */
const requirementsOutputSchema = extractedRequirementsSchema.extend({ hasSpeech: z.boolean().default(true) });

/**
 * True for a clarifying question about how big rooms should be. Room sizes are worked out by the
 * layout engine, so such a question is dropped even if the model asks it despite the prompt.
 * Questions about the PLOT being too small for the request are kept.
 */
export function asksForRoomSize(question: string): boolean {
  if (/\bplot\b/i.test(question)) return false;
  // "area" on its own is a size; "living area", "wash area" and the like are places.
  const areaAsSize = /(?<!\b(?:living|dining|sitting|wash|utility|service|parking|play|study|work|open|common|storage|pooja|kitchen|entrance)\s)\bareas?\b/i;
  return (
    areaAsSize.test(question) ||
    /\b(sizes?|sized|dimensions?|measurements?|footage|square (feet|foot|met(er|re)s?)|sq\.? ?(ft|feet|m)|how (big|large|small|wide|long|deep)|length and (breadth|width)|width and (depth|length))\b/i.test(question)
  );
}

async function generateRequirements(
  systemInstruction: string,
  parts: PromptPart[],
): Promise<{ requirements: ExtractedRequirements; hasSpeech: boolean }> {
  const { hasSpeech, ...requirements } = await generateJson(systemInstruction, parts, requirementsOutputSchema);
  return { requirements: { ...requirements, ambiguities: requirements.ambiguities.filter((q) => !asksForRoomSize(q)) }, hasSpeech };
}

/** @throws NoSpeechError when the recording is too small to be speech or the model hears none. */
export async function extractRequirementsFromAudio(input: ExtractFromAudioInput): Promise<ExtractedRequirements> {
  if (isTooSmallToBeSpeech(input.audioBase64)) throw new NoSpeechError();

  const { requirements, hasSpeech } = await generateRequirements(EXTRACT_SYSTEM_INSTRUCTION, [
    { inlineData: { mimeType: input.mimeType, data: input.audioBase64 } },
    {
      text: `${describePlot(input.plot)}\n\nFirst decide whether the recording contains human speech. If it does, transcribe it, extract the house requirements, and list the clarifying questions as JSON. If it does not, return "hasSpeech": false with an empty transcript and no rooms.`,
    },
  ]);

  // Whatever else the model returned, no speech means nothing may be kept.
  if (!hasSpeech || !requirements.transcript.trim()) throw new NoSpeechError();
  return requirements;
}

export interface ClarifyRequirementsInput {
  plot?: Plot;
  currentRequirements: ExtractedRequirements;
  /** The open questions from the previous turn. */
  ambiguities: string[];
  answerText?: string;
  audioBase64?: string;
  mimeType?: AudioMimeType;
}

/**
 * Merges the user's answer (text and/or audio) into the requirements gathered so far.
 * @throws NoSpeechError when the only answer is audio with no speech in it.
 */
export async function clarifyRequirements(input: ClarifyRequirementsInput): Promise<ExtractedRequirements> {
  // A recording too small to be speech is dropped; that is only an error if it was the whole answer.
  const audioBase64 = input.audioBase64 && !isTooSmallToBeSpeech(input.audioBase64) ? input.audioBase64 : undefined;
  if (!audioBase64 && !input.answerText) throw new NoSpeechError();

  // Only the requirement fields go in; the previous transcript and stale ambiguities would just be noise.
  const { transcript: _transcript, ambiguities: _stale, ...current } = input.currentRequirements;

  const context = [
    describePlot(input.plot),
    `CURRENT REQUIREMENTS:\n${JSON.stringify(current, null, 2)}`,
    `OPEN QUESTIONS:\n${input.ambiguities.length ? input.ambiguities.map((q, i) => `${i + 1}. ${q}`).join("\n") : "(none)"}`,
    input.answerText ? `ANSWER (typed):\n${input.answerText}` : null,
    audioBase64 ? "ANSWER (audio): see the attached recording." : null,
    "Merge the answer into the current requirements and return the updated JSON with only the remaining critical questions.",
  ]
    .filter((line) => line !== null)
    .join("\n\n");

  const parts: PromptPart[] = [];
  if (audioBase64 && input.mimeType) {
    parts.push({ inlineData: { mimeType: input.mimeType, data: audioBase64 } });
  }
  parts.push({ text: context });

  const { requirements, hasSpeech } = await generateRequirements(CLARIFY_SYSTEM_INSTRUCTION, parts);
  if (!input.answerText && (!hasSpeech || !requirements.transcript.trim())) throw new NoSpeechError();
  return requirements;
}

const quoted = (values: readonly string[]): string => values.map((v) => `"${v}"`).join(" | ");

const IMPROVE_SYSTEM_INSTRUCTION = `You are the plan-editing interpreter for ArchitectAI, an app that designs house floor plans for Indian homeowners.

A floor plan already exists. You receive its ROOMS (with exact ids), its DOORS, its current RULES (numbered), and the user's INSTRUCTION (typed text, an audio recording, or both) asking for a change. Translate the instruction into a JSON patch. A separate deterministic engine applies the patch and computes all positions and sizes.

${NO_SPEECH_RULE}
When the instruction is audio with no speech, return "hasSpeech": false, an empty "transcript", and every list empty. A typed instruction always counts as speech ("hasSpeech": true).

ABSOLUTE RULES
- NEVER output coordinates, x/y positions, widths, heights or any geometry. Only say WHAT should change.
- Refer to existing rooms ONLY by the exact ids listed under ROOMS (e.g. "pooja_room_1"). Users say "bedroom 1", "pooja room", "the kitchen", "master bedroom"; map these to the matching id. If the user does not give a number and several rooms of that type exist, pick the lowest-numbered one.
- Include only what the user asked for. Leave every other list empty.
- Users speak Indian English, Hindi, or Hinglish. "bada karo"/"bigger" = larger; "chhota karo"/"smaller" = smaller; "hata do"/"remove" = remove; "ke bagal mein"/"ke paas" = next to; "left mein"/"baayein" = left; "right mein"/"daayein" = right; "aage"/"saamne" = front; "peeche" = back.

THE PLOT IS LOCKED
The plot dimensions (length, breadth, total area) are strictly fixed and cannot be extended, enlarged, shrunk or changed in any way. If the user asks to extend the plot, make the plot or land bigger or smaller, increase the land area, or give the plot new dimensions ("plot ko bada karo", "extend the plot to 40x50", "add 10 feet to the site"), do NOT try to honour it by resizing or adding rooms. Return a no-op patch: "plotChangeRequested": true, every list empty, and a "changeSummary" explaining that the plot dimensions are locked and a new plan must be started for a different plot. This applies even when the same instruction also asks for other changes. Making ROOMS bigger or smaller is fine and is NOT a plot change.

PLAN ORIENTATION
The plan is viewed from above with the FRONT of the house (road / entrance side) at the bottom.
- "left_of" / "right_of": as seen on that plan.
- "above": further toward the BACK of the house. "below": nearer the FRONT.
- "behind X" = above X. "in front of X" = below X.

FIELDS
- "transcript": the user's instruction for this turn: typed text verbatim, or an exact transcription of the audio in the language spoken (Latin script for Hindi).
- "changeSummary": one short English sentence saying what will change (e.g. "Moved the pooja room to the left of bedroom 1 and made the kitchen larger."). If nothing can be applied, say so and why.
- "addRooms": new rooms to add. "type" is a lowercase English singular noun ("bedroom", "bathroom", "study", "store room", "balcony"...). "count" only if more than one. "minAreaSqFt" only if the user states a size.
- "removeRoomIds": ids of rooms to delete.
- "resizeRooms": for each room to resize, "roomId" plus ONE of these four kinds of change. Decide which kind the user means:
  1. WHOLE-ROOM size ("make the kitchen bigger", "bedroom 2 should be 100 square feet", "smaller pooja room"): EITHER "targetAreaSqFt" (only when the user states an explicit area; convert to sq ft) OR "sizePreference": "spacious" for bigger/larger, "compact" for smaller, "standard" to reset. Do NOT set any width or depth field.
  2. WIDTH only: the side along the front of the house, left to right ("wider", "narrower", "widen", "breadth", "chauda", "chaudai"). Use "widthDeltaFt" for a change by an amount ("widen the kitchen by 2 feet" -> 2, "1 foot narrower" -> -1) or "targetWidthFt" for an exact width ("make bedroom 1 width 14 ft" -> 14). Do NOT set "depthDeltaFt", "targetDepthFt", "targetAreaSqFt" or "sizePreference".
  3. DEPTH only: the side running front to back ("deeper", "longer", "shorter", "depth", "length", "lamba", "lambai"). Use "depthDeltaFt" for a change by an amount ("reduce the depth of bathroom 2 by 1 ft" -> -1) or "targetDepthFt" for an exact depth ("make bedroom 1 depth 14 feet" -> 14). Do NOT set "widthDeltaFt", "targetWidthFt", "targetAreaSqFt" or "sizePreference".
  All width/depth values are in FEET; convert metres (1 m = 3.28 ft). When the user names an axis but no amount ("widen the kitchen a bit", "make the living room deeper", "slightly narrower pooja room"), use a delta of 2 (or -2) for main rooms (living room, dining, bedrooms, kitchen, study) and 1 (or -1) for small rooms (bathroom, pooja room, store, utility, balcony). Set both a width and a depth field only if the user asks for both ("make the study 10 by 12 feet" -> "targetWidthFt": 10, "targetDepthFt": 12). Each room's current width and depth are listed under ROOMS.
  4. STRETCH TO THE EDGE: when the user wants a room to take up the free space beside or behind it rather than a specific size ("till the edge", "up to the wall/boundary", "full width", "stretch the balcony across the front", "fill the empty space next to the kitchen", "kinare tak", "poori chaudai"), set "fillToEdge" and no other size field: "width" for sideways (left/right edge, "across the front", "full width", empty space beside the room), "depth" for front-to-back (front/back edge, empty space behind or in front of the room, "full depth"), "both" when the user just says to fill the empty space around the room or names no direction. If several rooms are named ("fill the empty space at the back with bathroom 1 and bathroom 2"), add one entry per room.
- "addConstraints": positioning rules, each one of:
  - { "type": "relative", "subject": id, "relation": ${quoted(RELATIONS)}, "target": id }  -> "move X to the left of Y", "put X behind Y"
  - { "type": "adjacent", "subject": id, "target": id }  -> "X next to / beside / attached to Y"
  - { "type": "compass", "subject": id, "direction": ${quoted(COMPASS_DIRECTIONS)} }  -> "X in the north-east", "kitchen in the south-east corner"
  - { "type": "edge", "subject": id, "edge": ${quoted(HOUSE_EDGES)} }  -> "X at the front / back / left side / right side of the house"
  - { "type": "swap", "roomA": id, "roomB": id }  -> "swap X and Y", "exchange X with Y"
  The "subject" is always the room being moved. To position a room you are adding in the same patch, refer to it by its type (e.g. "study").
- "removeConstraintIndexes": numbers of existing RULES to delete: when the user cancels a rule ("pooja room can be anywhere now"), or when a new rule for the same room contradicts an old one.
- "addDoors": doors the user asks for between two rooms ("add a door between the kitchen and bedroom 1", "connect the study to the living room", "kitchen se balcony mein darwaza"): { "roomA": id, "roomB": id }, plus "widthFt" only if the user states a door width (in feet). Doors are otherwise placed automatically, so never add one the user did not ask for. Adding a door is strictly additive: every door under DOORS stays, so "add a door" must never put anything in "removeDoors". Only when the user says to MOVE or REPLACE a door ("move the kitchen door to the dining room side") use both: the old pair in "removeDoors" and the new pair in "addDoors".
- "removeDoors": doors the user wants gone ("remove the door between the living room and the pooja room", "close off the kitchen from bedroom 1", "darwaza hata do", "door band karo"): { "roomA": id, "roomB": id }, one entry per door, using the two room ids of that door as listed under DOORS. A door is not a room: never use "removeRoomIds" for this.
  - When the user names only ONE room ("remove the kitchen door", "bedroom 2 ka darwaza hata do"), look at DOORS: if that room has exactly one interior door, remove it; if it has several and the user says "the door" without saying which, remove the first one listed for that room and name it in "changeSummary"; if the user says "all doors" / "every door" of the room, add one entry for each of its interior doors.
  - The main entrance (listed as "exterior") can never be removed. If the user asks for that, leave "removeDoors" empty and say so in "changeSummary".
  - If DOORS has no door between the rooms the user names, leave "removeDoors" empty and say in "changeSummary" that there is no such door.

If the instruction is unintelligible or not about changing the plan, return empty lists and explain in "changeSummary".

OUTPUT
Return a single JSON object, no markdown, with exactly this shape. Omit optional fields rather than using null.
{
  "hasSpeech": boolean,
  "transcript": string,
  "changeSummary": string,
  "addRooms": [{ "type": string, "count"?: integer >= 1, "minAreaSqFt"?: number }],
  "removeRoomIds": string[],
  "resizeRooms": [{ "roomId": string, "sizePreference"?: ${quoted(SIZE_PREFERENCES)}, "targetAreaSqFt"?: number, "targetWidthFt"?: number, "targetDepthFt"?: number, "widthDeltaFt"?: number, "depthDeltaFt"?: number, "fillToEdge"?: ${quoted(FILL_TO_EDGE_AXES)} }],
  "addConstraints": [ ...constraint objects as above ],
  "removeConstraintIndexes": integer[],
  "addDoors": [{ "roomA": string, "roomB": string, "widthFt"?: number }],
  "removeDoors": [{ "roomA": string, "roomB": string }],
  "plotChangeRequested": boolean
}`;

export interface InterpretImprovementInput {
  plot: Plot;
  /** The rooms of the latest plan version, with the exact IDs the patch must use. */
  rooms: { id: string; label: string; areaSqFt: number; widthFt: number; depthFt: number }[];
  /** The doors drawn on the latest version. `roomA` is "exterior" for the main entrance. */
  doors: { roomA: string; roomB: string }[];
  /** The latest version's rules, in index order. */
  constraints: PersistentConstraint[];
  instructionText?: string;
  audioBase64?: string;
  mimeType?: AudioMimeType;
}

/** What Gemini returns for an improvement: the patch plus its own "did I hear anyone?" flag. */
const improvementOutputSchema = planImprovementPatchSchema.extend({ hasSpeech: z.boolean().default(true) });

/**
 * Turns a spoken/typed change request into a validated patch. It never produces geometry.
 * @throws NoSpeechError when the only instruction is audio with no speech in it.
 */
export async function interpretImprovement(input: InterpretImprovementInput): Promise<PlanImprovementPatch> {
  // A recording too small to be speech is dropped; that is only an error if it was the whole instruction.
  const audioBase64 = input.audioBase64 && !isTooSmallToBeSpeech(input.audioBase64) ? input.audioBase64 : undefined;
  if (!audioBase64 && !input.instructionText) throw new NoSpeechError("No clear instruction detected in the audio.");

  const context = [
    describePlot(input.plot),
    `ROOMS:\n${input.rooms.map((r) => `- ${r.id} ("${r.label}", ${Math.round(r.areaSqFt)} sq ft, width ${r.widthFt} ft, depth ${r.depthFt} ft)`).join("\n")}`,
    `DOORS:\n${input.doors.length ? input.doors.map((d) => (d.roomA === "exterior" ? `- main entrance: exterior -> ${d.roomB} (cannot be removed)` : `- ${d.roomA} <-> ${d.roomB}`)).join("\n") : "(none)"}`,
    `RULES:\n${input.constraints.length ? input.constraints.map((c, i) => `${i}. ${JSON.stringify(c)}`).join("\n") : "(none)"}`,
    input.instructionText ? `INSTRUCTION (typed):\n${input.instructionText}` : null,
    audioBase64 ? "INSTRUCTION (audio): see the attached recording." : null,
    "Return the JSON patch for this instruction.",
  ]
    .filter((line) => line !== null)
    .join("\n\n");

  const parts: PromptPart[] = [];
  if (audioBase64 && input.mimeType) {
    parts.push({ inlineData: { mimeType: input.mimeType, data: audioBase64 } });
  }
  parts.push({ text: context });

  const { hasSpeech, ...patch } = await generateJson(IMPROVE_SYSTEM_INSTRUCTION, parts, improvementOutputSchema);
  if (!input.instructionText && (!hasSpeech || !patch.transcript.trim())) {
    // Whatever edits the model proposed, with no speech none of them may be applied.
    throw new NoSpeechError("No clear instruction detected in the audio.");
  }
  return patch;
}
