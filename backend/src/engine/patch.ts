import type { PersistentConstraint, PlanImprovementPatch, SpatialConstraint } from "../schemas/improvement.schema.js";
import { describeConstraint, roomsInConstraint } from "./constraints.js";
import { createRoomSpecs, normalizeRoomType } from "./sizing.js";
import type { PlanState, RoomSpec } from "./types.js";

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

export interface PatchResult {
  state: PlanState;
  /** Things the user should know: parts of the instruction that could not be applied, and why. */
  notes: string[];
  /** False when the patch changed nothing. */
  changed: boolean;
  /** Pairs of room IDs the user asked to exchange places, in the order given. */
  swaps: [string, string][];
}

/**
 * Applies an LLM-produced patch to the plan state. Pure and deterministic: the LLM only says
 * WHAT to change; this decides exactly how the room list and constraint list change.
 *
 * Order: remove constraints -> remove rooms -> add rooms -> resize -> add constraints / swaps.
 */
export function applyImprovementPatch(current: PlanState, patch: PlanImprovementPatch): PatchResult {
  const notes: string[] = [];
  const swaps: [string, string][] = [];
  let changed = false;
  let rooms: RoomSpec[] = current.rooms.map((room) => ({ ...room }));
  let constraints: PersistentConstraint[] = [...current.constraints];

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
    if (resize.targetAreaSqFt === undefined && resize.sizePreference === undefined) continue;

    if (resize.targetAreaSqFt !== undefined) {
      room.targetAreaSqFt = resize.targetAreaSqFt;
      delete room.sizePreference;
      // An earlier "at least X sq ft" must not silently override an explicit smaller size.
      if (room.minAreaSqFt !== undefined && room.minAreaSqFt > resize.targetAreaSqFt) delete room.minAreaSqFt;
    } else {
      room.sizePreference = resize.sizePreference!;
      delete room.targetAreaSqFt;
      if (resize.sizePreference === "compact") delete room.minAreaSqFt;
    }
    changed = true;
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

  return { state: { ...current, rooms, constraints }, notes, changed, swaps };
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
