import { z } from "zod";
import { audioBase64Schema, audioMimeTypeSchema } from "./plan.schema.js";

export const RELATIONS = ["left_of", "right_of", "above", "below"] as const;
export const COMPASS_DIRECTIONS = [
  "north",
  "south",
  "east",
  "west",
  "north_east",
  "north_west",
  "south_east",
  "south_west",
] as const;
export const HOUSE_EDGES = ["front", "back", "left", "right"] as const;
export const SIZE_PREFERENCES = ["compact", "standard", "spacious"] as const;

/** A room reference: a room ID such as "bedroom_1". */
const roomRef = z.string().trim().min(1);

/** Where a room should sit. Coordinates are never part of a constraint; the engine works them out. */
export const spatialConstraintSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("relative"), subject: roomRef, relation: z.enum(RELATIONS), target: roomRef }),
  z.object({ type: z.literal("adjacent"), subject: roomRef, target: roomRef }),
  z.object({ type: z.literal("compass"), subject: roomRef, direction: z.enum(COMPASS_DIRECTIONS) }),
  z.object({ type: z.literal("edge"), subject: roomRef, edge: z.enum(HOUSE_EDGES) }),
  z.object({ type: z.literal("swap"), roomA: roomRef, roomB: roomRef }),
]);

/** What the LLM returns for one improvement instruction. Applied deterministically by the engine. */
export const FILL_TO_EDGE_AXES = ["width", "depth", "both"] as const;
export type FillToEdge = (typeof FILL_TO_EDGE_AXES)[number];

export const planImprovementPatchSchema = z.object({
  transcript: z.string(),
  changeSummary: z.string(),
  addRooms: z
    .array(
      z.object({
        type: z.string().trim().min(1),
        count: z.number().int().min(1).optional(),
        minAreaSqFt: z.number().positive().optional(),
      }),
    )
    .default([]),
  removeRoomIds: z.array(roomRef).default([]),
  resizeRooms: z
    .array(
      z.object({
        roomId: roomRef,
        sizePreference: z.enum(SIZE_PREFERENCES).optional(),
        targetAreaSqFt: z.number().positive().optional(),
        // Single-axis changes, always in feet. Width runs along the frontage (x); depth runs
        // front to back (y). A target sets the side exactly; a delta changes it from its current size.
        targetWidthFt: z.number().positive().optional(),
        targetDepthFt: z.number().positive().optional(),
        widthDeltaFt: z.number().min(-200).max(200).optional(),
        depthDeltaFt: z.number().min(-200).max(200).optional(),
        // "Till the edge" / "full width" / "fill the empty space": stretch the room along this axis
        // as far as its row allows, ignoring the automatic size caps.
        fillToEdge: z.enum(FILL_TO_EDGE_AXES).optional(),
      }),
    )
    .default([]),
  addConstraints: z.array(spatialConstraintSchema).default([]),
  removeConstraintIndexes: z.array(z.number().int().min(0)).default([]),
  // Door tweaks. Doors are otherwise placed automatically; these are kept for every later version.
  addDoors: z
    .array(z.object({ roomA: roomRef, roomB: roomRef, widthFt: z.number().positive().max(12).optional() }))
    .default([]),
  removeDoors: z.array(z.object({ roomA: roomRef, roomB: roomRef })).default([]),
  /**
   * True when the user asked to change the plot itself (bigger, extended, different dimensions).
   * The plot is fixed for the life of a session, so such an instruction is refused as a whole.
   * Note there is deliberately no field anywhere in a patch that carries plot dimensions.
   */
  plotChangeRequested: z.boolean().default(false),
});

/** Request body for POST /api/plans/generate. */
export const generatePlanSchema = z.object({
  sessionId: z.uuid("sessionId must be a valid UUID"),
});

/** Request body for POST /api/plans/improve. */
export const improvePlanSchema = z
  .object({
    sessionId: z.uuid("sessionId must be a valid UUID"),
    instructionText: z.string().trim().min(1, "instructionText must not be empty").optional(),
    audioBase64: audioBase64Schema.optional(),
    mimeType: audioMimeTypeSchema.optional(),
  })
  .refine((body) => body.instructionText !== undefined || body.audioBase64 !== undefined, {
    message: "Provide instructionText or audioBase64",
    path: ["instructionText"],
  })
  .refine((body) => body.audioBase64 === undefined || body.mimeType !== undefined, {
    message: "mimeType is required when audioBase64 is provided",
    path: ["mimeType"],
  });

export type SpatialConstraint = z.infer<typeof spatialConstraintSchema>;
/** A constraint that persists between versions (a swap is applied once and not stored). */
export type PersistentConstraint = Exclude<SpatialConstraint, { type: "swap" }>;
export type CompassDirection = (typeof COMPASS_DIRECTIONS)[number];
export type SizePreference = (typeof SIZE_PREFERENCES)[number];
export type PlanImprovementPatch = z.infer<typeof planImprovementPatchSchema>;
export type GeneratePlanInput = z.infer<typeof generatePlanSchema>;
export type ImprovePlanInput = z.infer<typeof improvePlanSchema>;
