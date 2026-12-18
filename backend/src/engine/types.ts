import type { FillToEdge, PersistentConstraint, SizePreference } from "../schemas/improvement.schema.js";
import type { ExtractedRequirements, Plot } from "../schemas/plan.schema.js";
import type { DoorChanges } from "./doors.js";

/**
 * COORDINATE SYSTEM (all values in feet)
 * - Origin (0, 0) is the FRONT-LEFT corner of the plot; the front is the road / entrance side.
 * - x runs left -> right along the front (0 .. plot.width).
 * - y runs front -> back (0 .. plot.height).
 * - "left"/"right" are as seen on a plan drawn with the front at the bottom of the page;
 *   "above" means further back (larger y), "below" means nearer the front (smaller y).
 */

export type Zone = "public" | "service" | "private";

export type FacingDirection = NonNullable<ExtractedRequirements["facingDirection"]>;

/** The plot in canonical feet. width = breadth (frontage), height = length (depth). */
export interface PlotFt {
  width: number;
  height: number;
  areaSqFt: number;
}

/** One individual room the plan must contain. Carries intent only, never coordinates. */
export interface RoomSpec {
  id: string;
  type: string;
  label: string;
  zone: Zone;
  minAreaSqFt?: number;
  targetAreaSqFt?: number;
  sizePreference?: SizePreference;
  /** Exact width (x, along the frontage) the user asked for, in feet. Never auto-resized. */
  targetWidthFt?: number;
  /** Exact depth (y, front to back) the user asked for, in feet. Never auto-resized. */
  targetDepthFt?: number;
  /**
   * The user asked for this room to be stretched "to the edge" along this axis. The plot-fill
   * pass then gives it all the free space on that axis, without the automatic area and
   * aspect-ratio caps (those exist to stop the engine over-stretching rooms on its own).
   */
  fillToEdge?: FillToEdge;
  /** ID of the room this one is attached to (e.g. a bathroom attached to master_bedroom_1). */
  attachedTo?: string;
  /**
   * The room may be reshaped (same area, narrower and deeper) to fit the row it sits in. Set on
   * rooms that were swapped into a slot of a different size, and kept so later versions pack the
   * row the same way.
   */
  flexible?: boolean;
}

/** A RoomSpec with the dimensions the sizing step wants it to have. */
export interface SizedRoom extends RoomSpec {
  width: number;
  height: number;
  /** The layout may shrink the room to squeeze it in, but never below these (its safe minimum). */
  minWidth: number;
  minHeight: number;
  /** Shortest side this kind of room can usefully have, whatever its shape. */
  minDimension: number;
  /** Largest area the plot-fill pass may stretch this room to. Absent for main rooms (no cap). */
  maxFillArea?: number;
}

export interface PlacedRoom {
  id: string;
  type: string;
  label: string;
  zone: Zone;
  x: number;
  y: number;
  width: number;
  height: number;
  area: number;
}

/**
 * Everything the engine needs to (re)build a plan. Stored with every version so the next
 * improvement starts from exactly what the user last saw. `rooms` is in packing order.
 */
export interface PlanState {
  rooms: RoomSpec[];
  constraints: PersistentConstraint[];
  floors: number;
  facingDirection?: FacingDirection;
  generalPreferences: string[];
  /** Doors the user added or removed by instruction. Absent until they change one. */
  doorChanges?: DoorChanges;
}

export interface ConstraintReport {
  index: number;
  constraint: PersistentConstraint;
  description: string;
  /** Why it could not be met; only on unsatisfied constraints. */
  reason?: string;
}

export interface ValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  utilizationPercent: number;
  satisfiedConstraints: ConstraintReport[];
  unsatisfiedConstraints: ConstraintReport[];
}

/** The plot as returned to clients: feet for drawing, plus what the user originally entered. */
export interface PlanPlot extends PlotFt {
  unit: "ft";
  input: Plot;
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;
