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

/** Request body for POST /api/plans/extract-from-audio. */
export const extractFromAudioSchema = z.object({
  audioBase64: z
    .string({ error: "audioBase64 is required" })
    .min(1, "audioBase64 is required")
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, "audioBase64 must be a plain Base64 string (no data: prefix)"),
  mimeType: z.enum(SUPPORTED_AUDIO_MIME_TYPES, {
    error: `mimeType must be one of: ${SUPPORTED_AUDIO_MIME_TYPES.join(", ")}`,
  }),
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

export type ExtractFromAudioInput = z.infer<typeof extractFromAudioSchema>;
export type ExtractedRoom = z.infer<typeof extractedRoomSchema>;
export type ExtractedRequirements = z.infer<typeof extractedRequirementsSchema>;
