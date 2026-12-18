import type { PersistentConstraint } from "../schemas/improvement.schema.js";
import { describeConstraint, evaluateConstraint, footprintOf, roomsInConstraint } from "./constraints.js";
import { packLayout } from "./layout.js";
import { flexibleRoomIds, movingRoomIds, orderFromPrevious, previousRows } from "./solver.js";
import type { FacingDirection, PlacedRoom, PlanState, PlotFt, SizedRoom } from "./types.js";

export interface SwapResult {
  /** The previous layout with the swapped rooms' slots exchanged; the solver's new starting point. */
  seed: PlacedRoom[];
  /** State with rules that the swap makes impossible removed or reversed. */
  state: PlanState;
  /** Each room that changed slot -> the room it exchanged places with. */
  partners: Map<string, string>;
  notes: string[];
}

const OPPOSITE_RELATION = { left_of: "right_of", right_of: "left_of", above: "below", below: "above" } as const;

/**
 * Carries out "swap A and B" directly on the drawing the user is looking at.
 *
 * Each room takes over the other's slot: its row and its position in that row. This is done on a
 * copy of the previous layout before the solver runs, so the solver starts from the swapped
 * picture and treats the two new positions as where those rooms belong (no cost for having
 * exchanged places), while every other room is still held where it was.
 *
 * Rules involving either room that the exchange itself breaks are then dealt with, so they cannot
 * make the solver undo the swap: a left/right or above/below rule between the two rooms is
 * reversed; any other broken rule is dropped. Rules the swap leaves intact are kept.
 */
export function applySwaps(input: {
  plot: PlotFt;
  state: PlanState;
  sizedRooms: readonly SizedRoom[];
  previousRooms: readonly PlacedRoom[];
  swaps: readonly (readonly [string, string])[];
  facing: FacingDirection;
  maximizePlotArea?: boolean;
}): SwapResult {
  const { plot, sizedRooms, facing } = input;
  const notes: string[] = [];
  const partners = new Map<string, string>();

  // 1. Exchange slots in a copy of the previous layout.
  const seed = input.previousRooms.map((room) => ({ ...room }));
  for (const [idA, idB] of input.swaps) {
    const a = seed.find((room) => room.id === idA);
    const b = seed.find((room) => room.id === idB);
    if (!a || !b) continue; // one of them is new in this version: nothing on the drawing to exchange
    // Each takes the other's row (rows are identified by their front edge) and its place in it.
    [a.x, b.x] = [b.x, a.x];
    [a.y, b.y] = [b.y, a.y];
    partners.set(idA, idB).set(idB, idA);
  }
  if (partners.size === 0) return { seed, state: input.state, partners, notes };

  // 2. Lay the swapped picture out exactly as the solver's first attempt would, with no search.
  const constraints = input.state.constraints;
  const direct = packLayout(plot, orderFromPrevious(sizedRooms, seed), {
    flexibleIds: flexibleRoomIds(sizedRooms, constraints),
    previousRow: previousRows(seed, movingRoomIds(constraints)),
    maximizePlotArea: input.maximizePlotArea ?? false,
  }).rooms;
  const byId = new Map(direct.map((room) => [room.id, room]));
  const ctx = { footprint: footprintOf(direct), facing };
  const labelOf = (id: string) => sizedRooms.find((room) => room.id === id)?.label ?? id;

  // 3. Any rule about a swapped room that this layout breaks is in direct conflict with the swap.
  let rooms = input.state.rooms;
  const kept: PersistentConstraint[] = [];
  for (const constraint of constraints) {
    const involved = roomsInConstraint(constraint).filter((id) => partners.has(id));
    if (involved.length === 0 || evaluateConstraint(constraint, byId, ctx).satisfied) {
      kept.push(constraint);
      continue;
    }

    // "A left of B" where A and B are the two swapped rooms simply becomes "A right of B".
    if (constraint.type === "relative" && involved.length === 2) {
      const reversed: PersistentConstraint = { ...constraint, relation: OPPOSITE_RELATION[constraint.relation] };
      if (evaluateConstraint(reversed, byId, ctx).satisfied) {
        kept.push(reversed);
        notes.push(`The rule "${describeConstraint(constraint)}" was reversed to match the swap.`);
        continue;
      }
    }

    const subject = rooms.find((room) => room.id === constraint.subject);
    if (constraint.type === "adjacent" && subject?.attachedTo === constraint.target) {
      rooms = rooms.map((room) => {
        if (room.id !== subject.id) return room;
        const { attachedTo: _detached, ...rest } = room;
        return rest;
      });
      notes.push(
        `${labelOf(constraint.subject)} is no longer attached to ${labelOf(constraint.target)}, because of the swap.`,
      );
    } else {
      notes.push(`The rule "${describeConstraint(constraint)}" was removed because it conflicts with the swap.`);
    }
  }

  return { seed, state: { ...input.state, rooms, constraints: kept }, partners, notes };
}
