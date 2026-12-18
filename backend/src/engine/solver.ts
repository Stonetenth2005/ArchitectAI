import type { PersistentConstraint } from "../schemas/improvement.schema.js";
import { evaluateConstraint, footprintOf, type ConstraintContext } from "./constraints.js";
import { FIT_TOLERANCE, packLayout, type PackOptions } from "./layout.js";
import type { FacingDirection, PlacedRoom, PlotFt, SizedRoom, Zone } from "./types.js";

// Penalty weights. Each tier outweighs everything below it.
const HARD_PENALTY = 1_000_000; // overlap or out of bounds: never acceptable
const UNSATISFIED_PENALTY = 1_000; // per constraint not met
const SHRINK_PENALTY = 2_000; // x the fraction rooms had to shrink (max 0.4 -> 800)
const IMPROVE_SHRINK_PENALTY = 500; // the same, when an existing plan is being changed
const ZONE_PENALTY = 5; // per private/service room sitting in front of a more public one
const DISPLACEMENT_PENALTY = 0.01; // per room moved from the starting order (keeps layouts stable)

// Movement from the previous version (only when improving an existing plan).
// The cost is the weighted average distance rooms moved, as a fraction of the plot diagonal,
// times MOVEMENT_PENALTY. Being an average it can never exceed MOVEMENT_PENALTY, which is below
// UNSATISFIED_PENALTY: a rule is always worth satisfying, and among layouts that satisfy the
// same rules the one that disturbs the plan least wins.
const MOVEMENT_PENALTY = 600;
// Per swapped room that ends up outside the slot it was swapped into (no overlap with it). Above
// everything except the hard rules, so the search may shrink or rearrange but never undo a swap.
const SWAP_UNDONE_PENALTY = 5_000;
const ANCHOR_WEIGHT = 4; // a room something else is being placed relative to: should stay put
const BYSTANDER_WEIGHT = 2; // a room no rule mentions
const SUBJECT_WEIGHT = 1; // the room the user asked to move: cheapest to move

const MAX_ITERATIONS = 40;
const ZONE_RANK: Record<Zone, number> = { public: 0, service: 1, private: 2 };

/** Rooms that may be reshaped to fit: those a rule places beside another room, and swapped rooms. */
export function flexibleRoomIds(rooms: readonly SizedRoom[], constraints: readonly PersistentConstraint[]): Set<string> {
  const flexible = new Set([
    ...constraints.filter((c) => c.type === "relative").map((c) => c.subject),
    ...rooms.filter((room) => room.flexible).map((room) => room.id),
  ]);
  // A room with a side the user set exactly is never reshaped.
  for (const room of rooms) {
    if (room.targetWidthFt !== undefined || room.targetDepthFt !== undefined) flexible.delete(room.id);
  }
  return flexible;
}

/** Rooms a relative rule is positioning; they are free to change row. */
export function movingRoomIds(constraints: readonly PersistentConstraint[]): Set<string> {
  return new Set(constraints.filter((c) => c.type === "relative").map((c) => c.subject));
}

export interface SolveOptions {
  /** The layout the user is currently looking at; makes the solve minimum-perturbation. */
  previousRooms?: readonly PlacedRoom[];
  /**
   * Swapped room -> the room it exchanged places with. For these rooms the entry in
   * `previousRooms` is the slot they were just swapped into: they are held there as firmly as an
   * anchor, and a layout that takes one out of that slot is heavily penalised.
   */
  swapPartners?: ReadonlyMap<string, string>;
  /** Stretch every candidate layout to fill the plot, so rules are judged on the final drawing. */
  maximizePlotArea?: boolean;
}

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

/** Where each room was in the previous version, and how strongly it should stay there. */
interface MovementModel {
  previous: ReadonlyMap<string, { cx: number; cy: number }>;
  weights: ReadonlyMap<string, number>;
  totalWeight: number;
  diagonal: number;
  /** Swapped room -> the slot it was swapped into (the other room's old place, at its own size). */
  swapSlots: ReadonlyMap<string, PlacedRoom>;
}

function buildMovementModel(
  plot: PlotFt,
  rooms: readonly SizedRoom[],
  constraints: readonly PersistentConstraint[],
  previousRooms: readonly PlacedRoom[],
  swapPartners: ReadonlyMap<string, string>,
): MovementModel | null {
  const previous = new Map(
    previousRooms.map((room) => [room.id, { cx: room.x + room.width / 2, cy: room.y + room.height / 2 }]),
  );

  const anchors = new Set<string>();
  const subjects = new Set<string>();
  for (const constraint of constraints) {
    subjects.add(constraint.subject);
    if (constraint.type === "relative" || constraint.type === "adjacent") anchors.add(constraint.target);
  }

  const weights = new Map<string, number>();
  let totalWeight = 0;
  for (const room of rooms) {
    if (!previous.has(room.id)) continue; // a newly added room has nowhere to stay
    // A room that is both a target and a subject is treated as an anchor. So is a pinned room:
    // its "previous" position is the slot it was just swapped into, and it should stay there.
    const weight =
      anchors.has(room.id) || swapPartners.has(room.id)
        ? ANCHOR_WEIGHT
        : subjects.has(room.id)
          ? SUBJECT_WEIGHT
          : BYSTANDER_WEIGHT;
    weights.set(room.id, weight);
    totalWeight += weight;
  }
  if (totalWeight === 0) return null;

  return { previous, weights, totalWeight, diagonal: Math.hypot(plot.width, plot.height) || 1,
    swapSlots: new Map(previousRooms.filter((room) => swapPartners.has(room.id)).map((room) => [room.id, room])),
  };
}

/**
 * Starting order for improving an existing plan: the rooms as they were laid out last time
 * (front row first, left to right), so re-packing reproduces the previous picture. Rooms that
 * are new keep their place in the incoming order, right after the room they followed.
 */
export function orderFromPrevious<T extends { id: string }>(rooms: readonly T[], previousRooms: readonly PlacedRoom[]): T[] {
  const position = new Map(previousRooms.map((room) => [room.id, room]));
  const existing = rooms
    .filter((room) => position.has(room.id))
    .sort((a, b) => {
      const pa = position.get(a.id)!;
      const pb = position.get(b.id)!;
      return pa.y - pb.y || pa.x - pb.x;
    });

  const order = [...existing];
  rooms.forEach((room, index) => {
    if (position.has(room.id)) return;
    const predecessor = rooms[index - 1];
    const at = predecessor ? order.findIndex((r) => r.id === predecessor.id) + 1 : 0;
    order.splice(at, 0, room);
  });
  return order;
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
  movement: MovementModel | null,
  packOptions: PackOptions,
): Candidate {
  const packed = packLayout(plot, order, packOptions);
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

  // When changing an existing plan, shrinking every room a little is a smaller change to what the
  // user sees than rearranging the rows, so it is priced lower there.
  penalty += (1 - packed.scale) * (movement ? IMPROVE_SHRINK_PENALTY : SHRINK_PENALTY);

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

  // Prefer leaving rooms where the user last saw them.
  if (movement) {
    let moved = 0;
    for (const room of rooms) {
      const before = movement.previous.get(room.id);
      const weight = movement.weights.get(room.id);
      if (!before || !weight) continue;
      moved += weight * Math.hypot(room.x + room.width / 2 - before.cx, room.y + room.height / 2 - before.cy);
    }
    penalty += (moved / movement.diagonal / movement.totalWeight) * MOVEMENT_PENALTY;

    // A swapped room must stay in its new slot: at least partly where the other room used to be.
    for (const [id, slot] of movement.swapSlots) {
      const room = byId.get(id);
      if (!room) continue;
      const overlapX = Math.min(room.x + room.width, slot.x + slot.width) - Math.max(room.x, slot.x);
      const overlapY = Math.min(room.y + room.height, slot.y + slot.height) - Math.max(room.y, slot.y);
      if (overlapX <= FIT_TOLERANCE || overlapY <= FIT_TOLERANCE) penalty += SWAP_UNDONE_PENALTY;
    }
  }

  // Prefer staying close to the order we started from.
  order.forEach((room, index) => {
    if (baseIndex.get(room.id) !== index) penalty += DISPLACEMENT_PENALTY;
  });

  return { order, rooms, penalty, scale: packed.scale, fits: packed.fits, satisfied };
}

/**
 * Pair grouping: for every relative rule, move the SUBJECT directly beside its target in the
 * packing sequence. The target is the anchor: it is never taken out of the sequence, so it keeps
 * its place and only the subject travels.
 *
 * The packer fills rows left to right and stacks rows front to back, so "beside" means:
 * - left_of:  subject immediately before the target (same row, to its left)
 * - right_of: subject immediately after the target (same row, to its right)
 * - below (nearer the front): before the target
 * - above (further back): after the target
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

/** Row index (0 = front) of every previously placed room, leaving out the rooms being moved. */
export function previousRows(previousRooms: readonly PlacedRoom[], movingIds: ReadonlySet<string>): Map<string, number> {
  const rowStarts = [...new Set(previousRooms.map((room) => room.y))].sort((a, b) => a - b);
  const rows = new Map<string, number>();
  for (const room of previousRooms) {
    if (!movingIds.has(room.id)) rows.set(room.id, rowStarts.indexOf(room.y));
  }
  return rows;
}

/** Deterministic hill climb from one starting order; see solveLayout. */
function climb(
  plot: PlotFt,
  start: SizedRoom[],
  baseIndex: ReadonlyMap<string, number>,
  constraints: readonly PersistentConstraint[],
  facing: FacingDirection,
  movement: MovementModel | null,
  packOptions: PackOptions,
): Candidate {
  let best = scoreCandidate(plot, start, baseIndex, constraints, facing, movement, packOptions);

  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    let improved: Candidate | null = null;
    const current = best.order;
    const n = current.length;

    const consider = (order: SizedRoom[]) => {
      const candidate = scoreCandidate(plot, order, baseIndex, constraints, facing, movement, packOptions);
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
 * Deterministic hill climbs from the starting order and from the pair-grouped order.
 * Each climb tries moving every room to every other position and swapping every pair, re-packs
 * each candidate with layout.ts, takes the single best improvement, and repeats until nothing
 * improves. The best result wins (the earliest tried on a tie). Every candidate is
 * a shelf-packed layout, so the result never has overlapping rooms, whether or not every rule
 * could be met. Same input always gives the same output.
 *
 * With `previousRooms` (improving an existing plan) the search is minimum-perturbation: it starts
 * from the previous arrangement, tries to keep every room in the row it was in, and makes every
 * candidate pay for how far rooms moved, most of all the rooms others are being positioned against.
 */
export function solveLayout(
  plot: PlotFt,
  rooms: readonly SizedRoom[],
  constraints: readonly PersistentConstraint[],
  facing: FacingDirection,
  options: SolveOptions = {},
): SolveResult {
  const { previousRooms } = options;
  const swapPartners = options.swapPartners ?? new Map<string, string>();
  const hasPrevious = previousRooms !== undefined && previousRooms.length > 0;
  const start = hasPrevious ? orderFromPrevious(rooms, previousRooms) : [...rooms];
  const movement = hasPrevious ? buildMovementModel(plot, rooms, constraints, previousRooms, swapPartners) : null;
  const baseIndex = new Map(start.map((room, index) => [room.id, index]));
  // A room the user asked to put beside another, or swapped, may be reshaped to fit (see layout.ts).
  const flexibleIds = flexibleRoomIds(rooms, constraints);
  const movingIds = movingRoomIds(constraints);

  // Ways of packing to try. Always the plain one; when improving, also one that keeps every room
  // (except the ones being moved) in the row it was in, which is what stops a single move from
  // reflowing the whole plan. The plain one remains as the fallback for when rows must change.
  const maximizePlotArea = options.maximizePlotArea ?? false;
  const packings: PackOptions[] = [{ flexibleIds, maximizePlotArea }];
  if (hasPrevious) {
    packings.unshift({ flexibleIds, maximizePlotArea, previousRow: previousRows(previousRooms, movingIds) });
  }

  const starts = [start];
  if (movingIds.size > 0) starts.push(groupRelativePairs(start, constraints));

  let best: Candidate | null = null;
  for (const packOptions of packings) {
    for (const from of starts) {
      const result = climb(plot, from, baseIndex, constraints, facing, movement, packOptions);
      if (!best || result.penalty < best.penalty - 1e-9) best = result;
    }
  }
  best = best!;

  return {
    rooms: best.rooms,
    order: best.order.map((room) => room.id),
    penalty: best.penalty,
    scale: best.scale,
    fits: best.fits,
    satisfied: best.satisfied,
  };
}
