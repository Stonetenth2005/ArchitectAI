import { z } from "zod";

export const SUPPORTED_AUDIO_MIME_TYPES = [
  "audio/m4a",
  "audio/mp4",
  "audio/wav",
  "audio/mpeg",
  "audio/webm",
] as const;

export const FACING_DIRECTIONS = [
  "north",
  "south",
  "east",
  "west",
  "northeast",
  "northwest",
  "southeast",
  "southwest",
] as const;

export const audioBase64Schema = z
  .string({ error: "audioBase64 is required" })
  .min(1, "audioBase64 is required")
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, "audioBase64 must be a plain Base64 string (no data: prefix)");

export const audioMimeTypeSchema = z.enum(SUPPORTED_AUDIO_MIME_TYPES, {
  error: `mimeType must be one of: ${SUPPORTED_AUDIO_MIME_TYPES.join(", ")}`,
});

/** The user's plot. Sent with the first recording and stored with the session. */
export const plotSchema = z.object({
  length: z.number({ error: "length must be a positive number" }).positive("length must be a positive number"),
  breadth: z.number({ error: "breadth must be a positive number" }).positive("breadth must be a positive number"),
  unit: z.enum(["ft", "m"], { error: 'unit must be "ft" or "m"' }),
});

/** Request body for POST /api/plans/extract-from-audio. */
export const extractFromAudioSchema = z.object({
  audioBase64: audioBase64Schema,
  mimeType: audioMimeTypeSchema,
  // Optional so clients that don't know the plot yet still work; without it there are no plot-size checks.
  plot: plotSchema.optional(),
});

export const extractedRoomSchema = z.object({
  type: z.string().trim().min(1),
  count: z.number().int().min(1),
  minAreaSqFt: z.number().positive().optional(),
  attachedTo: z.string().trim().min(1).optional(),
  preferences: z.array(z.string()).optional(),
});

/** Shape Gemini must return. Anything that fails this never leaves the service. */
export const extractedRequirementsSchema = z.object({
  transcript: z.string(),
  rooms: z.array(extractedRoomSchema),
  floors: z.number().int().positive().default(1),
  facingDirection: z.enum(FACING_DIRECTIONS).optional(),
  generalPreferences: z.array(z.string()).default([]),
  ambiguities: z.array(z.string()).default([]),
});

/**
 * Request body for POST /api/plans/clarify.
 * The conversation (plot, requirements so far, open questions) is loaded from Postgres by sessionId;
 * the client only sends the user's answer, typed and/or spoken.
 */
export const clarifyPlanSchema = z
  .object({
    sessionId: z.uuid("sessionId must be a valid UUID"),
    answerText: z.string().trim().min(1, "answerText must not be empty").optional(),
    audioBase64: audioBase64Schema.optional(),
    mimeType: audioMimeTypeSchema.optional(),
  })
  .refine((body) => body.answerText !== undefined || body.audioBase64 !== undefined, {
    message: "Provide answerText or audioBase64",
    path: ["answerText"],
  })
  .refine((body) => body.audioBase64 === undefined || body.mimeType !== undefined, {
    message: "mimeType is required when audioBase64 is provided",
    path: ["mimeType"],
  });

export const sessionIdParamSchema = z.object({
  sessionId: z.uuid("sessionId must be a valid UUID"),
});

export const jobIdParamSchema = z.object({
  jobId: z.uuid("jobId must be a valid UUID"),
});

export const planVersionParamSchema = sessionIdParamSchema.extend({
  version: z.coerce.number().int().min(1, "version must be a positive whole number").max(1_000_000),
});

export type Plot = z.infer<typeof plotSchema>;
export type ExtractFromAudioInput = z.infer<typeof extractFromAudioSchema>;
export type ClarifyPlanInput = z.infer<typeof clarifyPlanSchema>;
export type ExtractedRoom = z.infer<typeof extractedRoomSchema>;
export type ExtractedRequirements = z.infer<typeof extractedRequirementsSchema>;
export type AudioMimeType = (typeof SUPPORTED_AUDIO_MIME_TYPES)[number];
