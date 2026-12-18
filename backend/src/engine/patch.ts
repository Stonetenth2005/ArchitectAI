import type { PersistentConstraint, PlanImprovementPatch, SpatialConstraint } from "../schemas/improvement.schema.js";
import { describeConstraint, roomsInConstraint } from "./constraints.js";
import { createRoomSpecs, minDimensionFor, normalizeRoomType } from "./sizing.js";
import { round2, type PlacedRoom, type PlanState, type RoomSpec } from "./types.js";

const MAX_ADDED_PER_ENTRY = 10;
const MAX_ROOMS_TOTAL = 60;

/**
 * Resolves what the LLM called a room to an actual room ID.
 * Accepts the exact ID ("bedroom_1"), a spoken form ("Bedroom 1"), or a bare type when exactly
 * one room of that type exists ("pooja room").
 */
export function resolveRoomRef(ref: string, rooms: readonly RoomSpec[]): string | undefined {
  const exact = rooms.find((room) => room.id === ref);
  if (exact) return exact.id;

  const slug = ref
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const bySlug = rooms.find((room) => room.id === slug);
  if (bySlug) return bySlug.id;

  const numbered = slug.match(/^(.*)_(\d+)$/);
  if (numbered) {
    const id = `${normalizeRoomType(numbered[1]!)}_${numbered[2]}`;
    if (rooms.some((room) => room.id === id)) return id;
  }

  const ofType = rooms.filter((room) => room.type === normalizeRoomType(slug));
  return ofType.length === 1 ? ofType[0]!.id : undefined;
}

const OPPOSITE_EDGE = { front: "back", back: "front", left: "right", right: "left" } as const;

/** True when keeping `existing` alongside `incoming` would give the same room two contradictory rules. */
function conflicts(existing: PersistentConstraint, incoming: PersistentConstraint): boolean {
  if (existing.type !== incoming.type) return false;
  switch (incoming.type) {
    case "relative": {
      const other = existing as typeof incoming;
      return (
        (other.subject === incoming.subject && other.target === incoming.target) ||
        (other.subject === incoming.target && other.target === incoming.subject)
      );
    }
    case "adjacent": {
      const other = existing as typeof incoming;
      return (
        (other.subject === incoming.subject && other.target === incoming.target) ||
        (other.subject === incoming.target && other.target === incoming.subject)
      );
    }
    case "compass":
      return existing.subject === incoming.subject;
    case "edge": {
      const other = existing as typeof incoming;
      return (
        other.subject === incoming.subject &&
        (other.edge === incoming.edge || other.edge === OPPOSITE_EDGE[incoming.edge])
      );
    }
  }
}

/** Shown whenever an instruction tries to change the plot itself. */
export const PLOT_LOCKED_MESSAGE =
  "Plot dimensions are fixed and cannot be extended. Please start a new plan with larger dimensions.";

/** Removes one axis from a room's "stretch to the edge" setting. */
function dropEdge(room: RoomSpec, axis: "width" | "depth"): void {
  if (room.fillToEdge === undefined) return;
  if (room.fillToEdge === "both") room.fillToEdge = axis === "width" ? "depth" : "width";
  else if (room.fillToEdge === axis) delete room.fillToEdge;
}

export interface PatchResult {
  state: PlanState;
  /** Things the user should know: parts of the instruction that could not be applied, and why. */
  notes: string[];
  /** False when the patch changed nothing. */
  changed: boolean;
  /** Pairs of room IDs the user asked to exchange places, in the order given. */
  swaps: [string, string][];
  /** True when the instruction was refused because it asked to change the plot. */
  plotLocked: boolean;
}

/**
 * Applies an LLM-produced patch to the plan state. Pure and deterministic: the LLM only says
 * WHAT to change; this decides exactly how the room list and constraint list change.
 *
 * Order: remove constraints -> remove rooms -> add rooms -> resize -> add constraints / swaps ->
 * door changes.
 *
 * The plot is not part of PlanState and no patch field can carry plot dimensions, so nothing
 * here can alter it. An instruction that asked for a plot change is refused whole: none of its
 * other edits are applied either.
 *
 * `previousRooms` is the drawing being changed. It is needed for relative single-axis resizes
 * ("2 ft wider"), which are measured from the room's current size.
 */
export function applyImprovementPatch(
  current: PlanState,
  patch: PlanImprovementPatch,
  previousRooms: readonly PlacedRoom[] = [],
): PatchResult {
  if (patch.plotChangeRequested) {
    return { state: current, notes: [PLOT_LOCKED_MESSAGE], changed: false, swaps: [], plotLocked: true };
  }

  const notes: string[] = [];
  const swaps: [string, string][] = [];
  let changed = false;
  let rooms: RoomSpec[] = current.rooms.map((room) => ({ ...room }));
  let constraints: PersistentConstraint[] = [...current.constraints];
  let doorAdds = [...(current.doorChanges?.add ?? [])];
  let doorRemovals = [...(current.doorChanges?.remove ?? [])];

  // 1. Remove constraints by their index in the list the LLM was shown.
  const dropIndexes = new Set<number>();
  for (const index of patch.removeConstraintIndexes) {
    if (index < constraints.length) dropIndexes.add(index);
    else notes.push(`Rule #${index} does not exist, so it could not be removed.`);
  }
  if (dropIndexes.size > 0) {
    constraints = constraints.filter((_, index) => !dropIndexes.has(index));
    changed = true;
  }

  // 2. Remove rooms, along with any rule that mentions them.
  const removed = new Set<string>();
  for (const ref of patch.removeRoomIds) {
    const id = resolveRoomRef(ref, rooms);
    if (id) removed.add(id);
    else notes.push(`Could not find a room called "${ref}" to remove.`);
  }
  if (removed.size > 0) {
    rooms = rooms.filter((room) => !removed.has(room.id));
    for (const room of rooms) {
      if (room.attachedTo && removed.has(room.attachedTo)) delete room.attachedTo;
    }
    constraints = constraints.filter((c) => !roomsInConstraint(c).some((id) => removed.has(id)));
    doorAdds = doorAdds.filter((door) => !removed.has(door.roomA) && !removed.has(door.roomB));
    doorRemovals = doorRemovals.filter((door) => !removed.has(door.roomA) && !removed.has(door.roomB));
    changed = true;
  }

  // 3. Add rooms, next to the last room of the same zone so they land in a sensible part of the house.
  for (const entry of patch.addRooms) {
    const count = Math.min(entry.count ?? 1, MAX_ADDED_PER_ENTRY, MAX_ROOMS_TOTAL - rooms.length);
    if (count <= 0) {
      notes.push(`Room limit of ${MAX_ROOMS_TOTAL} reached; "${entry.type}" was not added.`);
      continue;
    }
    const created = createRoomSpecs(entry.type, count, rooms, { minAreaSqFt: entry.minAreaSqFt });
    const zone = created[0]!.zone;
    let insertAt = rooms.length;
    for (let i = rooms.length - 1; i >= 0; i--) {
      if (rooms[i]!.zone === zone) {
        insertAt = i + 1;
        break;
      }
    }
    rooms.splice(insertAt, 0, ...created);
    changed = true;
  }

  // 4. Resize. The newest instruction wins over older size settings on the same room.
  for (const resize of patch.resizeRooms) {
    const id = resolveRoomRef(resize.roomId, rooms);
    const room = rooms.find((r) => r.id === id);
    if (!room) {
      notes.push(`Could not find a room called "${resize.roomId}" to resize.`);
      continue;
    }

    // Whole-room size: an explicit area or a size preference. It replaces any single-side setting.
    if (resize.targetAreaSqFt !== undefined) {
      room.targetAreaSqFt = resize.targetAreaSqFt;
      delete room.sizePreference;
      delete room.targetWidthFt;
      delete room.targetDepthFt;
      delete room.fillToEdge;
      // An earlier "at least X sq ft" must not silently override an explicit smaller size.
      if (room.minAreaSqFt !== undefined && room.minAreaSqFt > resize.targetAreaSqFt) delete room.minAreaSqFt;
      changed = true;
    } else if (resize.sizePreference !== undefined) {
      room.sizePreference = resize.sizePreference;
      delete room.targetAreaSqFt;
      delete room.targetWidthFt;
      delete room.targetDepthFt;
      delete room.fillToEdge;
      if (resize.sizePreference === "compact") delete room.minAreaSqFt;
      changed = true;
    }

    // Single side: width (x) and/or depth (y). The side asked for is set, and the side NOT asked
    // for is locked at the size it is drawn at now, so widening a room can never change its depth
    // (and the reverse), in this version or any later one. Both locks stay until the user resizes
    // this room again.
    const drawn = previousRooms.find((placed) => placed.id === room.id);
    const minSide = minDimensionFor(room.type);
    const setSide = (
      axis: "width" | "depth",
      target: number | undefined,
      delta: number | undefined,
      currentSize: number | undefined,
    ): boolean => {
      let wanted: number;
      if (target !== undefined) {
        wanted = target;
      } else if (delta !== undefined && delta !== 0) {
        if (currentSize === undefined) {
          notes.push(`${room.label} has not been drawn yet, so its ${axis} could not be changed by an amount.`);
          return false;
        }
        wanted = currentSize + delta;
      } else {
        return false;
      }
      if (wanted < minSide) {
        notes.push(`${room.label}: the ${axis} cannot go below ${minSide} ft, so ${minSide} ft was used.`);
        wanted = minSide;
      }
      wanted = round2(wanted);
      if (axis === "width") room.targetWidthFt = wanted;
      else room.targetDepthFt = wanted;
      // An exact size on this side replaces an earlier "stretch to the edge" on it.
      dropEdge(room, axis);
      // An explicit area cannot also hold once a side is fixed; the newer instruction wins.
      delete room.targetAreaSqFt;
      changed = true;
      return true;
    };
    const widthSet = setSide("width", resize.targetWidthFt, resize.widthDeltaFt, drawn?.width);
    const depthSet = setSide("depth", resize.targetDepthFt, resize.depthDeltaFt, drawn?.height);

    // Lock the untouched side at its drawn size, unless it already has a lock of its own.
    if (drawn && widthSet && !depthSet && room.targetDepthFt === undefined) room.targetDepthFt = drawn.height;
    if (drawn && depthSet && !widthSet && room.targetWidthFt === undefined) room.targetWidthFt = drawn.width;

    // Stretch to the edge. The stretched side loses any exact size it had; as with any one-sided
    // change, the other side is locked at its drawn size unless it is being stretched as well.
    if (resize.fillToEdge !== undefined) {
      const had = room.fillToEdge;
      const width = resize.fillToEdge !== "depth" || had === "width" || had === "both";
      const depth = resize.fillToEdge !== "width" || had === "depth" || had === "both";
      room.fillToEdge = width && depth ? "both" : width ? "width" : "depth";
      delete room.targetAreaSqFt;
      if (resize.fillToEdge !== "depth") delete room.targetWidthFt;
      if (resize.fillToEdge !== "width") delete room.targetDepthFt;
      if (drawn && !depth && room.targetDepthFt === undefined) room.targetDepthFt = drawn.height;
      if (drawn && !width && room.targetWidthFt === undefined) room.targetWidthFt = drawn.width;
      changed = true;
    }
  }

  // 5. Add constraints. A swap is a one-off exchange of places (carried out by the engine against
  //    the current drawing); everything else is kept as a rule.
  for (const raw of patch.addConstraints) {
    const resolved = resolveConstraint(raw, rooms);
    if (typeof resolved === "string") {
      notes.push(resolved);
      continue;
    }

    if (resolved.type === "swap") {
      const i = rooms.findIndex((room) => room.id === resolved.roomA);
      const j = rooms.findIndex((room) => room.id === resolved.roomB);
      // Exchange their places in the packing order, and let each be reshaped to fit the other's slot.
      const roomA = rooms[i]!;
      const roomB = rooms[j]!;
      rooms[i] = { ...roomB, flexible: true };
      rooms[j] = { ...roomA, flexible: true };
      swaps.push([resolved.roomA, resolved.roomB]);
      changed = true;
      continue;
    }

    // Moving an attached room next to a different room is the newer instruction, so it wins over
    // the attachment. Keeping both would force the rooms around them to be rearranged.
    if (resolved.type === "relative" || resolved.type === "adjacent") {
      const subject = rooms.find((room) => room.id === resolved.subject);
      const parentId = subject?.attachedTo;
      if (subject && parentId && parentId !== resolved.target) {
        const parent = rooms.find((room) => room.id === parentId);
        constraints = constraints.filter(
          (c) => !(c.type === "adjacent" && c.subject === subject.id && c.target === parentId),
        );
        delete subject.attachedTo;
        notes.push(
          `${subject.label} is no longer attached to ${parent?.label ?? parentId}, because it was moved next to another room.`,
        );
      }
    }

    const replaced = constraints.filter((existing) => conflicts(existing, resolved));
    const identical = replaced.some((existing) => JSON.stringify(existing) === JSON.stringify(resolved));
    constraints = constraints.filter((existing) => !replaced.includes(existing));
    constraints.push(resolved);
    if (!identical) {
      changed = true;
      for (const old of replaced) notes.push(`Replaced the earlier rule "${describeConstraint(old)}".`);
    }
  }

  // 6. Door changes. The newest instruction about a pair of rooms replaces any earlier one. Whether
  //    the door can actually be built is decided when the doors are placed on the new layout.
  const samePair = (a: { roomA: string; roomB: string }, b: { roomA: string; roomB: string }): boolean =>
    (a.roomA === b.roomA && a.roomB === b.roomB) || (a.roomA === b.roomB && a.roomB === b.roomA);
  const resolvePair = (raw: { roomA: string; roomB: string }): { roomA: string; roomB: string } | undefined => {
    const roomA = resolveRoomRef(raw.roomA, rooms);
    const roomB = resolveRoomRef(raw.roomB, rooms);
    const missing = !roomA ? raw.roomA : !roomB ? raw.roomB : undefined;
    if (missing !== undefined) {
      notes.push(`Could not find a room called "${missing}", so that door was not changed.`);
      return undefined;
    }
    if (roomA === roomB) {
      notes.push("A door needs two different rooms.");
      return undefined;
    }
    return { roomA: roomA!, roomB: roomB! };
  };
  for (const raw of patch.addDoors) {
    const pair = resolvePair(raw);
    if (!pair) continue;
    doorAdds = doorAdds.filter((door) => !samePair(door, pair));
    doorRemovals = doorRemovals.filter((door) => !samePair(door, pair));
    doorAdds.push(raw.widthFt === undefined ? pair : { ...pair, widthFt: raw.widthFt });
    changed = true;
  }
  for (const raw of patch.removeDoors) {
    const pair = resolvePair(raw);
    if (!pair) continue;
    doorAdds = doorAdds.filter((door) => !samePair(door, pair));
    if (!doorRemovals.some((door) => samePair(door, pair))) doorRemovals.push(pair);
    changed = true;
  }

  const state: PlanState = { ...current, rooms, constraints };
  if (doorAdds.length > 0 || doorRemovals.length > 0) state.doorChanges = { add: doorAdds, remove: doorRemovals };
  else delete state.doorChanges;

  return { state, notes, changed, swaps, plotLocked: false };
}

/** Swaps room references for real IDs. Returns a note (string) when the constraint can't be used. */
function resolveConstraint(raw: SpatialConstraint, rooms: readonly RoomSpec[]): SpatialConstraint | string {
  const need = (ref: string): string | undefined => resolveRoomRef(ref, rooms);
  const missing = (ref: string) => `Could not find a room called "${ref}", so that part of the instruction was skipped.`;

  if (raw.type === "swap") {
    const roomA = need(raw.roomA);
    const roomB = need(raw.roomB);
    if (!roomA) return missing(raw.roomA);
    if (!roomB) return missing(raw.roomB);
    if (roomA === roomB) return "A room cannot be swapped with itself.";
    return { ...raw, roomA, roomB };
  }

  const subject = need(raw.subject);
  if (!subject) return missing(raw.subject);

  if (raw.type === "relative" || raw.type === "adjacent") {
    const target = need(raw.target);
    if (!target) return missing(raw.target);
    if (target === subject) return "A room cannot be positioned relative to itself.";
    return { ...raw, subject, target };
  }
  return { ...raw, subject };
}
