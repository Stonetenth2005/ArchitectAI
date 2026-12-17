import type { CompassDirection, PersistentConstraint } from "../schemas/improvement.schema.js";
import type { FacingDirection, PlacedRoom } from "./types.js";

/** Two edges closer than this (ft) count as touching / aligned. */
const TOUCH_TOLERANCE = 0.05;
/** Two rooms are "adjacent" only if they share at least this much wall (ft), not just a corner. */
const MIN_SHARED_WALL = 1;
/** "Left of" etc. need the two rooms to line up by more than this (ft) across the direction of travel. */
const MIN_RELATIVE_OVERLAP = 0.5;
/**
 * "Left of" etc. also need the rooms to be close: at most this gap (ft) between the facing walls.
 * Rooms in the same row share a wall (gap 0). Rooms in neighbouring rows can be separated by the
 * leftover depth of a row, so a gap up to roughly a passage width still counts.
 */
const MAX_RELATIVE_GAP = 3;
/** How far (as a fraction of half the house) a room's centre must sit toward a compass direction. */
const COMPASS_THRESHOLD = 0.2;

/** Assumed when the user never said which way the house faces. */
export const DEFAULT_FACING: FacingDirection = "north";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ConstraintContext {
  /** Bounding box of the built rooms. "Front of the house", "north-east of the house" refer to this. */
  footprint: Rect;
  facing: FacingDirection;
}

export interface ConstraintEvaluation {
  satisfied: boolean;
  /** 0 when satisfied; grows with how badly the constraint is missed. Used by the solver. */
  violation: number;
  /** Small tie-breaker between layouts that both satisfy the constraint (closer is better). */
  softCost: number;
  reason?: string;
}

export function footprintOf(rooms: readonly PlacedRoom[]): Rect {
  if (rooms.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  const left = Math.min(...rooms.map((r) => r.x));
  const top = Math.min(...rooms.map((r) => r.y));
  const right = Math.max(...rooms.map((r) => r.x + r.width));
  const bottom = Math.max(...rooms.map((r) => r.y + r.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

const pretty = (id: string): string => id.replace(/_/g, " ");

export function describeConstraint(c: PersistentConstraint): string {
  switch (c.type) {
    case "relative":
      return `${pretty(c.subject)} ${c.relation.replace("_", " ")} ${pretty(c.target)}`;
    case "adjacent":
      return `${pretty(c.subject)} next to ${pretty(c.target)}`;
    case "compass":
      return `${pretty(c.subject)} in the ${c.direction.replace("_", "-")} of the house`;
    case "edge":
      return `${pretty(c.subject)} at the ${c.edge} of the house`;
  }
}

/** Room IDs a constraint refers to. */
export function roomsInConstraint(c: PersistentConstraint): string[] {
  return c.type === "relative" || c.type === "adjacent" ? [c.subject, c.target] : [c.subject];
}

// Unit vectors as (east, north).
const DIAGONAL = Math.SQRT1_2;
const COMPASS_VECTORS: Record<CompassDirection, readonly [number, number]> = {
  north: [0, 1],
  south: [0, -1],
  east: [1, 0],
  west: [-1, 0],
  north_east: [DIAGONAL, DIAGONAL],
  north_west: [-DIAGONAL, DIAGONAL],
  south_east: [DIAGONAL, -DIAGONAL],
  south_west: [-DIAGONAL, -DIAGONAL],
};

const FACING_TO_COMPASS: Record<FacingDirection, CompassDirection> = {
  north: "north",
  south: "south",
  east: "east",
  west: "west",
  northeast: "north_east",
  northwest: "north_west",
  southeast: "south_east",
  southwest: "south_west",
};

/**
 * Converts a compass direction to plan axes, given which way the front of the house faces.
 * The plan's +y axis points to the back (away from where the house faces) and +x is a quarter
 * turn clockwise from that, which keeps the plan a true top view rather than a mirror image.
 * Returns [x, y] scaled so the larger component is 1.
 */
function compassToPlan(direction: CompassDirection, facing: FacingDirection): [number, number] {
  const [frontE, frontN] = COMPASS_VECTORS[FACING_TO_COMPASS[facing]];
  const back: [number, number] = [-frontE, -frontN];
  const xAxis: [number, number] = [back[1], -back[0]];
  const [dirE, dirN] = COMPASS_VECTORS[direction];
  const px = dirE * xAxis[0] + dirN * xAxis[1];
  const py = dirE * back[0] + dirN * back[1];
  const largest = Math.max(Math.abs(px), Math.abs(py)) || 1;
  return [px / largest, py / largest];
}

const overlap = (aStart: number, aEnd: number, bStart: number, bEnd: number): number =>
  Math.min(aEnd, bEnd) - Math.max(aStart, bStart);

/** Gap between two ranges; 0 if they touch or overlap. */
const gap = (aStart: number, aEnd: number, bStart: number, bEnd: number): number =>
  Math.max(0, aStart - bEnd, bStart - aEnd);

/** Judges one constraint against a finished layout. Pure; shared by the solver and the validator. */
export function evaluateConstraint(
  c: PersistentConstraint,
  rooms: ReadonlyMap<string, PlacedRoom>,
  ctx: ConstraintContext,
): ConstraintEvaluation {
  const a = rooms.get(c.subject);
  if (!a) return { satisfied: false, violation: 1, softCost: 0, reason: `Room "${c.subject}" is not in the plan.` };

  const { footprint } = ctx;
  const spanX = footprint.width || 1;
  const spanY = footprint.height || 1;

  if (c.type === "relative" || c.type === "adjacent") {
    const b = rooms.get(c.target);
    if (!b) return { satisfied: false, violation: 1, softCost: 0, reason: `Room "${c.target}" is not in the plan.` };

    const gapX = gap(a.x, a.x + a.width, b.x, b.x + b.width);
    const gapY = gap(a.y, a.y + a.height, b.y, b.y + b.height);

    if (c.type === "adjacent") {
      const sharedAlongY = overlap(a.y, a.y + a.height, b.y, b.y + b.height);
      const sharedAlongX = overlap(a.x, a.x + a.width, b.x, b.x + b.width);
      const touching =
        (gapX <= TOUCH_TOLERANCE && sharedAlongY >= MIN_SHARED_WALL) ||
        (gapY <= TOUCH_TOLERANCE && sharedAlongX >= MIN_SHARED_WALL);
      if (touching) return { satisfied: true, violation: 0, softCost: 0 };
      return {
        satisfied: false,
        violation: (gapX + gapY) / (spanX + spanY) + 0.01,
        softCost: 0,
        reason: "The two rooms do not share a wall in the best layout found.",
      };
    }

    // Relative position: the subject must be on the correct side of the target, line up with it
    // (overlap across the direction of travel), and sit close to it. A room that is merely
    // "somewhere further left" in another row does not count.
    const horizontal = c.relation === "left_of" || c.relation === "right_of";
    const span = horizontal ? spanX : spanY;
    const crossSpan = horizontal ? spanY : spanX;

    // How far the subject intrudes past the target's near wall (<= 0 means it is on the correct side).
    let intrusion: number;
    switch (c.relation) {
      case "left_of":
        intrusion = a.x + a.width - b.x;
        break;
      case "right_of":
        intrusion = b.x + b.width - a.x;
        break;
      case "above": // further back than the target
        intrusion = b.y + b.height - a.y;
        break;
      case "below": // nearer the front than the target
        intrusion = a.y + a.height - b.y;
        break;
    }
    const wrongSide = Math.max(0, intrusion - TOUCH_TOLERANCE);
    const separation = Math.max(0, -intrusion); // gap between the facing walls when on the correct side
    const tooFar = Math.max(0, separation - MAX_RELATIVE_GAP);
    const lineUp = horizontal
      ? overlap(a.y, a.y + a.height, b.y, b.y + b.height)
      : overlap(a.x, a.x + a.width, b.x, b.x + b.width);
    // Negative lineUp is the distance by which the rooms miss each other entirely.
    const missingOverlap = Math.max(0, MIN_RELATIVE_OVERLAP + TOUCH_TOLERANCE - lineUp);

    // Prefer a shared wall even among layouts that already satisfy the rule.
    const softCost = (separation / span) * 10;

    if (wrongSide === 0 && tooFar === 0 && lineUp > MIN_RELATIVE_OVERLAP) {
      return { satisfied: true, violation: 0, softCost };
    }

    // Continuous, so the solver can always tell which of two imperfect layouts is closer.
    const violation = wrongSide / span + tooFar / span + missingOverlap / crossSpan;
    const side = c.relation.replace("_", " ");
    const reason =
      wrongSide > 0
        ? `${pretty(c.subject)} could not be placed ${side} ${pretty(c.target)} on this plot.`
        : missingOverlap > 0
          ? `${pretty(c.subject)} is ${side} ${pretty(c.target)} but in a different ${horizontal ? "row" : "column"}; they could not be lined up next to each other.`
          : `${pretty(c.subject)} is ${side} ${pretty(c.target)} but ${Math.round(separation * 10) / 10} ft away; they could not be brought closer.`;
    return { satisfied: false, violation, softCost, reason };
  }

  if (c.type === "edge") {
    let miss: number;
    switch (c.edge) {
      case "front":
        miss = (a.y - footprint.y) / spanY;
        break;
      case "back":
        miss = (footprint.y + footprint.height - (a.y + a.height)) / spanY;
        break;
      case "left":
        miss = (a.x - footprint.x) / spanX;
        break;
      case "right":
        miss = (footprint.x + footprint.width - (a.x + a.width)) / spanX;
        break;
    }
    const tolerance = TOUCH_TOLERANCE / (c.edge === "front" || c.edge === "back" ? spanY : spanX);
    if (miss <= tolerance) return { satisfied: true, violation: 0, softCost: 0 };
    return {
      satisfied: false,
      violation: miss,
      softCost: 0,
      reason: `${pretty(c.subject)} could not be placed on the ${c.edge} edge of the house.`,
    };
  }

  // compass
  const [wantX, wantY] = compassToPlan(c.direction, ctx.facing);
  const offsetX = (a.x + a.width / 2 - (footprint.x + spanX / 2)) / (spanX / 2);
  const offsetY = (a.y + a.height / 2 - (footprint.y + spanY / 2)) / (spanY / 2);

  let miss = 0;
  let softCost = 0;
  for (const [want, offset] of [
    [wantX, offsetX],
    [wantY, offsetY],
  ] as const) {
    if (Math.abs(want) < 0.5) continue;
    const toward = offset * Math.sign(want);
    miss += Math.max(0, COMPASS_THRESHOLD - toward);
    softCost += 1 - toward;
  }
  if (miss === 0) return { satisfied: true, violation: 0, softCost };
  return {
    satisfied: false,
    violation: miss / 2,
    softCost,
    reason: `${pretty(c.subject)} could not be placed in the ${c.direction.replace("_", "-")} part of the house.`,
  };
}
