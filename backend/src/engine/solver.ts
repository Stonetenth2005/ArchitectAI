import type { PersistentConstraint } from "../schemas/improvement.schema.js";
import { evaluateConstraint, footprintOf, type ConstraintContext } from "./constraints.js";
import { FIT_TOLERANCE, packLayout } from "./layout.js";
import type { FacingDirection, PlacedRoom, PlotFt, SizedRoom, Zone } from "./types.js";

// Penalty weights. Each tier outweighs everything below it.
const HARD_PENALTY = 1_000_000; // overlap or out of bounds: never acceptable
const UNSATISFIED_PENALTY = 1_000; // per constraint not met
const SHRINK_PENALTY = 2_000; // x the fraction rooms had to shrink (max 0.4 -> 800)
const ZONE_PENALTY = 5; // per private/service room sitting in front of a more public one
const DISPLACEMENT_PENALTY = 0.01; // per room moved from the starting order (keeps layouts stable)

const MAX_ITERATIONS = 40;
const ZONE_RANK: Record<Zone, number> = { public: 0, service: 1, private: 2 };

export interface SolveResult {
  rooms: PlacedRoom[];
  /** Room IDs in the packing order that produced `rooms`. */
  order: string[];
  penalty: number;
  /** Linear scale the layout step applied to make rooms fit (1 = none). */
  scale: number;
  fits: boolean;
  /** Parallel to the constraints passed in. */
  satisfied: boolean[];
}

interface Candidate {
  order: SizedRoom[];
  rooms: PlacedRoom[];
  penalty: number;
  scale: number;
  fits: boolean;
  satisfied: boolean[];
}

function scoreCandidate(
  plot: PlotFt,
  order: SizedRoom[],
  baseIndex: ReadonlyMap<string, number>,
  constraints: readonly PersistentConstraint[],
  facing: FacingDirection,
): Candidate {
  const packed = packLayout(plot, order);
  const rooms = packed.rooms;
  let penalty = 0;

  // Hard rules: inside the plot, no overlaps.
  for (const room of rooms) {
    const overflow =
      Math.max(0, -room.x) +
      Math.max(0, -room.y) +
      Math.max(0, room.x + room.width - plot.width - FIT_TOLERANCE) +
      Math.max(0, room.y + room.height - plot.height - FIT_TOLERANCE);
    if (overflow > 0) penalty += HARD_PENALTY + overflow * 10_000;
  }
  for (let i = 0; i < rooms.length; i++) {
    for (let j = i + 1; j < rooms.length; j++) {
      const a = rooms[i]!;
      const b = rooms[j]!;
      const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      if (overlapX > FIT_TOLERANCE && overlapY > FIT_TOLERANCE) penalty += HARD_PENALTY;
    }
  }

  penalty += (1 - packed.scale) * SHRINK_PENALTY;

  // Soft rules: the user's constraints.
  const byId = new Map(rooms.map((room) => [room.id, room]));
  const ctx: ConstraintContext = { footprint: footprintOf(rooms), facing };
  const satisfied = constraints.map((constraint) => {
    const result = evaluateConstraint(constraint, byId, ctx);
    penalty += result.satisfied
      ? result.softCost
      : UNSATISFIED_PENALTY + Math.min(result.violation, 2) * 200 + result.softCost;
    return result.satisfied;
  });

  // Public rooms toward the front, private toward the back.
  for (let i = 0; i < rooms.length; i++) {
    for (let j = 0; j < rooms.length; j++) {
      const front = rooms[i]!;
      const behind = rooms[j]!;
      if (ZONE_RANK[front.zone] > ZONE_RANK[behind.zone] && front.y + FIT_TOLERANCE < behind.y) {
        penalty += ZONE_PENALTY;
      }
    }
  }

  // Prefer staying close to the order we started from.
  order.forEach((room, index) => {
    if (baseIndex.get(room.id) !== index) penalty += DISPLACEMENT_PENALTY;
  });

  return { order, rooms, penalty, scale: packed.scale, fits: packed.fits, satisfied };
}

/**
 * Pair grouping: for every relative rule, put the subject directly beside its target in the
 * packing sequence ([subject, target] for left_of / below, [target, subject] for right_of / above).
 * Rooms that start in opposite corners of the plan would otherwise need several lucky single
 * moves to meet; side by side in the sequence, the row packer places them together at once.
 */
function groupRelativePairs(rooms: readonly SizedRoom[], constraints: readonly PersistentConstraint[]): SizedRoom[] {
  const order = [...rooms];
  for (const constraint of constraints) {
    if (constraint.type !== "relative") continue;
    const subjectIndex = order.findIndex((room) => room.id === constraint.subject);
    if (subjectIndex === -1 || !order.some((room) => room.id === constraint.target)) continue;

    const [subject] = order.splice(subjectIndex, 1);
    const targetIndex = order.findIndex((room) => room.id === constraint.target);
    const subjectFirst = constraint.relation === "left_of" || constraint.relation === "below";
    order.splice(subjectFirst ? targetIndex : targetIndex + 1, 0, subject!);
  }
  return order;
}

/** Deterministic hill climb from one starting order; see solveLayout. */
function climb(
  plot: PlotFt,
  start: SizedRoom[],
  baseIndex: ReadonlyMap<string, number>,
  constraints: readonly PersistentConstraint[],
  facing: FacingDirection,
): Candidate {
  let best = scoreCandidate(plot, start, baseIndex, constraints, facing);

  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    let improved: Candidate | null = null;
    const current = best.order;
    const n = current.length;

    const consider = (order: SizedRoom[]) => {
      const candidate = scoreCandidate(plot, order, baseIndex, constraints, facing);
      if (candidate.penalty < (improved ?? best).penalty - 1e-9) improved = candidate;
    };

    // Move one room to another position.
    for (let from = 0; from < n; from++) {
      for (let to = 0; to < n; to++) {
        if (from === to) continue;
        const order = [...current];
        const [moved] = order.splice(from, 1);
        order.splice(to, 0, moved!);
        consider(order);
      }
    }
    // Swap two rooms.
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const order = [...current];
        [order[i], order[j]] = [order[j]!, order[i]!];
        consider(order);
      }
    }

    if (!improved) break;
    best = improved;
  }

  return best;
}

/**
 * Finds the room order whose shelf-packed layout has the lowest penalty.
 *
 * Two deterministic hill climbs, one from the order given and one from the pair-grouped order.
 * Each climb tries moving every room to every other position and swapping every pair, re-packs
 * each candidate with layout.ts, takes the single best improvement, and repeats until nothing
 * improves. The better of the two results wins (the given order on a tie). Every candidate is a
 * shelf-packed layout, so the result never has overlapping rooms, whether or not every rule
 * could be met. Same input always gives the same output.
 */
export function solveLayout(
  plot: PlotFt,
  rooms: readonly SizedRoom[],
  constraints: readonly PersistentConstraint[],
  facing: FacingDirection,
): SolveResult {
  const baseIndex = new Map(rooms.map((room, index) => [room.id, index]));

  let best = climb(plot, [...rooms], baseIndex, constraints, facing);
  if (constraints.some((c) => c.type === "relative")) {
    const grouped = climb(plot, groupRelativePairs(rooms, constraints), baseIndex, constraints, facing);
    if (grouped.penalty < best.penalty - 1e-9) best = grouped;
  }

  return {
    rooms: best.rooms,
    order: best.order.map((room) => room.id),
    penalty: best.penalty,
    scale: best.scale,
    fits: best.fits,
    satisfied: best.satisfied,
  };
}
